import {
  BasaltClientError,
  answerNow,
  fetchHealth,
  fetchMetrics,
  sleepModel,
  unloadModel,
  wakeModel,
} from "./client.ts";
import {
  formatSafeBaseUrl,
  getGlobalConfigPath,
  getProjectConfigPath,
  isSecretReference,
  isInsecureRemoteBaseUrl,
  loadConfig,
  normalizeBaseUrl,
  parseSecretReference,
  readConfigFile,
  upsertServer,
} from "./config.ts";
import { formatProviderId, mapBasaltModelForDetails } from "./mapper.ts";
import { collectSecrets, redactSecrets, sanitizeText } from "./sanitize.ts";
import {
  forgetServerState,
  recordSyncFailure,
  removeAndUnregisterServer,
  syncAllServers,
  syncServer,
} from "./sync.ts";
import type {
  BasaltApiProtocol,
  BasaltConfigFile,
  BasaltHealthResponse,
  BasaltMetricsResponse,
  BasaltRuntimeState,
  BasaltServerConfig,
  MappedBasaltModel,
  PiCommandContext,
  PiExtensionAPI,
  ServerSyncResult,
} from "./types.ts";
import type { ModelEntry, ServerStatusExtras } from "./ui.ts";
import {
  isNonTui,
  isTui,
  menuTitle,
  notify,
  formatColorsEnabled,
  terminalColumns,
  formatModelCatalog,
  formatModelDetails,
  formatModelPickerRow,
  formatServerList,
  formatSyncFailure,
  formatSyncProblem,
  sortModelsForAction,
} from "./ui.ts";

export { formatServerList } from "./ui.ts";

import type { BasaltCommandOptions, CommandRuntime } from "./register.ts";
export { registerBasaltCommand } from "./register.ts";
export type { BasaltCommandOptions } from "./register.ts";

const API_PROTOCOLS: BasaltApiProtocol[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
];

type LoadOnSelectMode = NonNullable<BasaltServerConfig["loadOnSelect"]>;
const LOAD_ON_SELECT_MODES: readonly LoadOnSelectMode[] = ["ask", "always", "lazy"];
const LOAD_ON_SELECT_LABELS: Record<LoadOnSelectMode, string> = {
  ask: "ask — prompt before loading",
  always: "always — load in background",
  lazy: "lazy — load on first message",
};

const MENU_ACTIONS = new Map([
  // Models first, then monitoring, configuration and diagnostics last.
  ["Browse models", "browse"],
  ["Load model", "load"],
  ["Unload model", "unload"],
  ["Refresh models", "refresh"],
  ["Server status", "status"],
  ["Ping servers", "ping"],
  ["Manage servers", "manage"],
  ["Run doctor", "doctor"],
]);

const SERVER_ACTIONS = new Map([
  ["Add server", "add"],
  ["Edit server", "edit"],
  ["Enable/Disable server", "toggle"],
  ["Remove server", "remove"],
]);

async function selectAction(ctx: PiCommandContext, state: BasaltRuntimeState) {
  while (true) {
    const hasModels = [...state.results.values()].some((result) => result.models.length > 0);
    const labels = [...MENU_ACTIONS]
      .filter(([, action]) => hasModels || !["browse", "load", "unload"].includes(action))
      .map(([label]) => label);
    const choice = await ctx.ui.select(menuTitle(ctx, state), labels);
    if (!choice) return;
    const action = MENU_ACTIONS.get(choice);
    if (action !== "manage") return action;
    const serverChoice = await ctx.ui.select("Manage servers", [...SERVER_ACTIONS.keys(), "Back"]);
    if (serverChoice && serverChoice !== "Back") return SERVER_ACTIONS.get(serverChoice);
  }
}

const USAGE_TEXT = [
  "Usage: /basalt [subcommand]",
  "  list                 Show configured servers and discovered models (fast)",
  "  status [server]      Show servers, models and GPU metrics",
  "  ping                 Probe server health and latency",
  "  doctor               Run read-only configuration diagnostics",
  "  use [server/model]   Switch the active session model",
  "  info <model>         Show full details of a model",
  "  refresh [server]     Re-sync servers and update Pi providers",
  "  add                  Interactive wizard to add a Basalt server",
  "  edit [name]          Edit an existing Basalt server",
  "  remove [name]        Remove a server and unregister its provider",
  "  load [server/model]  Load a model on a Basalt server",
  "  unload [server/model] Unload a model from a Basalt server",
  "  sleep [server/model] Put a model to sleep (free VRAM, keep RAM)",
  "  wake [server/model]  Wake a sleeping model",
  "  answer-now           End the active reply's thinking and answer now",
].join("\n");

function isApiProtocol(value: string): value is BasaltApiProtocol {
  return (API_PROTOCOLS as string[]).includes(value);
}

// Provider IDs are trimmed server names, so names stay URL/shell-safe.
const SERVER_NAME_RE = /^[A-Za-z0-9._-]+$/;

function isValidServerName(name: string): boolean {
  return SERVER_NAME_RE.test(name);
}

function notifyProjectOnlyServer(
  ctx: PiCommandContext,
  name: string,
  options?: BasaltCommandOptions,
): void {
  const projectPath = options?.projectPath ?? getProjectConfigPath();
  const globalPath = options?.globalPath ?? getGlobalConfigPath(options?.env);
  notify(ctx,
    `Server "${name}" is defined in the project config (${projectPath}). Edit that file or move it to ${globalPath}.`,
    "error",
  );
}

function isProjectServer(name: string, options?: BasaltCommandOptions): boolean {
  const projectFile = readConfigFile(options?.projectPath ?? getProjectConfigPath());
  return projectFile?.servers.some((s) => s.name === name) ?? false;
}

function scrubSecret(message: string, secret: string | undefined): string {
  if (!secret) return message;
  const trimmed = secret.trim();
  if (!trimmed || isSecretReference(trimmed)) {
    return message;
  }
  return redactSecrets(message, [trimmed]);
}

function scrubServerSecrets(
  message: string,
  server: Pick<BasaltServerConfig, "apiKey" | "headers">,
): string {
  const secrets = collectSecrets(server.apiKey, server.headers)
    .filter((secret) => !isSecretReference(secret));
  return secrets.length > 0 ? redactSecrets(message, secrets) : message;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function collectModelEntries(state: BasaltRuntimeState): ModelEntry[] {
  const entries: ModelEntry[] = [];
  for (const result of state.results.values()) {
    for (const model of result.models) {
      entries.push({ server: result.server, model });
    }
  }
  return entries;
}

function summarizeRefresh(results: ServerSyncResult[], previous: Map<string, ServerSyncResult>): {
  message: string;
  level: "info" | "warning";
} {
  if (results.length === 0) {
    return {
      message:
        "No Basalt servers configured. Run /basalt add or set BASALT_URL.",
      level: "info",
    };
  }

  // Superseded results belong to older requests that a newer sync replaced,
  // and aborted results belong to cancelled requests (e.g. shutdown); neither
  // is a failure and neither must be reported.
  const current = results.filter((result) => !result.superseded && !result.aborted);
  if (current.length === 0) {
    if (results.every((result) => result.aborted)) {
      return { message: "Server sync was aborted.", level: "info" };
    }
    return {
      message: "Server sync was superseded by a newer request.",
      level: "info",
    };
  }

  const parts: string[] = [];
  let failed = false;
  for (const result of current) {
    if (!result.ok) {
      failed = true;
      parts.push(formatSyncFailure(result));
      continue;
    }
    const { name, baseUrl } = result.server;
    const prior = previous.get(name);
    const recovered = prior?.server.baseUrl === baseUrl &&
      (prior.errorCode === "network" || prior.errorCode === "timeout");
    const count = result.registeredCount;
    const models = `${count} ${count === 1 ? "model" : "models"} available.`;
    parts.push(recovered ? `${name} is back online. ${models}` : `${name}: ${models}`);
  }
  if (current.some((result) => result.hasStarting)) {
    parts.push("Some models are still starting; run /basalt refresh when ready.");
  }

  return {
    message: parts.join("\n"),
    level: failed ? "warning" : "info",
  };
}

function reconcileRefreshedSession(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  results: ServerSyncResult[],
): void {
  // Read the live selection after discovery: the user may have switched models.
  const active = ctx.model;
  if (!active || !pi.setThinkingLevel) return;
  const result = results.find((r) => formatProviderId(r.server.name) === active.provider);
  if (!result?.ok || state.results.get(result.server.name) !== result) return;
  if (!result.models.some((m) => m.config.id === active.id)) return;
  // Pi clamps against the effective registered model. Its session setter is a
  // no-op for a supported level and does not change the global preference.
  const level = pi.getThinkingLevel?.() ?? ctx.thinkingLevel;
  if (level !== undefined) pi.setThinkingLevel(level);
}

async function handleRefresh(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  rest: string,
  options?: BasaltCommandOptions,
): Promise<void> {
  const target = rest.trim();
  if (target) {
    // Targeted refresh: resolve the server from a fresh config view so a
    // recently edited or removed entry is honored before any request goes out.
    const config = loadConfig({
      globalPath: options?.globalPath,
      projectPath: options?.projectPath,
      env: options?.env,
    });
    const server = config.servers.find((s) => s.name === target);
    if (!server) {
      // Gone from the fresh config (removed or never configured): drop any
      // stale runtime state so a removed server cannot keep a provider,
      // result or pending sync token alive. No network calls.
      options?.lifecycle?.cancelServer(target);
      const cleaned = forgetServerState(pi, state, target);
      notify(ctx,
        cleaned
          ? `Server "${target}" was not found. Its stale provider and runtime state were cleaned.`
          : `Server "${target}" was not found.`,
        "error",
      );
      if (cleaned) options?.onRefresh?.();
      return;
    }
    if (server.enabled === false) {
      // Disabled servers are never refreshed; clean their stale state too
      // so an unregister/disable does not leave a live provider behind.
      options?.lifecycle?.cancelServer(target);
      const cleaned = forgetServerState(pi, state, target);
      notify(ctx,
        cleaned
          ? `Server "${target}" is disabled. Its stale provider and runtime state were cleaned.`
          : `Server "${target}" is disabled.`,
        "warning",
      );
      if (cleaned) options?.onRefresh?.();
      return;
    }
    const previous = new Map(state.results);
    const result = await syncServer(pi, server, state, {
      env: options?.env,
      fetchImpl: options?.fetchImpl,
      signal: options?.signal,
    });
    reconcileRefreshedSession(pi, state, ctx, [result]);
    options?.onRefresh?.();
    const summary = summarizeRefresh([result], previous);
    notify(ctx, summary.message, summary.level);
    return;
  }

  const previous = new Map(state.results);
  const results = await syncAllServers(pi, state, {
    globalPath: options?.globalPath,
    projectPath: options?.projectPath,
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    signal: options?.signal,
  });
  options?.lifecycle?.cancelServersExcept(
    new Set(results.map((result) => result.server.name)),
  );
  reconcileRefreshedSession(pi, state, ctx, results);
  options?.onRefresh?.();
  const summary = summarizeRefresh(results, previous);
  notify(ctx, summary.message, summary.level);
}

// --- ping / doctor diagnostics -------------------------------------------

/** Maximum number of servers probed in parallel by ping and doctor. */
const DIAGNOSTIC_CONCURRENCY = 4;

/**
 * Maps items through an async worker with bounded parallelism: a fixed pool
 * of workers pulls indices from a shared counter. Results keep input order;
 * worker rejections propagate to the caller.
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const index = nextIndex++;
        if (index >= items.length) return;
        results[index] = await worker(items[index], index);
      }
    }),
  );
  return results;
}

interface HealthProbeResult {
  latencyMs: number;
  health: BasaltHealthResponse;
}

interface HealthProbeFailure {
  error: unknown;
}

/** Probes GET {baseUrl}/health and measures latency; failures are captured. */
async function probeServerHealth(
  server: BasaltServerConfig,
  options?: BasaltCommandOptions,
): Promise<HealthProbeResult | HealthProbeFailure> {
  const startedAt = performance.now();
  try {
    const health = await fetchHealth(server.baseUrl, {
      timeoutMs: server.timeoutMs ?? 5000,
      fetchImpl: options?.fetchImpl,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return {
      latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
      health,
    };
  } catch (err) {
    return { error: err };
  }
}

/**
 * True when any server endpoint that receives configured credentials uses
 * plain HTTP to a non-loopback host.
 */
function hasInsecureRemoteServerUrl(
  server: Pick<BasaltServerConfig, "baseUrl" | "webUrl">,
): boolean {
  return isInsecureRemoteBaseUrl(server.baseUrl) ||
    (typeof server.webUrl === "string" && isInsecureRemoteBaseUrl(server.webUrl));
}

/** Short, secret-free description of a health probe failure. */
function formatProbeErrorText(err: unknown): string {
  if (err instanceof BasaltClientError) {
    switch (err.code) {
      case "timeout":
        return "timeout";
      case "network":
        return "network error";
      case "auth":
        return err.status !== undefined ? `HTTP ${err.status}` : "authentication failed";
      case "http":
        return err.status !== undefined ? `HTTP ${err.status}` : "server error";
      case "invalid_response":
        return "invalid response";
      default:
        return "error";
    }
  }
  return "error";
}

/**
 * Echo cap for server-supplied or config-derived text in diagnostics: long
 * values are capped so one field can never flood a notification line.
 */
const ECHO_MAX_LENGTH = 80;

/**
 * Tolerant view of a /health body: malformed or non-object payloads become
 * an empty object so callers can read optional fields without throwing.
 */
function asHealthResponse(value: unknown): BasaltHealthResponse {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as BasaltHealthResponse
    : {};
}

/**
 * Extracts loaded model names from `loaded_models`: accepts plain strings and
 * objects with a non-empty string `id` or `name`. Invalid entries are
 * skipped, sanitized values are capped at ECHO_MAX_LENGTH.
 */
function healthLoadedModelNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const entry of value) {
    let raw: unknown;
    if (typeof entry === "string") {
      raw = entry;
    } else if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      raw = typeof record.id === "string" && record.id.trim().length > 0
        ? record.id
        : typeof record.name === "string" && record.name.trim().length > 0
          ? record.name
          : undefined;
    }
    const name = sanitizeText(raw, ECHO_MAX_LENGTH);
    if (name.length > 0) names.push(name);
  }
  return names;
}

/**
 * Compact start-up detail from the Basalt `startup` payload
 * ({ state, total, checked, failed }) or a plain string, sanitized and capped.
 */
function healthStartupDetail(value: unknown, status: string): string {
  if (typeof value === "string") {
    return sanitizeText(value, ECHO_MAX_LENGTH);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "";
  }
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  const checked = typeof record.checked === "number" && Number.isFinite(record.checked)
    ? Math.trunc(record.checked)
    : undefined;
  const total = typeof record.total === "number" && Number.isFinite(record.total)
    ? Math.trunc(record.total)
    : undefined;
  if (total !== undefined && total > 0 && checked !== undefined && checked >= 0) {
    parts.push(`checking ${Math.min(checked, total)}/${total}`);
  }
  if (Array.isArray(record.failed) && record.failed.length > 0) {
    parts.push(`${record.failed.length} failed`);
  }
  if (parts.length > 0) {
    return sanitizeText(parts.join(" · "), ECHO_MAX_LENGTH);
  }
  const state = sanitizeText(record.state, ECHO_MAX_LENGTH);
  return state.length > 0 && state !== status ? state : "";
}

/**
 * Short detail for a starting/loading health state: the server's `message`
 * when present, otherwise a compact summary of `startup`.
 */
function healthActivityDetail(health: BasaltHealthResponse, status: string): string {
  if (status !== "starting" && status !== "loading") return "";
  const message = sanitizeText(health.message, ECHO_MAX_LENGTH);
  if (message.length > 0) return message;
  return healthStartupDetail(health.startup, status);
}

/**
 * True only while the /health `swap` field describes an in-progress swap
 * (Basalt reports { from, to, phase, elapsed_s, waiting }, with phase
 * "unloading" or "loading"); null, false and idle/static values are ignored.
 */
function healthSwapInProgress(value: unknown): boolean {
  if (value === true) return true;
  const idlePhases = new Set(["idle", "none", "done", "complete", "ready", "static", "false", "0"]);
  if (typeof value === "string") {
    const phase = value.trim().toLowerCase();
    return phase.length > 0 && !idlePhases.has(phase);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.active === false) return false;
  if (record.active === true) return true;
  const phase = typeof record.phase === "string" ? record.phase.trim().toLowerCase() : "";
  if (phase.length > 0) return !idlePhases.has(phase);
  return typeof record.to === "string" && record.to.trim().length > 0;
}

interface HealthSummary {
  status: string;
  loadedModels: string[];
  paused: boolean;
  swapping: boolean;
  detail: string;
}

/** Derives the optional /health details once for ping and doctor. */
function summarizeHealth(health: BasaltHealthResponse): HealthSummary {
  const status = sanitizeText(health.status, ECHO_MAX_LENGTH);
  return {
    status,
    loadedModels: healthLoadedModelNames(health.loaded_models),
    paused: health.paused === true,
    swapping: healthSwapInProgress(health.swap),
    detail: healthActivityDetail(health, status),
  };
}

function formatPingLine(server: BasaltServerConfig, probe: HealthProbeResult): string {
  const health = asHealthResponse(probe.health);
  const summary = summarizeHealth(health);
  const parts: string[] = [];
  // A successful probe is "ok" unless the server reports a different status.
  parts.push(summary.status.length > 0 ? summary.status : "ok");
  parts.push(`${probe.latencyMs}ms`);
  const healthModel = sanitizeText(health.model, ECHO_MAX_LENGTH);
  // A single loaded_models entry names the served model directly; fall back
  // to health.model when loaded_models is absent or has several entries.
  const model = summary.loadedModels.length === 1
    ? summary.loadedModels[0]
    : healthModel;
  if (model.length > 0) {
    parts.push(`model ${model}`);
  }
  if (summary.loadedModels.length > 1) {
    parts.push(`${summary.loadedModels.length} loaded`);
  } else if (health.loaded === true) {
    parts.push("loaded");
  }
  // Avoid repeating "loading" when the server status already says it.
  if (health.loading === true && summary.status !== "loading") {
    parts.push("loading");
  }
  if (summary.paused) {
    parts.push("paused");
  }
  if (summary.swapping) {
    parts.push("swapping");
  }
  if (summary.detail.length > 0) {
    parts.push(summary.detail);
  }
  return `${server.name}: ${parts.join(" · ")}`;
}

/**
 * Servers to probe: prefer a fresh view of the loaded config, excluding
 * disabled servers. Runtime state is only a fallback for when the config
 * cannot be loaded (e.g. a merge conflict); disabled entries are excluded
 * there too.
 */
function resolvePingServers(
  state: BasaltRuntimeState,
  options: CommandRuntime,
): BasaltServerConfig[] {
  try {
    const config = loadConfig({
      globalPath: options.globalPath,
      projectPath: options.projectPath,
      env: options.env,
    });
    return config.servers.filter((server) => server.enabled !== false);
  } catch {
    return Array.from(state.results.values(), (result) => result.server)
      .filter((server) => server.enabled !== false);
  }
}

async function handlePing(
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options: CommandRuntime,
): Promise<void> {
  const servers = resolvePingServers(state, options);
  if (servers.length === 0) {
    notify(ctx, "No Basalt servers configured. Run /basalt add or set BASALT_URL.", "info");
    return;
  }

  const abortedBefore = options.signal?.aborted === true;
  // Bounded pool: a long server list must not open a flood of connections.
  const probes = abortedBefore
    ? []
    : await mapWithConcurrency(servers, DIAGNOSTIC_CONCURRENCY, (server) =>
        probeServerHealth(server, options));
  const aborted = abortedBefore || options.signal?.aborted === true;

  const lines: string[] = [];
  let failures = 0;
  for (let index = 0; index < servers.length; index++) {
    const server = servers[index];
    if (aborted) {
      // An aborted probe is cancelled work, not a server failure.
      lines.push(`${server.name}: aborted`);
      continue;
    }
    const probe = probes[index];
    if ("error" in probe) {
      failures += 1;
      lines.push(`${server.name}: ${formatProbeErrorText(probe.error)}`);
      continue;
    }
    lines.push(formatPingLine(server, probe));
  }

  notify(ctx, lines.join("\n"), failures === servers.length ? "warning" : "info");
}

function baseUrlHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "remote host";
  }
}

/**
 * Classifies a configured secret value syntactically, without executing or
 * resolving anything: `!command` references are labeled as not run, env
 * references are checked against the given env, and everything else is a
 * hidden literal. Values are never echoed.
 */
function describeSecretStatus(
  value: string,
  env: NodeJS.ProcessEnv,
): { text: string; unresolved: boolean } {
  const reference = parseSecretReference(value);
  if (reference.kind === "command") {
    // Doctor stays read-only: commands are never executed here.
    return { text: "command reference (not run)", unresolved: false };
  }
  if (reference.kind === "env") {
    const resolved = env[reference.name ?? ""]?.trim();
    return resolved
      ? { text: "reference resolved (env set)", unresolved: false }
      : { text: "reference unresolved (env missing)", unresolved: true };
  }
  return { text: "literal (hidden)", unresolved: false };
}

function describeConfigFile(
  filePath: string,
): { state: "found" | "not found" | string; servers: BasaltServerConfig[]; invalid: boolean } {
  try {
    const file: BasaltConfigFile | null = readConfigFile(filePath);
    return {
      state: file ? "found" : "not found",
      servers: file?.servers ?? [],
      invalid: false,
    };
  } catch (err) {
    // readConfigFile messages contain paths and field names, never values.
    return { state: `invalid (${errorMessage(err)})`, servers: [], invalid: true };
  }
}

/** Label widths for the grouped doctor layout rows. */
const DOCTOR_CONFIG_LABEL_WIDTH = 15;
const DOCTOR_SERVER_LABEL_WIDTH = 12;

/** Config row: 4-space indent, label padded to 15 columns plus one space. */
function doctorConfigRow(label: string, value: string): string {
  return `    ${label.padEnd(DOCTOR_CONFIG_LABEL_WIDTH)} ${value}`;
}

/** Server detail row: 6-space indent, label padded to 12 columns plus one space. */
function doctorServerRow(label: string, value: string): string {
  return `      ${label.padEnd(DOCTOR_SERVER_LABEL_WIDTH)} ${value}`;
}

/** State symbol for config file reports: found/not found/invalid. */
function configStateSymbol(report: { state: string; invalid?: boolean }): string {
  if (report.invalid) return "✕";
  if (report.state === "found") return "✓";
  if (report.state === "not found") return "·";
  return "✕";
}

/**
 * Config file value: aligned state column first, then the path. Invalid
 * reports carry a longer message, so they skip the alignment padding.
 */
function doctorConfigFileValue(
  report: { state: string; invalid?: boolean },
  filePath: string,
): string {
  if (report.invalid) return `✕ ${report.state}  ${filePath}`;
  return `${`${configStateSymbol(report)} ${report.state}`.padEnd(12)}  ${filePath}`;
}

async function handleDoctor(
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options: CommandRuntime,
): Promise<void> {
  const env = options.env ?? process.env;
  const globalPath = options.globalPath ?? getGlobalConfigPath(env);
  const projectPath = options.projectPath ?? getProjectConfigPath();
  let failed = false;

  const configLines: string[] = ["  Config"];
  const globalReport = describeConfigFile(globalPath);
  configLines.push(
    doctorConfigRow("Global config", doctorConfigFileValue(globalReport, globalPath)),
  );
  if (globalReport.invalid) failed = true;
  const projectReport = describeConfigFile(projectPath);
  configLines.push(
    doctorConfigRow("Project config", doctorConfigFileValue(projectReport, projectPath)),
  );
  if (projectReport.invalid) failed = true;

  const rawEnvUrl = (env.BASALT_URL ?? "").trim();
  if (rawEnvUrl) {
    // Validate through the same normalizer loadConfig uses, then show the host
    // only: URL.host never contains embedded credentials and the raw value is
    // never echoed.
    let host: string | undefined;
    try {
      host = new URL(normalizeBaseUrl(rawEnvUrl)).host;
    } catch {
      // Keep the generic label; the raw value must never be echoed.
    }
    if (host) {
      configLines.push(doctorConfigRow("BASALT_URL", `✓ present (${host})`));
    } else {
      failed = true;
      configLines.push(doctorConfigRow("BASALT_URL", "✕ present (invalid URL)"));
    }
  } else {
    configLines.push(doctorConfigRow("BASALT_URL", "· absent"));
  }

  let servers: BasaltServerConfig[] | undefined;
  let serverListError = "";
  try {
    servers = loadConfig({ globalPath, projectPath, env }).servers;
  } catch (err) {
    // Parse/merge failures leave the server list unusable. These messages
    // contain paths and field names, never credential values.
    serverListError = errorMessage(err);
  }

  const serverLines: string[] = ["  Servers"];
  if (servers === undefined) {
    // Without a usable server list the per-server section cannot run.
    failed = true;
    serverLines.push(`    ✕ server list invalid (${serverListError})`);
  } else if (servers.length === 0) {
    serverLines.push("    · none configured");
  } else {
    const abortedBefore = options.signal?.aborted === true;
    // Disabled servers are never probed; the pool skips them entirely.
    const probes = abortedBefore
      ? []
      : await mapWithConcurrency(
          servers,
          DIAGNOSTIC_CONCURRENCY,
          async (server) =>
            server.enabled === false
              ? undefined
              : await probeServerHealth(server, options),
        );
    // An abort during the probes turns their failures into timeouts: treat the
    // whole run as aborted so it stays neutral, exactly like ping.
    const aborted = abortedBefore || options.signal?.aborted === true;

    const globalNames = new Set(globalReport.servers.map((server) => server.name));
    const projectNames = new Set(projectReport.servers.map((server) => server.name));

    for (let index = 0; index < servers.length; index++) {
      const server = servers[index];
      const name = sanitizeText(server.name, ECHO_MAX_LENGTH);
      const origin = projectNames.has(server.name)
        ? "project"
        : globalNames.has(server.name)
          ? "global"
          : "BASALT_URL";
      const enabledText = server.enabled === false ? "disabled" : "enabled";
      serverLines.push(`    ${name}  ${origin} · ${enabledText}`);

      const credentialParts: string[] = [];
      if (server.apiKey?.trim()) {
        const status = describeSecretStatus(server.apiKey, env);
        if (status.unresolved) failed = true;
        credentialParts.push(`apiKey ${status.text}`);
      }
      for (const [headerName, headerValue] of Object.entries(server.headers ?? {})) {
        if (!headerValue?.trim()) continue;
        const status = describeSecretStatus(headerValue, env);
        if (status.unresolved) failed = true;
        credentialParts.push(
          `header "${sanitizeText(headerName, ECHO_MAX_LENGTH)}" ${status.text}`,
        );
      }
      serverLines.push(doctorServerRow(
        "Credentials",
        credentialParts.length > 0 ? credentialParts.join("; ") : "none",
      ));

      // Surface the separate web listener only when it actually differs from
      // the API base URL, keeping single-port diagnostics quiet.
      const safeWebUrl = formatSafeBaseUrl(server.webUrl);
      if (safeWebUrl.length > 0 && safeWebUrl !== formatSafeBaseUrl(server.baseUrl)) {
        serverLines.push(doctorServerRow("Controls", safeWebUrl));
      }

      // Only real credentials make plain HTTP a warning-worthy exposure: an
      // empty header object must not trigger a false positive.
      const hasCredential = Boolean(server.apiKey?.trim()) ||
        Object.values(server.headers ?? {}).some((value) => Boolean(value?.trim()));

      const probe = probes[index];
      if (server.enabled === false) {
        serverLines.push(doctorServerRow("Health", "skipped (disabled)"));
      } else if (!aborted && probe !== undefined) {
        if ("error" in probe) {
          failed = true;
          serverLines.push(doctorServerRow("Health", `✕ ${formatProbeErrorText(probe.error)}`));
        } else {
          const health = asHealthResponse(probe.health);
          const summary = summarizeHealth(health);
          // ok/loading/starting are healthy states; anything else fails.
          const healthy = summary.status.length === 0 ||
            ["ok", "loading", "starting"].includes(summary.status);
          if (!healthy) failed = true;
          const active = summary.status === "loading" ||
            summary.status === "starting" || summary.paused || summary.swapping;
          const symbol = healthy ? (active ? "◐" : "✓") : "✕";
          const healthParts = [
            `${symbol} ${summary.status.length > 0 ? summary.status : "ok"} · ${probe.latencyMs}ms`,
          ];
          if (summary.paused) healthParts.push("paused");
          if (summary.swapping) healthParts.push("swapping");
          if (summary.detail.length > 0) healthParts.push(summary.detail);
          serverLines.push(doctorServerRow("Health", healthParts.join(" · ")));
        }
      }
      // An aborted signal omits the health row entirely: cancelled work is
      // neutral, mirroring ping (no failure, no health detail).

      const result = state.results.get(server.name);
      if (server.enabled === false) {
        serverLines.push(doctorServerRow("Models", "skipped (disabled)"));
      } else if (result) {
        const providerId = formatProviderId(server.name);
        const providerState = state.registeredProviders.has(providerId)
          ? "registered"
          : "not registered";
        if (result.ok) {
          const count = result.models.length;
          serverLines.push(doctorServerRow(
            "Models",
            `${count} ${count === 1 ? "model" : "models"} discovered · provider ${providerState}`,
          ));
        } else {
          failed = true;
          serverLines.push(doctorServerRow(
            "Models",
            `✕ ${formatSyncProblem(result)} · provider ${providerState}`,
          ));
        }
      } else {
        serverLines.push(doctorServerRow("Models", "not synced yet · run /basalt refresh"));
      }

      if (hasCredential) {
        // Credentials reach both listeners (discovery and inference on the
        // API, load/unload controls on webUrl when configured).
        const insecureHosts = Array.from(new Set(
          [server.baseUrl, server.webUrl]
            .filter((url): url is string => typeof url === "string" && url.trim().length > 0)
            .filter(isInsecureRemoteBaseUrl)
            .map(baseUrlHost),
        ));
        if (insecureHosts.length > 0) {
          failed = true;
          serverLines.push(doctorServerRow(
            "Warning",
            `${name} sends credentials over plain HTTP (${insecureHosts.join(", ")}). Use HTTPS.`,
          ));
        }
      }
    }
  }

  const nodeVersion = process.versions.node;
  const [majorText, minorText] = nodeVersion.split(".");
  const major = Number(majorText);
  const minor = Number(minorText ?? "0");
  const nodeOk = Number.isFinite(major) && Number.isFinite(minor)
    && (major > 22 || (major === 22 && minor >= 18));
  // Single-row section: intentionally compact rather than padded to the
  // config/server label columns.
  const runtimeLines: string[] = ["  Runtime"];
  if (nodeOk) {
    runtimeLines.push(`    Node  v${nodeVersion}  ✓ ok (requires >=22.18)`);
  } else {
    failed = true;
    runtimeLines.push(`    Node  v${nodeVersion}  ✕ below the required >=22.18`);
  }

  // Indentation carries the hierarchy: blank lines between sections are
  // dropped by the notification renderer, so no meaning depends on them.
  notify(
    ctx,
    ["Diagnostics", ...configLines, "", ...serverLines, "", ...runtimeLines].join("\n"),
    failed ? "warning" : "info",
  );
}

// --- status metrics -------------------------------------------------------

/** Maximum number of servers queried for metrics in parallel by status. */
const METRICS_CONCURRENCY = 4;

/**
 * Hard cap for status metrics requests: a server configured with a long
 * discovery timeout must never stall the whole status render.
 */
const METRICS_TIMEOUT_CAP_MS = 5000;

/**
 * Hard cap for the best-effort per-model metrics request behind /basalt info:
 * a slow or missing metrics endpoint must never block or break details.
 */
const MODEL_METRICS_TIMEOUT_CAP_MS = 3000;

/**
 * Fetches /metrics for enabled servers with bounded concurrency. Every
 * failure is captured as a short, humanized, secret-free reason (timeout,
 * network error, HTTP <status>, ...) so metrics can never block or annotate
 * rendering with extra notifications.
 */
async function collectServerStatusExtras(
  state: BasaltRuntimeState,
  options: CommandRuntime,
): Promise<Map<string, ServerStatusExtras>> {
  const extras = new Map<string, ServerStatusExtras>();
  if (options.signal?.aborted) {
    // Aborted work renders no VRAM lines at all.
    return extras;
  }
  const servers = Array.from(state.results.values())
    .map((result) => result.server)
    .filter((server) => server.enabled !== false);
  if (servers.length === 0) {
    return extras;
  }

  await mapWithConcurrency(servers, METRICS_CONCURRENCY, async (server) => {
    try {
      const metrics = await fetchMetrics(server, {
        env: options.env,
        fetchImpl: options.fetchImpl,
        // Cap the request timeout: discovery timeouts must not stall status.
        timeoutMs: Math.min(server.timeoutMs ?? 5000, METRICS_TIMEOUT_CAP_MS),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      extras.set(server.name, { metrics });
    } catch (err) {
      // An abort during the requests is cancelled work, not a VRAM failure:
      // do not record an error entry for it.
      if (options.signal?.aborted) return;
      extras.set(server.name, { metricsError: formatProbeErrorText(err) });
    }
  });
  if (options.signal?.aborted) {
    // Aborted work renders no VRAM lines at all, including partial results.
    return new Map();
  }
  return extras;
}

/**
 * Best-effort `/metrics?model=NAME` for model details. Failures and aborted
 * commands simply omit the Metrics row without emitting notifications.
 */
async function collectModelMetrics(
  server: BasaltServerConfig,
  modelId: string,
  options: CommandRuntime,
): Promise<BasaltMetricsResponse | undefined> {
  if (options.signal?.aborted) return undefined;
  try {
    return await fetchMetrics(server, {
      env: options.env,
      fetchImpl: options.fetchImpl,
      model: modelId,
      timeoutMs: Math.min(server.timeoutMs ?? 5000, MODEL_METRICS_TIMEOUT_CAP_MS),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch {
    return undefined;
  }
}

async function handleStatus(
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  rest: string,
  options: CommandRuntime,
): Promise<void> {
  const current = ctx.model;
  const target = rest.trim();
  if (target) {
    // Resolve the target against a fresh config view first: a server
    // disabled in config must never render stale state or suggest a refresh
    // that would refuse to run. An unreadable config cannot confirm
    // anything and simply leaves the target unresolved.
    let configured: BasaltServerConfig | undefined;
    try {
      const config = loadConfig({
        globalPath: options.globalPath,
        projectPath: options.projectPath,
        env: options.env,
      });
      configured = config.servers.find((s) => s.name === target);
    } catch {
      // An unreadable config cannot confirm the name; report it as unknown.
    }

    const result = state.results.get(target);
    if (configured?.enabled === false || result?.server.enabled === false) {
      // Disabled servers are never synced: no metrics, no refresh hint.
      notify(ctx, `Server "${target}" is disabled.`, "warning");
      return;
    }
    if (result) {
      // Targeted status: a shallow state view with only this server, so
      // metrics are fetched for the target alone.
      const scoped: BasaltRuntimeState = {
        ...state,
        results: new Map([[target, result]]),
      };
      const extras = await collectServerStatusExtras(scoped, options);
      notify(ctx, formatServerList(scoped, extras, {
        colors: formatColorsEnabled(ctx),
        width: terminalColumns(),
        current,
      }), "info");
      return;
    }
    // Not synced yet: distinguish a configured server from an unknown name
    // without issuing any metrics request.
    if (configured) {
      notify(ctx,
        `Server "${target}" has not been synced yet. Run /basalt refresh ${target}.`,
        "warning",
      );
    } else {
      notify(ctx, `Server "${target}" was not found.`, "error");
    }
    return;
  }

  const extras = await collectServerStatusExtras(state, options);
  notify(ctx, formatServerList(state, extras, {
    colors: formatColorsEnabled(ctx),
    width: terminalColumns(),
    current,
  }), "info");
}

async function handleAdd(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options?: BasaltCommandOptions,
): Promise<void> {
  if (isNonTui(ctx)) {
    notify(ctx,
      "Interactive /basalt add requires TUI mode.",
      "error",
    );
    return;
  }

  const rawName = await ctx.ui.input("Server name (Enter for: basalt)", "basalt");
  if (rawName === undefined) {
    notify(ctx, "Add server canceled.", "info");
    return;
  }
  const name = rawName.trim() || "basalt";

  if (!isValidServerName(name)) {
    notify(ctx,
      'Invalid server name: use letters, digits, ".", "_" or "-".',
      "error",
    );
    return;
  }

  // Adding never overwrites: an existing server (global or project) must be
  // edited explicitly instead of being replaced with a new entry. Resolve
  // globalPath from options?.env first, then pass an empty env so the
  // in-memory BASALT_URL fallback does not shadow the name being saved.
  const globalPath = options?.globalPath ?? getGlobalConfigPath(options?.env);
  const existingConfig = loadConfig({
    globalPath,
    projectPath: options?.projectPath,
    env: {},
  });
  if (existingConfig.servers.some((s) => s.name.trim() === name)) {
    notify(ctx,
      `Server "${name}" already exists. Run /basalt edit ${name} to change it.`,
      "error",
    );
    return;
  }

  const rawUrl = await ctx.ui.input(
    "Server URL (Enter for: http://127.0.0.1:8080)",
    "http://127.0.0.1:8080",
  );
  if (rawUrl === undefined) {
    notify(ctx, "Add server canceled.", "info");
    return;
  }

  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(rawUrl.trim() || "http://127.0.0.1:8080");
  } catch (err) {
    notify(ctx, `Invalid server URL: ${errorMessage(err)}`, "error");
    return;
  }

  let health: BasaltHealthResponse | undefined;
  try {
    health = await fetchHealth(baseUrl, {
      fetchImpl: options?.fetchImpl,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch {
    // Health endpoint check is best-effort before API key prompt.
  }

  const keyPrompt =
    health?.api_key === true
      ? "API key (required by server; literal, $ENV_VAR, or !command)"
      : "API key (optional; literal, $ENV_VAR, or !command)";
  const rawApiKey = await ctx.ui.input(keyPrompt, "");
  if (rawApiKey === undefined) {
    notify(ctx, "Add server canceled.", "info");
    return;
  }
  const apiKey = rawApiKey.trim() || undefined;

  const selectedApi = await ctx.ui.select("API protocol", API_PROTOCOLS);
  if (selectedApi === undefined) {
    notify(ctx, "Add server canceled.", "info");
    return;
  }
  const api: BasaltApiProtocol = isApiProtocol(selectedApi)
    ? selectedApi
    : "openai-completions";

  const server: BasaltServerConfig = {
    name,
    baseUrl,
    api,
    ...(apiKey ? { apiKey } : {}),
  };

  // Warn before the validation request so credentials are never sent over
  // plain HTTP before the user has been told.
  if ((server.apiKey || server.headers) && hasInsecureRemoteServerUrl(server)) {
    notify(ctx,
      `Server "${name}" sends credentials over plain HTTP. Use HTTPS for remote servers.`,
      "warning",
    );
  }

  const result = await syncServer(pi, server, state, {
    deferFailure: true,
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    signal: options?.signal,
  });

  // A newer sync took over or the request was aborted while validating:
  // never offer to save a config that this flow did not actually validate.
  if (result.superseded || result.aborted) {
    notify(ctx,
      result.aborted
        ? `Validation for "${name}" was aborted. Run /basalt add again.`
        : `Validation for "${name}" was superseded by a newer sync. Run /basalt add again.`,
      "info",
    );
    return;
  }

  if (!result.ok) {
    const safeError = scrubSecret(result.error ?? "unknown error", apiKey);
    const saveAnyway = await ctx.ui.confirm(
      `Validation failed for "${name}" (${safeError}). Save anyway?`,
    );
    if (!saveAnyway) {
      notify(ctx, `Canceled saving "${name}".`, "info");
      return;
    }
  }

  upsertServer(server, globalPath);
  if (!result.ok) recordSyncFailure(pi, state, result);
  options?.onRefresh?.();

  if (result.ok) {
    notify(ctx,
      `Added Basalt server "${name}" (${baseUrl}, ${result.registeredCount} model(s) registered).`,
      "info",
    );
  } else {
    notify(ctx,
      `Saved Basalt server "${name}" (${baseUrl}) despite validation error.`,
      "warning",
    );
  }
}

async function handleEdit(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  rawName: string,
  options?: BasaltCommandOptions,
): Promise<void> {
  if (isNonTui(ctx)) {
    notify(ctx, "Interactive /basalt edit requires TUI mode.", "error");
    return;
  }

  const globalPath = options?.globalPath ?? getGlobalConfigPath(options?.env);
  const config = loadConfig({
    globalPath,
    projectPath: options?.projectPath,
    env: options?.env,
  });

  let name = rawName.trim();
  if (!name) {
    // Same rules as the completions and the named form: a project-only server
    // cannot be edited here (the global write would not override it), so the
    // picker never offers one. State-only/env-fallback servers stay editable.
    const globalFile = readConfigFile(globalPath);
    const projectFile = readConfigFile(
      options?.projectPath ?? getProjectConfigPath(),
    );
    const globalNames = new Set(
      (globalFile?.servers ?? []).map((s) => s.name),
    );
    const projectNames = new Set(
      (projectFile?.servers ?? []).map((s) => s.name),
    );
    const names = Array.from(
      new Set([
        ...config.servers.map((s) => s.name),
        ...state.results.keys(),
      ]),
    ).filter((candidate) =>
      !(projectNames.has(candidate) && !globalNames.has(candidate)));
    if (names.length === 0) {
      notify(ctx, "No Basalt servers configured to edit.", "info");
      return;
    }
    const picked = await ctx.ui.select("Edit Basalt server", names);
    if (!picked) {
      notify(ctx, "Edit server canceled.", "info");
      return;
    }
    name = picked;
  }

  const existing =
    config.servers.find((s) => s.name === name) ??
    state.results.get(name)?.server;
  if (!existing) {
    notify(ctx, `Server "${name}" was not found.`, "error");
    return;
  }

  // Editing writes the global config, so a project-only server cannot be
  // changed here: the project file would keep overriding the global entry.
  // Servers coming only from the BASALT_URL fallback stay editable and become
  // global entries.
  const globalFile = readConfigFile(globalPath);
  const globalEntry = globalFile?.servers.find((s) => s.name === name);
  const projectFile = readConfigFile(
    options?.projectPath ?? getProjectConfigPath(),
  );
  const projectEntry = projectFile?.servers.find((s) => s.name === name);
  if (!globalEntry && projectEntry) {
    notifyProjectOnlyServer(ctx, name, options);
    return;
  }

  const baseForEdit = globalEntry ?? existing;

  const safeExistingUrl = formatSafeBaseUrl(baseForEdit.baseUrl);
  const rawUrl = await ctx.ui.input(
    safeExistingUrl
      ? `Server URL (Enter to keep: ${safeExistingUrl})`
      : "Server URL (Enter for: http://127.0.0.1:8080)",
    safeExistingUrl,
  );
  if (rawUrl === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return;
  }

  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(
      rawUrl.trim() || (safeExistingUrl || "http://127.0.0.1:8080"),
    );
  } catch (err) {
    notify(ctx, `Invalid server URL: ${errorMessage(err)}`, "error");
    return;
  }

  const isRef = isSecretReference(baseForEdit.apiKey);
  const hasLiteralKey = Boolean(baseForEdit.apiKey && !isRef);

  let keyPrompt: string;
  let keyDefault: string;
  if (isRef) {
    keyPrompt = `API key (Enter to keep ${baseForEdit.apiKey}, '-' to clear, or new value)`;
    keyDefault = baseForEdit.apiKey ?? "";
  } else if (hasLiteralKey) {
    keyPrompt =
      "API key (Enter to keep current, '-' to clear, or new value)";
    keyDefault = "";
  } else {
    keyPrompt =
      "API key (optional; Enter to skip, or literal / $ENV_VAR / !command)";
    keyDefault = "";
  }

  const rawApiKey = await ctx.ui.input(keyPrompt, keyDefault);
  if (rawApiKey === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return;
  }

  const trimmedKey = rawApiKey.trim();
  let nextApiKey: string | undefined;
  if (trimmedKey === "") {
    nextApiKey = baseForEdit.apiKey;
  } else if (trimmedKey === "-") {
    nextApiKey = undefined;
  } else {
    nextApiKey = trimmedKey;
  }

  const currentApi: BasaltApiProtocol =
    baseForEdit.api && isApiProtocol(baseForEdit.api)
      ? baseForEdit.api
      : "openai-completions";
  const orderedProtocols: BasaltApiProtocol[] = [
    currentApi,
    ...API_PROTOCOLS.filter((p) => p !== currentApi),
  ];
  const selectedApi = await ctx.ui.select("API protocol", orderedProtocols);
  if (selectedApi === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return;
  }
  const api: BasaltApiProtocol = isApiProtocol(selectedApi)
    ? selectedApi
    : currentApi;

  const currentMaxTokens = baseForEdit.maxTokensCap ?? 32768;
  const rawMaxTokens = await ctx.ui.input(
    `Max tokens cap (Enter to keep: ${currentMaxTokens})`,
    String(currentMaxTokens),
  );
  if (rawMaxTokens === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return;
  }
  const trimmedMaxTokens = rawMaxTokens.trim();
  let parsedMaxTokens: number;
  if (trimmedMaxTokens === "") {
    parsedMaxTokens = currentMaxTokens;
  } else {
    parsedMaxTokens = /^\d+$/.test(trimmedMaxTokens)
      ? Number(trimmedMaxTokens)
      : Number.NaN;
    if (!Number.isSafeInteger(parsedMaxTokens) || parsedMaxTokens <= 0) {
      notify(ctx,
        "Invalid max tokens cap: must be a positive integer.",
        "error",
      );
      return;
    }
  }

  const includeUnloadedChoice = await ctx.ui.select(
    "Include unloaded models",
    baseForEdit.includeUnloaded === false ? ["No", "Yes"] : ["Yes", "No"],
  );
  if (includeUnloadedChoice === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return;
  }
  const includeUnloaded = includeUnloadedChoice === "Yes";

  const includeVideoChoice = await ctx.ui.select(
    "Include video modality in Pi input",
    baseForEdit.includeVideoModality === true ? ["Yes", "No"] : ["No", "Yes"],
  );
  if (includeVideoChoice === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return;
  }
  const includeVideoModality = includeVideoChoice === "Yes";

  const currentLoadOnSelect = baseForEdit.loadOnSelect ?? "ask";
  const orderedLoadOnSelect: LoadOnSelectMode[] = [
    currentLoadOnSelect,
    ...LOAD_ON_SELECT_MODES.filter((mode) => mode !== currentLoadOnSelect),
  ];
  const selectedLoadOnSelect = await ctx.ui.select(
    "Load model on select",
    orderedLoadOnSelect.map((mode) => LOAD_ON_SELECT_LABELS[mode]),
  );
  if (selectedLoadOnSelect === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return;
  }
  const loadOnSelect = orderedLoadOnSelect.find(
    (mode) => LOAD_ON_SELECT_LABELS[mode] === selectedLoadOnSelect,
  ) ?? currentLoadOnSelect;

  const updatedGlobal: BasaltServerConfig = {
    ...baseForEdit,
    baseUrl,
    api,
    maxTokensCap: parsedMaxTokens,
    includeUnloaded,
    includeVideoModality,
    loadOnSelect,
  };
  if (nextApiKey !== undefined) {
    updatedGlobal.apiKey = nextApiKey;
  } else {
    delete updatedGlobal.apiKey;
  }

  const effectiveServer: BasaltServerConfig = projectEntry
    ? { ...updatedGlobal, ...projectEntry }
    : updatedGlobal;

  if ((updatedGlobal.apiKey || updatedGlobal.headers) && projectEntry) {
    const changesBaseUrl = Object.hasOwn(projectEntry, "baseUrl") &&
      formatSafeBaseUrl(projectEntry.baseUrl) !== formatSafeBaseUrl(updatedGlobal.baseUrl);
    const changesWebUrl = Object.hasOwn(projectEntry, "webUrl") &&
      formatSafeBaseUrl(projectEntry.webUrl) !==
        formatSafeBaseUrl(updatedGlobal.webUrl ?? updatedGlobal.baseUrl);
    if (changesBaseUrl || changesWebUrl) {
      notify(ctx,
        `Project Basalt config cannot change the URL of an authenticated server. Update ${globalPath}.`,
        "error",
      );
      return;
    }
  }

  if (effectiveServer.enabled === false) {
    options?.lifecycle?.cancelServer(name);
    upsertServer(updatedGlobal, globalPath);
    state.syncTokens?.delete(name);
    state.syncTokenBaseUrls?.delete(name);
    state.results.delete(name);
    const providerId = formatProviderId(name);
    if (state.registeredProviders.has(providerId)) {
      pi.unregisterProvider(providerId);
      state.registeredProviders.delete(providerId);
      state.providerSignatures?.delete(providerId);
    }
    options?.onRefresh?.();
    notify(ctx,
      `Updated disabled Basalt server "${name}" (${baseUrl}). Enable it to sync models.`,
      "info",
    );
    return;
  }

  // Warn before the validation request so credentials are never sent over
  // plain HTTP before the user has been told.
  if (
    (effectiveServer.apiKey || effectiveServer.headers) &&
    hasInsecureRemoteServerUrl(effectiveServer)
  ) {
    notify(ctx,
      `Server "${name}" sends credentials over plain HTTP. Use HTTPS for remote servers.`,
      "warning",
    );
  }

  const result = await syncServer(pi, effectiveServer, state, {
    deferFailure: true,
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    signal: options?.signal,
  });

  // A newer sync took over or the request was aborted while validating:
  // never offer to save an outdated configuration or report a false
  // validation failure.
  if (result.superseded || result.aborted) {
    notify(ctx,
      result.aborted
        ? `Validation for "${name}" was aborted. Run /basalt edit ${name} again.`
        : `Validation for "${name}" was superseded by a newer sync. Run /basalt edit ${name} again.`,
      "info",
    );
    return;
  }

  if (!result.ok) {
    let safeError = scrubSecret(result.error ?? "unknown error", nextApiKey);
    safeError = scrubSecret(safeError, baseForEdit.apiKey);
    if (existing.apiKey && existing.apiKey !== baseForEdit.apiKey) {
      safeError = scrubSecret(safeError, existing.apiKey);
    }
    const saveAnyway = await ctx.ui.confirm(
      `Validation failed for "${name}" (${safeError}). Save anyway?`,
    );
    if (!saveAnyway) {
      notify(ctx, `Canceled updating "${name}".`, "info");
      return;
    }
  }

  const endpointChanged =
    !sameNormalizedBaseUrl(baseForEdit.baseUrl, effectiveServer.baseUrl) ||
    !sameNormalizedBaseUrl(
      baseForEdit.webUrl ?? baseForEdit.baseUrl,
      effectiveServer.webUrl ?? effectiveServer.baseUrl,
    );
  upsertServer(updatedGlobal, globalPath);
  if (endpointChanged) options?.lifecycle?.cancelServer(name);
  if (!result.ok) recordSyncFailure(pi, state, result);
  options?.onRefresh?.();

  if (result.ok) {
    notify(ctx,
      `Updated Basalt server "${name}" (${baseUrl}, ${result.registeredCount} model(s) registered).`,
      "info",
    );
  } else {
    notify(ctx,
      `Saved changes to Basalt server "${name}" (${baseUrl}) despite validation error.`,
      "warning",
    );
  }
}

/**
 * Toggles `enabled` for a global-config server from the Manage servers menu.
 * Disabling cancels pending loads, unregisters the provider and drops runtime
 * state; enabling saves the entry back and immediately re-syncs the server.
 */
async function handleToggleEnabled(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options?: BasaltCommandOptions,
): Promise<void> {
  if (isNonTui(ctx)) {
    notify(ctx, "Interactive server enable/disable requires TUI mode.", "error");
    return;
  }

  const globalPath = options?.globalPath ?? getGlobalConfigPath(options?.env);
  const projectPath = options?.projectPath ?? getProjectConfigPath();
  const globalFile = readConfigFile(globalPath);
  const globalServers = globalFile?.servers ?? [];
  if (globalServers.length === 0) {
    notify(ctx,
      `No Basalt servers defined in the global config (${globalPath}) to enable or disable.`,
      "info",
    );
    return;
  }

  // A malformed or unreadable project file could hide an `enabled` override,
  // so report it explicitly and refuse to write before any selection.
  let projectFile: BasaltConfigFile | null;
  try {
    projectFile = readConfigFile(projectPath);
  } catch (err) {
    notify(ctx,
      `Cannot enable/disable servers while the project config is invalid: ${errorMessage(err)}`,
      "error",
    );
    return;
  }
  // Merge for truthful state labels. A merge failure (for example project
  // credentials) still leaves the global entries toggleable since both files
  // parsed successfully; it only skips the effective-state labels.
  let effectiveConfig: BasaltServerConfig[] | undefined;
  try {
    effectiveConfig = loadConfig({ globalPath, projectPath, env: options?.env }).servers;
  } catch {
    effectiveConfig = undefined;
  }

  const choices = globalServers.map((server) => {
    const effective =
      effectiveConfig?.find((entry) => entry.name === server.name) ?? server;
    const stateText = effective.enabled === false ? "disabled" : "enabled";
    return { label: `${server.name} · ${stateText}`, name: server.name };
  });
  const pickedLabel = await ctx.ui.select(
    "Enable/disable Basalt server",
    choices.map((choice) => choice.label),
  );
  if (!pickedLabel) {
    notify(ctx, "Enable/disable server canceled.", "info");
    return;
  }
  const name = choices.find((choice) => choice.label === pickedLabel)?.name;
  if (!name) {
    notify(ctx, "Enable/disable server canceled.", "info");
    return;
  }

  const globalEntry = globalServers.find((server) => server.name === name);
  if (!globalEntry) {
    notify(ctx, `Server "${name}" was not found in the global config.`, "error");
    return;
  }

  // The project file overrides the global entry on load: toggling the global
  // field would have no effect, so point at the file that actually controls it.
  const projectEntry = projectFile?.servers.find((server) => server.name === name);
  if (projectEntry && Object.hasOwn(projectEntry, "enabled")) {
    notify(ctx,
      `Server "${name}" enabled state is controlled by the project config (${projectPath}). Update that file.`,
      "error",
    );
    return;
  }

  const effectiveEntry = effectiveConfig?.find((entry) => entry.name === name);
  const currentlyEnabled = (effectiveEntry ?? globalEntry).enabled !== false;
  const nextEnabled = !currentlyEnabled;
  const updatedGlobal: BasaltServerConfig = {
    ...globalEntry,
    enabled: nextEnabled,
  };

  if (!nextEnabled) {
    upsertServer(updatedGlobal, globalPath);
    options?.lifecycle?.cancelServer(name);
    const cleaned = forgetServerState(pi, state, name);
    options?.onRefresh?.();
    notify(ctx,
      cleaned
        ? `Disabled Basalt server "${name}". Provider unregistered and runtime state cleaned.`
        : `Disabled Basalt server "${name}".`,
      "info",
    );
    return;
  }

  // Enabling: save first, then load the effective merged config so project
  // overrides (timeouts, model overrides, model settings) apply to the sync.
  upsertServer(updatedGlobal, globalPath);
  let effectiveServer: BasaltServerConfig | undefined;
  try {
    effectiveServer = loadConfig({
      globalPath,
      projectPath,
      env: options?.env,
    }).servers.find((server) => server.name === name);
  } catch (err) {
    options?.onRefresh?.();
    notify(ctx,
      `Enabled Basalt server "${name}", but loading config failed: ${errorMessage(err)}`,
      "warning",
    );
    return;
  }
  if (!effectiveServer) {
    options?.onRefresh?.();
    notify(ctx, `Server "${name}" was not found after enabling.`, "warning");
    return;
  }

  // Warn before discovery sends credentials over plain HTTP.
  if (
    (effectiveServer.apiKey || effectiveServer.headers) &&
    hasInsecureRemoteServerUrl(effectiveServer)
  ) {
    notify(ctx,
      `Server "${name}" sends credentials over plain HTTP. Use HTTPS for remote servers.`,
      "warning",
    );
  }

  const result = await syncServer(pi, effectiveServer, state, {
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    signal: options?.signal,
  });
  options?.onRefresh?.();

  if (result.superseded || result.aborted) {
    notify(ctx,
      result.aborted
        ? `Enabled Basalt server "${name}", but discovery was aborted. Run /basalt refresh ${name} to sync.`
        : `Enabled Basalt server "${name}", but a newer sync replaced discovery. Run /basalt refresh ${name} to sync.`,
      "info",
    );
    return;
  }
  if (!result.ok) {
    const safeError = scrubServerSecrets(
      result.error ?? "unknown error",
      effectiveServer,
    );
    notify(ctx,
      `Enabled Basalt server "${name}", but discovery failed: ${safeError}`,
      "warning",
    );
    return;
  }
  notify(ctx,
    `Enabled Basalt server "${name}" (${result.registeredCount} model(s) registered).`,
    "info",
  );
}

async function handleRemove(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  rawName: string,
  options?: BasaltCommandOptions,
): Promise<void> {
  const globalPath = options?.globalPath ?? getGlobalConfigPath(options?.env);
  let name = rawName.trim();

  if (!name) {
    if (isNonTui(ctx)) {
      notify(ctx, "Usage: /basalt remove <name>", "error");
      return;
    }
    // Removal only touches the global config, so the picker offers exactly
    // its servers: project-only, env-fallback and state-only names would all
    // be refused after selection and must never reach the picker.
    let globalNames: string[] = [];
    try {
      globalNames = (
        readConfigFile(globalPath)?.servers ?? []
      ).map((s) => s.name);
    } catch {
      // An unreadable global config offers nothing removable.
      globalNames = [];
    }
    if (globalNames.length === 0) {
      notify(ctx,
        `No removable Basalt servers. /basalt remove only manages servers defined in the global config (${globalPath}).`,
        "info",
      );
      return;
    }
    const picked = await ctx.ui.select("Remove Basalt server", globalNames);
    if (!picked) {
      notify(ctx, "Remove server canceled.", "info");
      return;
    }
    name = picked;
  }

  // Removal only touches the global config. A project-only server would stay
  // defined after unregistration and be re-added by the next sync, so refuse
  // before asking for confirmation.
  const globalFile = readConfigFile(globalPath);
  const inGlobal = globalFile?.servers.some((s) => s.name === name) ?? false;
  if (!inGlobal) {
    if (isProjectServer(name, options)) {
      notifyProjectOnlyServer(ctx, name, options);
      return;
    }
    const merged = loadConfig({
      globalPath: options?.globalPath,
      projectPath: options?.projectPath,
      env: options?.env,
    });
    if (merged.servers.some((s) => s.name === name)) {
      notify(ctx,
        `Server "${name}" comes from the BASALT_URL environment fallback and cannot be removed from config.`,
        "error",
      );
      return;
    }
    // Not defined in any config: there is nothing to remove, and an unknown
    // name must never reach the confirmation prompt.
    notify(ctx, `Server "${name}" was not found.`, "error");
    return;
  }

  const projectPath = options?.projectPath ?? getProjectConfigPath();
  const projectFile = readConfigFile(projectPath);
  const projectOverrideWithoutUrl =
    projectFile?.servers.some(
      (s) => s.name === name && !Object.hasOwn(s, "baseUrl"),
    ) ?? false;
  if (projectOverrideWithoutUrl) {
    notify(
      ctx,
      `Cannot remove "${name}" from global config because the project config overrides it without a baseUrl. Remove or add baseUrl to "${name}" in ${projectPath} first.`,
      "error",
    );
    return;
  }

  if (ctx.hasUI === false) {
    notify(ctx,
      `/basalt remove "${name}" requires an interactive confirmation (TUI or RPC mode).`,
      "error",
    );
    return;
  }

  const confirmed = await ctx.ui.confirm(`Remove Basalt server "${name}"?`);
  if (!confirmed) {
    notify(ctx, `Removal of "${name}" canceled.`, "info");
    return;
  }

  options?.lifecycle?.cancelServer(name);
  const removed = removeAndUnregisterServer(
    pi,
    name,
    state,
    globalPath,
    options?.env,
  );
  options?.onRefresh?.();
  if (removed) {
    notify(ctx, `Removed Basalt server "${name}".`, "info");
  } else {
    notify(ctx, `Server "${name}" was not found.`, "warning");
  }
}

interface ModelTarget {
  server: BasaltServerConfig;
  modelId: string;
}

function isMatchingPiModel(
  item: unknown,
  providerId: string,
  modelId: string,
): boolean {
  if (typeof item !== "object" || item === null) return false;
  const candidate = item as { provider?: unknown; id?: unknown };
  return candidate.provider === providerId && candidate.id === modelId;
}

async function activateModel(
  pi: PiExtensionAPI,
  ctx: PiCommandContext,
  target: ModelTarget,
): Promise<void> {
  const providerId = formatProviderId(target.server.name);
  let found: unknown = ctx.modelRegistry?.find?.(providerId, target.modelId);
  if ((found === undefined || found === null) && ctx.modelRegistry?.getAll) {
    found = ctx.modelRegistry
      .getAll()
      .find((item) => isMatchingPiModel(item, providerId, target.modelId));
  }

  if (pi.setModel && found !== undefined && found !== null) {
    const ok = await pi.setModel(found);
    if (ok) {
      notify(ctx,
        `Switched to ${providerId}/${target.modelId}.`,
        "info",
      );
      return;
    }
    notify(ctx,
      `Could not switch to "${providerId}/${target.modelId}". Check provider authentication or run /basalt refresh.`,
      "warning",
    );
    return;
  }

  notify(ctx,
    `Select "${providerId}/${target.modelId}" via /model.`,
    "info",
  );
}

async function resolveModelTarget(
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  rawTarget: string,
  action: "load" | "unload" | "sleep" | "wake" | "use",
): Promise<ModelTarget | undefined> {
  const target = rawTarget.trim();

  if (target) {
    const slashIdx = target.indexOf("/");
    if (slashIdx > 0) {
      const serverName = target.slice(0, slashIdx);
      const modelId = target.slice(slashIdx + 1);
      const serverResult = state.results.get(serverName);
      if (serverResult && modelId) {
        return { server: serverResult.server, modelId };
      }
    }

    const matches: ModelEntry[] = [];
    for (const result of state.results.values()) {
      const found = result.models.find(
        (m) => m.config.id === target || m.raw.id === target,
      );
      if (found) {
        matches.push({ server: result.server, model: found });
      }
    }

    if (matches.length === 1) {
      const only = matches[0];
      return { server: only.server, modelId: only.model.config.id };
    }

    if (matches.length > 1) {
      if (isTui(ctx)) {
        const sorted = sortModelsForAction(matches, action);
        const choiceMap = new Map<string, ModelTarget>();
        const labels = sorted.map((entry) => {
          const label = formatModelPickerRow(entry.server.name, entry.model);
          choiceMap.set(label, {
            server: entry.server,
            modelId: entry.model.config.id,
          });
          return label;
        });
        const picked = await ctx.ui.select(
          `Multiple servers have "${target}". Select one to ${action}:`,
          labels,
        );
        return picked ? choiceMap.get(picked) : undefined;
      }
      notify(ctx,
        `Model "${target}" exists on multiple servers. Specify server/model.`,
        "error",
      );
      return undefined;
    }

    notify(ctx,
      `Model "${target}" not found. Run /basalt list or /basalt refresh.`,
      "error",
    );
    return undefined;
  }

  if (isNonTui(ctx)) {
    notify(ctx, `Usage: /basalt ${action} <server/model>`, "error");
    return undefined;
  }

  const entries = sortModelsForAction(collectModelEntries(state), action);
  if (entries.length === 0) {
    notify(ctx, "No models available. Run /basalt refresh first.", "info");
    return undefined;
  }

  const choiceMap = new Map<string, ModelTarget>();
  const labels = entries.map((entry) => {
    const label = formatModelPickerRow(entry.server.name, entry.model);
    choiceMap.set(label, {
      server: entry.server,
      modelId: entry.model.config.id,
    });
    return label;
  });

  const picked = await ctx.ui.select(`Select model to ${action}`, labels);
  return picked ? choiceMap.get(picked) : undefined;
}

async function handleUse(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  rawTarget: string,
): Promise<void> {
  const target = await resolveModelTarget(state, ctx, rawTarget, "use");
  if (!target) return;
  await activateModel(pi, ctx, target);
}

/**
 * Finds a failed model (a `skippedFailed` row) by id and maps it for
 * display. The stored row is already normalized and redacted by the sync
 * pipeline: it is only mapped here, never mutated or redacted again.
 */
function findFailedModelDetails(
  result: ServerSyncResult,
  modelId: string,
): MappedBasaltModel | undefined {
  const row = result.skippedFailed.find((r) => r.id === modelId);
  if (!row) return undefined;
  return mapBasaltModelForDetails(row, result.server) ?? undefined;
}

async function handleInfo(
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  rawTarget: string,
  options: CommandRuntime,
): Promise<void> {
  const target = rawTarget.trim();
  if (!target) {
    // Non-interactive by design: never fall back to the picker here.
    notify(ctx, "Usage: /basalt info <server/model>", "error");
    return;
  }

  // info resolves on its own: unlike the lifecycle actions it never opens a
  // picker, even in TUI mode. A server/model pair matches by config.id or
  // raw.id; a bare id must be unique across all servers. Failed models live
  // in skippedFailed rather than models and match by their row id as well.
  const slashIdx = target.indexOf("/");
  if (slashIdx > 0) {
    const serverName = target.slice(0, slashIdx);
    const modelId = target.slice(slashIdx + 1);
    const result = state.results.get(serverName);
    if (result) {
      const model = result.models.find(
        (m) => m.config.id === modelId || m.raw.id === modelId,
      );
      if (model) {
        const metrics = await collectModelMetrics(result.server, model.config.id, options);
        notify(ctx, formatModelDetails(result.server, model, { metrics }), "info");
        return;
      }
      const failedModel = findFailedModelDetails(result, modelId);
      if (failedModel) {
        notify(ctx, formatModelDetails(result.server, failedModel), "info");
        return;
      }
      notify(ctx,
        `Model "${serverName}/${modelId}" not found. Run /basalt list or /basalt refresh.`,
        "error",
      );
      return;
    }
    // An unknown server prefix falls through to the bare-id search below.
  }

  const matches: Array<{
    server: BasaltServerConfig;
    model: MappedBasaltModel;
    failed: boolean;
  }> = [];
  for (const result of state.results.values()) {
    for (const model of result.models) {
      if (model.config.id === target || model.raw.id === target) {
        matches.push({ server: result.server, model, failed: false });
      }
    }
    const failedModel = findFailedModelDetails(result, target);
    if (failedModel) {
      matches.push({ server: result.server, model: failedModel, failed: true });
    }
  }
  if (matches.length === 1) {
    const only = matches[0];
    const metrics = only.failed
      ? undefined
      : await collectModelMetrics(only.server, only.model.config.id, options);
    notify(ctx, formatModelDetails(only.server, only.model, { metrics }), "info");
    return;
  }
  if (matches.length > 1) {
    notify(ctx,
      `Model "${target}" exists on multiple servers. Specify server/model.`,
      "error",
    );
    return;
  }
  notify(ctx,
    `Model "${target}" not found. Run /basalt list or /basalt refresh.`,
    "error",
  );
}

async function handleBrowse(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options: CommandRuntime,
): Promise<void> {
  if (isNonTui(ctx)) {
    notify(
      ctx,
      formatModelCatalog(state, {
        colors: formatColorsEnabled(ctx),
        width: terminalColumns(),
        current: ctx.model,
      }),
      "info",
    );
    return;
  }

  while (true) {
    const entries = sortModelsForAction(collectModelEntries(state), "use");
    if (entries.length === 0) {
      notify(ctx,
        "No Basalt models available. Run /basalt refresh or /basalt add.",
        "info",
      );
      return;
    }

    const choiceMap = new Map<string, ModelEntry>();
    const labels = entries.map((entry) => {
      const selected = ctx.model?.provider === formatProviderId(entry.server.name)
        && ctx.model.id === entry.model.config.id;
      const row = formatModelPickerRow(entry.server.name, entry.model);
      const label = selected ? `${row}  · current` : row;
      choiceMap.set(label, entry);
      return label;
    });

    const pickedLabel = await ctx.ui.select(menuTitle(ctx, state), labels);
    if (!pickedLabel) return;

    const entry = choiceMap.get(pickedLabel);
    if (!entry) return;

    const isLoaded = entry.model.status === "loaded" && !entry.model.asleep;
    // A sleeping model can either wake in place or be unloaded completely;
    // it never gets both a Load and a Wake action.
    const actions = entry.model.asleep
      ? ["Use this model", "Wake model", "Unload model", "Inspect details", "Back"]
      : isLoaded
        ? ["Use this model", "Unload model", "Sleep model", "Inspect details", "Back"]
        : ["Use this model", "Load model", "Inspect details", "Back"];
    const action = await ctx.ui.select(
      `${entry.server.name}/${entry.model.config.id}`,
      actions,
    );
    if (!action) return;
    if (action === "Back") continue;

    if (action === "Use this model") {
      await activateModel(pi, ctx, {
        server: entry.server,
        modelId: entry.model.config.id,
      });
      return;
    }

    if (action === "Load model" || action === "Unload model") {
      const controlAction = action === "Unload model" ? "unload" : "load";
      await handleModelLifecycle(
        pi,
        state,
        ctx,
        controlAction,
        `${entry.server.name}/${entry.model.config.id}`,
        options,
      );
      if (controlAction === "load") return;
      continue;
    }

    if (action === "Sleep model" || action === "Wake model") {
      await handleModelLifecycle(
        pi,
        state,
        ctx,
        action === "Sleep model" ? "sleep" : "wake",
        `${entry.server.name}/${entry.model.config.id}`,
        options,
      );
      continue;
    }

    if (action === "Inspect details") {
      const metrics = await collectModelMetrics(entry.server, entry.model.config.id, options);
      notify(ctx, formatModelDetails(entry.server, entry.model, { metrics }), "info");
      continue;
    }
  }
}

/**
 * Compares two base URLs by their normalized form. Unparseable URLs never
 * compare equal, so a reconfigured or malformed entry is treated as changed.
 */
function sameNormalizedBaseUrl(a: string, b: string): boolean {
  try {
    return normalizeBaseUrl(a) === normalizeBaseUrl(b);
  } catch {
    return false;
  }
}

/** True when the last sync result for `name` already belongs to `freshServer`'s configuration. */
function resultBelongsToBaseUrl(
  state: BasaltRuntimeState,
  name: string,
  freshBaseUrl: string,
): boolean {
  const result = state.results.get(name);
  return result !== undefined
    && sameNormalizedBaseUrl(result.server.baseUrl, freshBaseUrl);
}

/**
 * True when a pending sync token exists for `name` and its recorded base URL
 * matches `freshBaseUrl`. A token without a recorded URL is treated as
 * stale/unowned, never as belonging to the fresh configuration.
 */
function pendingSyncBelongsToBaseUrl(
  state: BasaltRuntimeState,
  name: string,
  freshBaseUrl: string,
): boolean {
  if (state.syncTokens?.get(name) === undefined) return false;
  const baseUrl = state.syncTokenBaseUrls?.get(name);
  return baseUrl !== undefined
    && sameNormalizedBaseUrl(baseUrl, freshBaseUrl);
}

type ModelControlAction = "unload" | "sleep" | "wake";

const MODEL_CONTROL_PAST: Record<ModelControlAction, string> = {
  unload: "Unloaded",
  sleep: "Slept",
  wake: "Woke",
};

/**
 * Refreshes server state after an unload/sleep/wake control. The config is
 * re-read so a server disabled, removed or re-pointed while the control was
 * in flight is never re-registered from stale state.
 */
async function refreshAfterModelControl(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  action: ModelControlAction,
  target: ModelTarget,
  options: CommandRuntime,
): Promise<void> {
  const past = MODEL_CONTROL_PAST[action];
  const controlTarget = `"${target.server.name}/${target.modelId}"`;

  // The config may have changed while the control POST was in flight (the
  // server disabled, removed or re-pointed). Validate the original target
  // against a fresh config view before any sync, so the post-control refresh
  // can never re-register a stale or disabled provider.
  let freshServer: BasaltServerConfig | undefined;
  try {
    const config = loadConfig({
      globalPath: options.globalPath,
      projectPath: options.projectPath,
      env: options.env,
    });
    freshServer = config.servers.find((s) => s.name === target.server.name);
  } catch {
    // Unreadable/invalid config: never sync stale state. loadConfig errors
    // contain paths and field names, never credential values.
    notify(ctx,
      `${past} ${controlTarget}, but the refresh was skipped: the configuration could not be loaded.`,
      "warning",
    );
    return;
  }

  if (!freshServer || freshServer.enabled === false) {
    // Removed or disabled mid-control: drop the stale state instead of
    // syncing it back into the runtime and Pi providers.
    options.lifecycle.cancelServer(target.server.name);
    const cleaned = forgetServerState(pi, state, target.server.name);
    if (cleaned) options.onRefresh?.();
    notify(ctx,
      freshServer
        ? `${past} ${controlTarget}. Server "${target.server.name}" is disabled; the refresh was skipped.`
        : `${past} ${controlTarget}. Server "${target.server.name}" is no longer configured; the refresh was skipped.`,
      "info",
    );
    return;
  }

  if (!sameNormalizedBaseUrl(freshServer.baseUrl, target.server.baseUrl)) {
    // Reconfigured mid-control: the stale target must not be synced. A
    // refresh may already have registered the fresh configuration while the
    // control was in flight; then everything (provider, signature, result and
    // pending sync token) belongs to the new config and must be preserved.
    // Otherwise clean the stale state, keeping a pending sync token that
    // already belongs to the fresh configuration.
    const freshBaseUrl = freshServer.baseUrl;
    if (resultBelongsToBaseUrl(state, target.server.name, freshBaseUrl)) {
      notify(ctx,
        `${past} ${controlTarget}. The configuration of "${target.server.name}" changed; run /basalt refresh ${target.server.name} to see the updated state.`,
        "info",
      );
      return;
    }
    const preserveSyncToken = pendingSyncBelongsToBaseUrl(
      state,
      target.server.name,
      freshBaseUrl,
    );
    options.lifecycle.cancelServer(target.server.name);
    const cleaned = forgetServerState(pi, state, target.server.name, {
      preserveSyncToken,
    });
    if (cleaned) options.onRefresh?.();
    notify(ctx,
      `${past} ${controlTarget}. The configuration of "${target.server.name}" changed; run /basalt refresh ${target.server.name} to see the updated state.`,
      "info",
    );
    return;
  }

  // Still valid: refresh with the fresh config server, never the stale one.
  const refreshed = await syncServer(pi, freshServer, state, {
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    signal: options?.signal,
  });
  options.onRefresh?.();

  if (refreshed.superseded || refreshed.aborted) {
    notify(ctx,
      refreshed.aborted
        ? `${past} ${controlTarget}. The refresh was aborted; run /basalt refresh to see the updated state.`
        : `${past} ${controlTarget}. A newer sync replaced the refresh; run /basalt refresh to see the updated state.`,
      "info",
    );
    return;
  }

  if (!refreshed.ok) {
    const safeError = scrubServerSecrets(
      refreshed.error ?? "unknown error",
      target.server,
    );
    notify(ctx,
      `${past} ${controlTarget}, but refresh failed: ${safeError}`,
      "warning",
    );
    return;
  }

  const extra = refreshed.hasStarting
    ? " (model starting; run /basalt refresh when ready)"
    : "";
  notify(ctx, `${past} ${controlTarget}.${extra}`, "info");
}

async function handleModelControl(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  action: ModelControlAction,
  target: ModelTarget,
  options: CommandRuntime,
): Promise<void> {
  if (action === "unload" || action === "sleep") {
    // Cancel any stale load monitor (explicit or passive) before removing or
    // sleeping the model so it can never announce Ready/Failed/deadline for
    // a model that is no longer serving.
    options.lifecycle.cancel(target.server, target.modelId);
  }

  // Sleep and wake are synchronous POSTs that can take seconds; show
  // transient feedback while they are in flight and always clear it.
  const label = `"${target.server.name}/${target.modelId}"`;
  const statusText = action === "sleep"
    ? `Sleeping ${label}…`
    : action === "wake"
      ? `Waking ${label}…`
      : undefined;
  const statusKey = `basalt:control:${JSON.stringify([
    target.server.name,
    target.server.baseUrl,
    action,
    target.modelId,
  ])}`;
  const hasStatusLine = typeof ctx.ui.setStatus === "function";
  if (statusText !== undefined) {
    if (hasStatusLine) {
      try {
        ctx.ui.setStatus!(statusKey, statusText);
      } catch {
        // A throwing host status line must never fail the control.
      }
    } else {
      notify(ctx, statusText, "info");
    }
  }

  try {
    const requestOptions = {
      env: options.env,
      fetchImpl: options.fetchImpl,
      ...(options.signal ? { signal: options.signal } : {}),
    };
    if (action === "unload") {
      await unloadModel(target.server, target.modelId, requestOptions);
    } else if (action === "sleep") {
      await sleepModel(target.server, target.modelId, requestOptions);
    } else {
      // Basalt /wake answers only after the model is awake, so a successful
      // response is followed directly by the state refresh below.
      await wakeModel(target.server, target.modelId, requestOptions);
    }
  } catch (err) {
    const baseError = scrubServerSecrets(errorMessage(err), target.server);
    const detail = err instanceof BasaltClientError && err.detail
      ? scrubServerSecrets(err.detail, target.server)
      : undefined;
    const safeError = detail ? `${baseError}: ${detail}` : baseError;
    notify(ctx,
      `Failed to ${action} "${target.server.name}/${target.modelId}": ${safeError}`,
      "error",
    );
    return;
  } finally {
    if (statusText !== undefined && hasStatusLine) {
      try {
        ctx.ui.setStatus!(statusKey, undefined);
      } catch {
        // A throwing host status line must never fail the control.
      }
    }
  }

  await refreshAfterModelControl(pi, state, ctx, action, target, options);
}

async function handleAnswerNow(
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options: CommandRuntime,
): Promise<void> {
  const providerId = ctx.model?.provider?.trim();
  if (!providerId) {
    notify(ctx,
      "No active Basalt model. Select a Basalt model with /model before running /basalt answer-now.",
      "error",
    );
    return;
  }

  let configured: BasaltServerConfig[] | undefined;
  try {
    configured = loadConfig({
      globalPath: options.globalPath,
      projectPath: options.projectPath,
      env: options.env,
    }).servers;
  } catch {
    configured = undefined;
  }
  const configuredMatch = configured?.find(
    (server) => formatProviderId(server.name) === providerId,
  );
  // Fall back to runtime state only when the configuration could not be
  // loaded at all; a readable config that no longer defines the active
  // server must not forward the call to a stale runtime entry.
  const runtimeMatch = configured === undefined
    ? Array.from(state.results.values(), (result) => result.server).find(
        (server) => formatProviderId(server.name) === providerId,
      )
    : undefined;
  const server = configuredMatch ?? runtimeMatch;
  if (!server) {
    notify(ctx,
      `Active model provider "${sanitizeText(providerId, ECHO_MAX_LENGTH)}" is not a configured Basalt server.`,
      "error",
    );
    return;
  }
  if (server.enabled === false) {
    notify(ctx, `Server "${sanitizeText(server.name, ECHO_MAX_LENGTH)}" is disabled.`, "warning");
    return;
  }

  const sessionId = ctx.sessionManager?.getSessionId?.();
  const trimmedSessionId = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!trimmedSessionId) {
    notify(ctx,
      "Cannot determine the current session id. Run /basalt answer-now from an active Pi session.",
      "error",
    );
    return;
  }

  try {
    const body = await answerNow(server, { sessionId: trimmedSessionId }, {
      env: options.env,
      fetchImpl: options.fetchImpl,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const rawRequestId = typeof body.request_id === "string" ? body.request_id : "";
    const rawAnswerState = typeof body.state === "string" ? body.state : "";
    const requestId = sanitizeText(
      scrubServerSecrets(rawRequestId, server),
      ECHO_MAX_LENGTH,
    );
    const answerState = sanitizeText(
      scrubServerSecrets(rawAnswerState, server),
      ECHO_MAX_LENGTH,
    );
    const details = [
      requestId ? `request ${requestId}` : "",
      answerState ? `state ${answerState}` : "",
    ].filter((part) => part.length > 0);
    const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
    notify(ctx,
      `Requested answer now on "${sanitizeText(server.name, ECHO_MAX_LENGTH)}"${suffix}.`,
      "info",
    );
  } catch (err) {
    const baseError = scrubServerSecrets(errorMessage(err), server);
    const detail = err instanceof BasaltClientError && err.detail
      ? scrubServerSecrets(err.detail, server)
      : undefined;
    const safeError = detail ? `${baseError}: ${detail}` : baseError;
    notify(ctx,
      `Failed to request answer now on "${sanitizeText(server.name, ECHO_MAX_LENGTH)}": ${safeError}`,
      "error",
    );
  }
}

async function handleModelLifecycle(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  action: "load" | ModelControlAction,
  rawTarget: string,
  options: CommandRuntime,
): Promise<void> {
  const target = await resolveModelTarget(state, ctx, rawTarget, action);
  if (!target) return;

  if (action === "load") {
    void options.lifecycle.load(target.server, target.modelId, ctx);
    return;
  }

  await handleModelControl(pi, state, ctx, action, target, options);
}

export async function dispatchBasaltCommand(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  options: CommandRuntime,
  args: string,
  ctx: PiCommandContext,
): Promise<void> {
  const trimmed = args.trim();
  const firstSpace = trimmed.search(/\s/);
  let subcommand = (
    firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)
  ).toLowerCase();
  const rest =
    firstSpace === -1 ? "" : trimmed.slice(firstSpace + 1).trim();

  if (!subcommand && isTui(ctx)) {
    const action = await selectAction(ctx, state);
    if (!action) return;
    if (action === "browse") {
      await handleBrowse(pi, state, ctx, options);
      return;
    }
    if (action === "toggle") {
      await handleToggleEnabled(pi, state, ctx, options);
      return;
    }
    subcommand = action;
  }

  switch (subcommand) {
    case "":
    case "list":
      // `list` is the compact catalog and stays fast: no network requests.
      notify(
        ctx,
        formatModelCatalog(state, {
          colors: formatColorsEnabled(ctx),
          width: terminalColumns(),
          current: ctx.model,
        }),
        "info",
      );
      return;
    case "status":
      await handleStatus(state, ctx, rest, options);
      return;
    case "ping":
      await handlePing(state, ctx, options);
      return;
    case "doctor":
      await handleDoctor(state, ctx, options);
      return;
    case "use":
      await handleUse(pi, state, ctx, rest);
      return;
    case "info":
      await handleInfo(state, ctx, rest, options);
      return;
    case "refresh":
      await handleRefresh(pi, state, ctx, rest, options);
      return;
    case "add":
      await handleAdd(pi, state, ctx, options);
      return;
    case "edit":
      await handleEdit(pi, state, ctx, rest, options);
      return;
    case "remove":
      await handleRemove(pi, state, ctx, rest, options);
      return;
    case "load":
      await handleModelLifecycle(pi, state, ctx, "load", rest, options);
      return;
    case "unload":
      await handleModelLifecycle(pi, state, ctx, "unload", rest, options);
      return;
    case "sleep":
      await handleModelLifecycle(pi, state, ctx, "sleep", rest, options);
      return;
    case "wake":
      await handleModelLifecycle(pi, state, ctx, "wake", rest, options);
      return;
    case "answer-now":
      await handleAnswerNow(state, ctx, options);
      return;
    default:
      notify(ctx,
        `Unknown /basalt subcommand "${subcommand}".\n${USAGE_TEXT}`,
        "warning",
      );
      return;
  }
}
