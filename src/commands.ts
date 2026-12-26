import { fetchHealth, unloadModel } from "./client.ts";
import { getBasaltArgumentCompletions } from "./completions.ts";
import {
  DEFAULT_GLOBAL_CONFIG_PATH,
  getProjectConfigPath,
  isSecretReference,
  isInsecureRemoteBaseUrl,
  loadConfig,
  normalizeBaseUrl,
  readConfigFile,
  upsertServer,
} from "./config.ts";
import { createLifecycle } from "./lifecycle.ts";
import { formatProviderId } from "./mapper.ts";
import {
  recordSyncFailure,
  removeAndUnregisterServer,
  syncAllServers,
  syncServer,
} from "./sync.ts";
import type {
  BasaltApiProtocol,
  BasaltHealthResponse,
  BasaltRuntimeState,
  BasaltServerConfig,
  PiCommandContext,
  PiExtensionAPI,
  ServerSyncResult,
} from "./types.ts";
import type { ModelEntry } from "./ui.ts";
import {
  menuTitle,
  notify,
  formatModelDetails,
  formatModelPickerRow,
  formatServerList,
  formatSyncFailure,
  sortModelsForAction,
} from "./ui.ts";

export { formatServerList } from "./ui.ts";

export interface BasaltCommandOptions {
  globalPath?: string;
  projectPath?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  lifecycle?: ReturnType<typeof createLifecycle>;
  onRefresh?: () => void;
  signal?: AbortSignal;
}

type CommandRuntime = BasaltCommandOptions & Required<Pick<BasaltCommandOptions, "lifecycle">>;

const API_PROTOCOLS: BasaltApiProtocol[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
];

const MENU_ACTIONS = new Map([
  ["Browse models", "browse"],
  ["Load model", "load"],
  ["Unload model", "unload"],
  ["Server status", "status"],
  ["Refresh models", "refresh"],
  ["Manage servers", "manage"],
]);

const SERVER_ACTIONS = new Map([
  ["Add server", "add"],
  ["Edit server", "edit"],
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
  "  list | status        Show configured servers and discovered models",
  "  use [server/model]   Switch the active session model",
  "  refresh              Re-sync all servers and update Pi providers",
  "  add                  Interactive wizard to add a Basalt server",
  "  edit [name]          Edit an existing Basalt server",
  "  remove [name]        Remove a server and unregister its provider",
  "  load [server/model]  Load a model on a Basalt server",
  "  unload [server/model] Unload a model from a Basalt server",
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
  notify(ctx,
    `Server "${name}" is defined in the project config (${projectPath}). Edit that file or move it to ~/.pi/agent/basalt.json.`,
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
  return message.split(trimmed).join("[REDACTED]");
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

async function handleRefresh(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options?: BasaltCommandOptions,
): Promise<void> {
  const previous = new Map(state.results);
  const results = await syncAllServers(pi, state, {
    globalPath: options?.globalPath,
    projectPath: options?.projectPath,
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    signal: options?.signal,
  });
  options?.onRefresh?.();
  const summary = summarizeRefresh(results, previous);
  notify(ctx, summary.message, summary.level);
}

async function handleAdd(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options?: BasaltCommandOptions,
): Promise<void> {
  if (ctx.mode && ctx.mode !== "tui") {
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
  // edited explicitly instead of being replaced with a new entry. Pass an
  // empty env so the in-memory BASALT_URL fallback does not shadow the name
  // the user is about to save.
  const existingConfig = loadConfig({
    globalPath: options?.globalPath,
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
  if ((server.apiKey || server.headers) && isInsecureRemoteBaseUrl(baseUrl)) {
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

  upsertServer(server, options?.globalPath);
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
  if (ctx.mode && ctx.mode !== "tui") {
    notify(ctx, "Interactive /basalt edit requires TUI mode.", "error");
    return;
  }

  const config = loadConfig({
    globalPath: options?.globalPath,
    projectPath: options?.projectPath,
    env: options?.env,
  });

  let name = rawName.trim();
  if (!name) {
    const names = Array.from(
      new Set([
        ...config.servers.map((s) => s.name),
        ...state.results.keys(),
      ]),
    );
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
  const globalFile = readConfigFile(
    options?.globalPath ?? DEFAULT_GLOBAL_CONFIG_PATH,
  );
  const inGlobal = globalFile?.servers.some((s) => s.name === name) ?? false;
  if (!inGlobal && isProjectServer(name, options)) {
    notifyProjectOnlyServer(ctx, name, options);
    return;
  }

  const rawUrl = await ctx.ui.input(
    `Server URL (Enter to keep: ${existing.baseUrl})`,
    existing.baseUrl,
  );
  if (rawUrl === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return;
  }

  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(rawUrl.trim() || existing.baseUrl);
  } catch (err) {
    notify(ctx, `Invalid server URL: ${errorMessage(err)}`, "error");
    return;
  }

  const isRef = isSecretReference(existing.apiKey);
  const hasLiteralKey = Boolean(existing.apiKey && !isRef);

  let keyPrompt: string;
  let keyDefault: string;
  if (isRef) {
    keyPrompt = `API key (Enter to keep ${existing.apiKey}, '-' to clear, or new value)`;
    keyDefault = existing.apiKey ?? "";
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
    nextApiKey = existing.apiKey;
  } else if (trimmedKey === "-") {
    nextApiKey = undefined;
  } else {
    nextApiKey = trimmedKey;
  }

  const currentApi: BasaltApiProtocol =
    existing.api && isApiProtocol(existing.api)
      ? existing.api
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

  const currentMaxTokens = existing.maxTokensCap ?? 32768;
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
    existing.includeUnloaded === false ? ["No", "Yes"] : ["Yes", "No"],
  );
  if (includeUnloadedChoice === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return;
  }
  const includeUnloaded = includeUnloadedChoice === "Yes";

  const includeVideoChoice = await ctx.ui.select(
    "Include video modality in Pi input",
    existing.includeVideoModality === true ? ["Yes", "No"] : ["No", "Yes"],
  );
  if (includeVideoChoice === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return;
  }
  const includeVideoModality = includeVideoChoice === "Yes";

  const updated: BasaltServerConfig = {
    ...existing,
    baseUrl,
    api,
    maxTokensCap: parsedMaxTokens,
    includeUnloaded,
    includeVideoModality,
  };
  if (nextApiKey !== undefined) {
    updated.apiKey = nextApiKey;
  } else {
    delete updated.apiKey;
  }

  // Warn before the validation request so credentials are never sent over
  // plain HTTP before the user has been told.
  if ((updated.apiKey || updated.headers) && isInsecureRemoteBaseUrl(baseUrl)) {
    notify(ctx,
      `Server "${name}" sends credentials over plain HTTP. Use HTTPS for remote servers.`,
      "warning",
    );
  }

  const result = await syncServer(pi, updated, state, {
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
    safeError = scrubSecret(safeError, existing.apiKey);
    const saveAnyway = await ctx.ui.confirm(
      `Validation failed for "${name}" (${safeError}). Save anyway?`,
    );
    if (!saveAnyway) {
      notify(ctx, `Canceled updating "${name}".`, "info");
      return;
    }
  }

  upsertServer(updated, options?.globalPath);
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

async function handleRemove(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  rawName: string,
  options?: BasaltCommandOptions,
): Promise<void> {
  let name = rawName.trim();

  if (!name) {
    if (ctx.mode && ctx.mode !== "tui") {
      notify(ctx, "Usage: /basalt remove <name>", "error");
      return;
    }
    const config = loadConfig({
      globalPath: options?.globalPath,
      projectPath: options?.projectPath,
      env: options?.env,
    });
    const names = Array.from(
      new Set([
        ...config.servers.map((s) => s.name),
        ...state.results.keys(),
      ]),
    );
    if (names.length === 0) {
      notify(ctx, "No Basalt servers configured to remove.", "info");
      return;
    }
    const picked = await ctx.ui.select("Remove Basalt server", names);
    if (!picked) {
      notify(ctx, "Remove server canceled.", "info");
      return;
    }
    name = picked;
  }

  // Removal only touches the global config. A project-only server would stay
  // defined after unregistration and be re-added by the next sync, so refuse
  // before asking for confirmation.
  const globalFile = readConfigFile(
    options?.globalPath ?? DEFAULT_GLOBAL_CONFIG_PATH,
  );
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
  }

  const confirmed = await ctx.ui.confirm(`Remove Basalt server "${name}"?`);
  if (!confirmed) {
    notify(ctx, `Removal of "${name}" canceled.`, "info");
    return;
  }

  const removed = removeAndUnregisterServer(
    pi,
    name,
    state,
    options?.globalPath,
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
  action: "load" | "unload" | "use",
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
      if (ctx.mode === "tui") {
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

  if (ctx.mode && ctx.mode !== "tui") {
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

async function handleBrowse(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options: CommandRuntime,
): Promise<void> {
  if (ctx.mode && ctx.mode !== "tui") {
    notify(ctx, formatServerList(state), "info");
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
    const lifecycleLabel = isLoaded ? "Unload model" : "Load model";
    const action = await ctx.ui.select(
      `${entry.server.name}/${entry.model.config.id}`,
      ["Use this model", lifecycleLabel, "Inspect details", "Back"],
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
      await handleModelLifecycle(
        pi,
        state,
        ctx,
        isLoaded ? "unload" : "load",
        `${entry.server.name}/${entry.model.config.id}`,
        options,
      );
      if (!isLoaded) return;
      continue;
    }

    if (action === "Inspect details") {
      notify(ctx, formatModelDetails(entry.server, entry.model), "info");
      continue;
    }
  }
}

async function handleModelLifecycle(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  action: "load" | "unload",
  rawTarget: string,
  options: CommandRuntime,
): Promise<void> {
  const target = await resolveModelTarget(state, ctx, rawTarget, action);
  if (!target) return;

  if (action === "load") {
    void options.lifecycle.load(target.server, target.modelId, ctx);
    return;
  }

  try {
    await unloadModel(target.server, target.modelId, {
      env: options.env,
      fetchImpl: options.fetchImpl,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    const safeError = scrubSecret(errorMessage(err), target.server.apiKey);
    notify(ctx,
      `Failed to unload "${target.server.name}/${target.modelId}": ${safeError}`,
      "error",
    );
    return;
  }

  const refreshed = await syncServer(pi, target.server, state, {
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    signal: options?.signal,
  });
  options.onRefresh?.();

  const unloadedTarget = `"${target.server.name}/${target.modelId}"`;
  if (refreshed.superseded || refreshed.aborted) {
    notify(ctx,
      refreshed.aborted
        ? `Unloaded ${unloadedTarget}. The refresh was aborted; run /basalt refresh to see the updated state.`
        : `Unloaded ${unloadedTarget}. A newer sync replaced the refresh; run /basalt refresh to see the updated state.`,
      "info",
    );
    return;
  }

  if (!refreshed.ok) {
    const safeError = scrubSecret(
      refreshed.error ?? "unknown error",
      target.server.apiKey,
    );
    notify(ctx,
      `Unloaded "${target.server.name}/${target.modelId}", but refresh failed: ${safeError}`,
      "warning",
    );
    return;
  }

  const extra = refreshed.hasStarting
    ? " (model starting; run /basalt refresh when ready)"
    : "";
  notify(ctx,
    `Unloaded "${target.server.name}/${target.modelId}".${extra}`,
    "info",
  );
}

export function registerBasaltCommand(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  config: BasaltCommandOptions = {},
): void {
  const options: CommandRuntime = {
    ...config,
    lifecycle: config.lifecycle ?? createLifecycle(pi, state, config),
  };
  pi.registerCommand("basalt", {
    description: "Inspect and manage Basalt LLM servers and models",
    getArgumentCompletions: (prefix) =>
      getBasaltArgumentCompletions(prefix, state, options),
    handler: async (args: string, ctx: PiCommandContext): Promise<void> => {
      try {
        await dispatchBasaltCommand(pi, state, options, args, ctx);
      } catch (err) {
        // Config/IO errors must never reject the handler; Task A guarantees
        // that config error messages never contain credential values.
        notify(ctx, `Basalt command failed: ${errorMessage(err)}`, "error");
      }
    },
  });
}

async function dispatchBasaltCommand(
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

  if (!subcommand && ctx.mode === "tui") {
    const action = await selectAction(ctx, state);
    if (!action) return;
    if (action === "browse") {
      await handleBrowse(pi, state, ctx, options);
      return;
    }
    subcommand = action;
  }

  switch (subcommand) {
    case "":
    case "list":
    case "status":
      notify(ctx, formatServerList(state), "info");
      return;
    case "use":
      await handleUse(pi, state, ctx, rest);
      return;
    case "refresh":
      await handleRefresh(pi, state, ctx, options);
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
    default:
      notify(ctx,
        `Unknown /basalt subcommand "${subcommand}".\n${USAGE_TEXT}`,
        "warning",
      );
      return;
  }
}
