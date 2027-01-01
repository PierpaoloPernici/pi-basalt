import { BasaltClientError, fetchHealth, fetchMetrics } from "../client.ts";
import {
  formatSafeBaseUrl,
  getGlobalConfigPath,
  getProjectConfigPath,
  isInsecureRemoteBaseUrl,
  loadConfig,
  normalizeBaseUrl,
  parseSecretReference,
  readConfigFile,
  withStatePathOptions,
} from "../config.ts";
import { formatProviderId, mapBasaltModelForDetails } from "../mapper.ts";
import type { BasaltCommandOptions, CommandRuntime } from "../register.ts";
import { sanitizeText } from "../sanitize.ts";
import { forgetServerState, syncAllServers, syncServer } from "../sync.ts";
import type {
  BasaltConfigFile,
  BasaltHealthResponse,
  BasaltMetricsResponse,
  BasaltRuntimeState,
  BasaltServerConfig,
  HostKind,
  MappedBasaltModel,
  PiCommandContext,
  PiExtensionAPI,
  ServerSyncResult,
} from "../types.ts";
import type { ServerStatusExtras } from "../ui.ts";
import {
  formatColorsEnabled,
  formatModelDetails,
  formatServerList,
  formatSyncFailure,
  formatSyncProblem,
  notify,
  terminalColumns,
} from "../ui.ts";
import {
  DIAGNOSTIC_CONCURRENCY,
  ECHO_MAX_LENGTH,
  errorMessage,
  mapWithConcurrency,
  reconcileRefreshedSession,
} from "./shared.ts";

function summarizeRefresh(
  results: ServerSyncResult[],
  previous: Map<string, ServerSyncResult>,
): {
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
    parts.push(
      recovered ? `${name} is back online. ${models}` : `${name}: ${models}`,
    );
  }
  if (current.some((result) => result.hasStarting)) {
    parts.push("Some models are still starting; run /basalt refresh when ready.");
  }

  return {
    message: parts.join("\n"),
    level: failed ? "warning" : "info",
  };
}

export async function handleRefresh(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  rest: string,
  options?: BasaltCommandOptions,
): Promise<void> {
  options = withStatePathOptions(state, options);
  const target = rest.trim();
  if (target) {
    // Targeted refresh: resolve the server from a fresh config view so a
    // recently edited or removed entry is honored before any request goes out.
    const config = loadConfig(options);
    const server = config.servers.find((s) => s.name === target);
    if (!server) {
      // Gone from the fresh config (removed or never configured): drop any
      // stale runtime state so a removed server cannot keep a provider,
      // result or pending sync token alive. No network calls.
      options?.lifecycle?.cancelServer(target);
      const cleaned = forgetServerState(pi, state, target);
      notify(
        ctx,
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
      notify(
        ctx,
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
    host: options?.host,
    cwd: options?.cwd,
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

/** Short, secret-free description of a health probe failure. */
function formatProbeErrorText(err: unknown): string {
  if (err instanceof BasaltClientError) {
    switch (err.code) {
      case "timeout":
        return "timeout";
      case "network":
        return "network error";
      case "auth":
        return err.status !== undefined
          ? `HTTP ${err.status}`
          : "authentication failed";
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
 * Tolerant view of a /health body: malformed or non-object payloads become
 * an empty object so callers can read optional fields without throwing.
 */
function asHealthResponse(value: unknown): BasaltHealthResponse {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as BasaltHealthResponse)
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
    } else if (
      typeof entry === "object" &&
      entry !== null &&
      !Array.isArray(entry)
    ) {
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
  const idlePhases = new Set([
    "idle",
    "none",
    "done",
    "complete",
    "ready",
    "static",
    "false",
    "0",
  ]);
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
  const phase = typeof record.phase === "string"
    ? record.phase.trim().toLowerCase()
    : "";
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

function formatPingLine(
  server: BasaltServerConfig,
  probe: HealthProbeResult,
): string {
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
  options = withStatePathOptions(state, options);
  try {
    const config = loadConfig(options);
    return config.servers.filter((server) => server.enabled !== false);
  } catch {
    return Array.from(state.results.values(), (result) => result.server)
      .filter((server) => server.enabled !== false);
  }
}

export async function handlePing(
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options: CommandRuntime,
): Promise<void> {
  const servers = resolvePingServers(state, options);
  if (servers.length === 0) {
    notify(
      ctx,
      "No Basalt servers configured. Run /basalt add or set BASALT_URL.",
      "info",
    );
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

  notify(
    ctx,
    lines.join("\n"),
    failures === servers.length ? "warning" : "info",
  );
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

interface ConfigFileReport {
  state: "found" | "not found" | string;
  servers: BasaltServerConfig[];
  invalid: boolean;
}

function describeConfigFile(filePath: string): ConfigFileReport {
  try {
    const file: BasaltConfigFile | null = readConfigFile(filePath);
    return {
      state: file ? "found" : "not found",
      servers: file?.servers ?? [],
      invalid: false,
    };
  } catch (err) {
    // readConfigFile messages contain paths and field names, never values.
    return {
      state: `invalid (${errorMessage(err)})`,
      servers: [],
      invalid: true,
    };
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

function renderDoctorConfigSection(
  globalPath: string,
  projectPath: string,
  env: NodeJS.ProcessEnv,
): {
  lines: string[];
  failed: boolean;
  globalReport: ConfigFileReport;
  projectReport: ConfigFileReport;
} {
  let failed = false;
  const lines: string[] = ["  Config"];
  const globalReport = describeConfigFile(globalPath);
  lines.push(
    doctorConfigRow("Global config", doctorConfigFileValue(globalReport, globalPath)),
  );
  if (globalReport.invalid) failed = true;
  const projectReport = describeConfigFile(projectPath);
  lines.push(
    doctorConfigRow(
      "Project config",
      doctorConfigFileValue(projectReport, projectPath),
    ),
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
      lines.push(doctorConfigRow("BASALT_URL", `✓ present (${host})`));
    } else {
      failed = true;
      lines.push(doctorConfigRow("BASALT_URL", "✕ present (invalid URL)"));
    }
  } else {
    lines.push(doctorConfigRow("BASALT_URL", "· absent"));
  }

  return { lines, failed, globalReport, projectReport };
}

function renderDoctorServerEntry(
  server: BasaltServerConfig,
  origin: "project" | "global" | "BASALT_URL",
  probe: HealthProbeResult | HealthProbeFailure | undefined,
  aborted: boolean,
  state: BasaltRuntimeState,
  env: NodeJS.ProcessEnv,
): { lines: string[]; failed: boolean } {
  let failed = false;
  const lines: string[] = [];
  const name = sanitizeText(server.name, ECHO_MAX_LENGTH);
  const enabledText = server.enabled === false ? "disabled" : "enabled";
  lines.push(`    ${name}  ${origin} · ${enabledText}`);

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
  lines.push(
    doctorServerRow(
      "Credentials",
      credentialParts.length > 0 ? credentialParts.join("; ") : "none",
    ),
  );

  // Surface the separate web listener only when it actually differs from
  // the API base URL, keeping single-port diagnostics quiet.
  const safeWebUrl = formatSafeBaseUrl(server.webUrl);
  if (safeWebUrl.length > 0 && safeWebUrl !== formatSafeBaseUrl(server.baseUrl)) {
    lines.push(doctorServerRow("Controls", safeWebUrl));
  }

  // Only real credentials make plain HTTP a warning-worthy exposure: an
  // empty header object must not trigger a false positive.
  const hasCredential = Boolean(server.apiKey?.trim()) ||
    Object.values(server.headers ?? {}).some((value) => Boolean(value?.trim()));

  if (server.enabled === false) {
    lines.push(doctorServerRow("Health", "skipped (disabled)"));
  } else if (!aborted && probe !== undefined) {
    if ("error" in probe) {
      failed = true;
      lines.push(
        doctorServerRow("Health", `✕ ${formatProbeErrorText(probe.error)}`),
      );
    } else {
      const health = asHealthResponse(probe.health);
      const summary = summarizeHealth(health);
      // ok/loading/starting are healthy states; anything else fails.
      const healthy = summary.status.length === 0 ||
        ["ok", "loading", "starting"].includes(summary.status);
      if (!healthy) failed = true;
      const active = summary.status === "loading" ||
        summary.status === "starting" ||
        summary.paused ||
        summary.swapping;
      const symbol = healthy ? (active ? "◐" : "✓") : "✕";
      const healthParts = [
        `${symbol} ${summary.status.length > 0 ? summary.status : "ok"} · ${probe.latencyMs}ms`,
      ];
      if (summary.paused) healthParts.push("paused");
      if (summary.swapping) healthParts.push("swapping");
      if (summary.detail.length > 0) healthParts.push(summary.detail);
      lines.push(doctorServerRow("Health", healthParts.join(" · ")));
    }
  }
  // An aborted signal omits the health row entirely: cancelled work is
  // neutral, mirroring ping (no failure, no health detail).

  const result = state.results.get(server.name);
  if (server.enabled === false) {
    lines.push(doctorServerRow("Models", "skipped (disabled)"));
  } else if (result) {
    const providerId = formatProviderId(server.name);
    const providerState = state.registeredProviders.has(providerId)
      ? "registered"
      : "not registered";
    if (result.ok) {
      const count = result.models.length;
      lines.push(
        doctorServerRow(
          "Models",
          `${count} ${count === 1 ? "model" : "models"} discovered · provider ${providerState}`,
        ),
      );
    } else {
      failed = true;
      lines.push(
        doctorServerRow(
          "Models",
          `✕ ${formatSyncProblem(result)} · provider ${providerState}`,
        ),
      );
    }
  } else {
    lines.push(
      doctorServerRow("Models", "not synced yet · run /basalt refresh"),
    );
  }

  if (hasCredential) {
    // Credentials reach both listeners (discovery and inference on the
    // API, load/unload controls on webUrl when configured).
    const insecureHosts = Array.from(
      new Set(
        [server.baseUrl, server.webUrl]
          .filter((url): url is string =>
            typeof url === "string" && url.trim().length > 0
          )
          .filter(isInsecureRemoteBaseUrl)
          .map(baseUrlHost),
      ),
    );
    if (insecureHosts.length > 0) {
      failed = true;
      lines.push(
        doctorServerRow(
          "Warning",
          `${name} sends credentials over plain HTTP (${insecureHosts.join(", ")}). Use HTTPS.`,
        ),
      );
    }
  }

  return { lines, failed };
}

async function renderDoctorServerSection(
  state: BasaltRuntimeState,
  options: CommandRuntime,
  globalPath: string,
  projectPath: string,
  env: NodeJS.ProcessEnv,
  globalReport: ConfigFileReport,
  projectReport: ConfigFileReport,
): Promise<{ lines: string[]; failed: boolean }> {
  options = withStatePathOptions(state, options);
  let servers: BasaltServerConfig[] | undefined;
  let serverListError = "";
  try {
    servers = loadConfig({ ...options, globalPath, projectPath, env }).servers;
  } catch (err) {
    // Parse/merge failures leave the server list unusable. These messages
    // contain paths and field names, never credential values.
    serverListError = errorMessage(err);
  }

  const lines: string[] = ["  Servers"];
  if (servers === undefined) {
    // Without a usable server list the per-server section cannot run.
    lines.push(`    ✕ server list invalid (${serverListError})`);
    return { lines, failed: true };
  }
  if (servers.length === 0) {
    lines.push("    · none configured");
    return { lines, failed: false };
  }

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
  const projectNames = new Set(
    projectReport.servers.map((server) => server.name),
  );

  let failed = false;
  for (let index = 0; index < servers.length; index++) {
    const server = servers[index];
    const origin = projectNames.has(server.name)
      ? "project"
      : globalNames.has(server.name)
        ? "global"
        : "BASALT_URL";
    const entry = renderDoctorServerEntry(
      server,
      origin,
      probes[index],
      aborted,
      state,
      env,
    );
    lines.push(...entry.lines);
    if (entry.failed) failed = true;
  }

  return { lines, failed };
}

function renderDoctorRuntimeSection(): { lines: string[]; failed: boolean } {
  const nodeVersion = process.versions.node;
  const [majorText, minorText] = nodeVersion.split(".");
  const major = Number(majorText);
  const minor = Number(minorText ?? "0");
  const nodeOk = Number.isFinite(major) &&
    Number.isFinite(minor) &&
    (major > 22 || (major === 22 && minor >= 18));
  // Single-row section: intentionally compact rather than padded to the
  // config/server label columns.
  const lines: string[] = ["  Runtime"];
  if (nodeOk) {
    lines.push(`    Node  v${nodeVersion}  ✓ ok (requires >=22.18)`);
  } else {
    lines.push(`    Node  v${nodeVersion}  ✕ below the required >=22.18`);
  }
  return { lines, failed: !nodeOk };
}

export async function handleDoctor(
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options: CommandRuntime,
): Promise<void> {
  options = withStatePathOptions(state, options);
  const env = options.env ?? process.env;
  const globalPath = options.globalPath ?? getGlobalConfigPath(env, options.host);
  const projectPath = options.projectPath ?? getProjectConfigPath(options.cwd, options.host);

  const configSection = renderDoctorConfigSection(
    globalPath,
    projectPath,
    env,
  );
  const serverSection = await renderDoctorServerSection(
    state,
    options,
    globalPath,
    projectPath,
    env,
    configSection.globalReport,
    configSection.projectReport,
  );
  const runtimeSection = renderDoctorRuntimeSection();

  const failed =
    configSection.failed || serverSection.failed || runtimeSection.failed;

  // Indentation carries the hierarchy: blank lines between sections are
  // dropped by the notification renderer, so no meaning depends on them.
  notify(
    ctx,
    [
      "Diagnostics",
      ...configSection.lines,
      "",
      ...serverSection.lines,
      "",
      ...runtimeSection.lines,
    ].join("\n"),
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
export async function collectModelMetrics(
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
      timeoutMs: Math.min(
        server.timeoutMs ?? 5000,
        MODEL_METRICS_TIMEOUT_CAP_MS,
      ),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch {
    return undefined;
  }
}

export async function handleStatus(
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  rest: string,
  options: CommandRuntime,
): Promise<void> {
  options = withStatePathOptions(state, options);
  const current = ctx.model;
  const target = rest.trim();
  if (target) {
    // Resolve the target against a fresh config view first: a server
    // disabled in config must never render stale state or suggest a refresh
    // that would refuse to run. An unreadable config cannot confirm
    // anything and simply leaves the target unresolved.
    let configured: BasaltServerConfig | undefined;
    try {
      const config = loadConfig(options);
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
      notify(
        ctx,
        formatServerList(scoped, extras, {
          colors: formatColorsEnabled(ctx),
          width: terminalColumns(),
          current,
        }),
        "info",
      );
      return;
    }
    // Not synced yet: distinguish a configured server from an unknown name
    // without issuing any metrics request.
    if (configured) {
      notify(
        ctx,
        `Server "${target}" has not been synced yet. Run /basalt refresh ${target}.`,
        "warning",
      );
    } else {
      notify(ctx, `Server "${target}" was not found.`, "error");
    }
    return;
  }

  const extras = await collectServerStatusExtras(state, options);
  notify(
    ctx,
    formatServerList(state, extras, {
      colors: formatColorsEnabled(ctx),
      width: terminalColumns(),
      current,
    }),
    "info",
  );
}

/**
 * Finds a failed model (a `skippedFailed` row) by id and maps it for
 * display. The stored row is already normalized and redacted by the sync
 * pipeline: it is only mapped here, never mutated or redacted again.
 */
function findFailedModelDetails(
  result: ServerSyncResult,
  modelId: string,
  host: HostKind = "pi",
): MappedBasaltModel | undefined {
  const row = result.skippedFailed.find((r) => r.id === modelId);
  if (!row) return undefined;
  return mapBasaltModelForDetails(row, result.server, host) ?? undefined;
}

export async function handleInfo(
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  rawTarget: string,
  options: CommandRuntime,
): Promise<void> {
  options = withStatePathOptions(state, options);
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
        const metrics = await collectModelMetrics(
          result.server,
          model.config.id,
          options,
        );
        notify(
          ctx,
          formatModelDetails(result.server, model, { metrics }),
          "info",
        );
        return;
      }
      const failedModel = findFailedModelDetails(result, modelId, options.host);
      if (failedModel) {
        notify(ctx, formatModelDetails(result.server, failedModel), "info");
        return;
      }
      notify(
        ctx,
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
    const failedModel = findFailedModelDetails(result, target, options.host);
    if (failedModel) {
      matches.push({ server: result.server, model: failedModel, failed: true });
    }
  }
  if (matches.length === 1) {
    const only = matches[0];
    const metrics = only.failed
      ? undefined
      : await collectModelMetrics(only.server, only.model.config.id, options);
    notify(
      ctx,
      formatModelDetails(only.server, only.model, { metrics }),
      "info",
    );
    return;
  }
  if (matches.length > 1) {
    notify(
      ctx,
      `Model "${target}" exists on multiple servers. Specify server/model.`,
      "error",
    );
    return;
  }
  notify(
    ctx,
    `Model "${target}" not found. Run /basalt list or /basalt refresh.`,
    "error",
  );
}
