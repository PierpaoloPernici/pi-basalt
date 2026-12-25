import { fetchHealth, loadModel, unloadModel } from "./client.ts";
import { getBasaltArgumentCompletions } from "./completions.ts";
import { loadConfig, normalizeBaseUrl, upsertServer } from "./config.ts";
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
  formatModelDetails,
  formatModelPickerRow,
  formatServerList,
  sortModelsForAction,
} from "./ui.ts";

export { formatServerList } from "./ui.ts";

export interface BasaltCommandOptions {
  globalPath?: string;
  projectPath?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

const API_PROTOCOLS: BasaltApiProtocol[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
];

const MENU_OPTIONS = [
  "Browse models",
  "List models",
  "Refresh",
  "Add server",
  "Edit server",
  "Remove server",
  "Load model",
  "Unload model",
];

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

function scrubSecret(message: string, secret: string | undefined): string {
  if (!secret) return message;
  const trimmed = secret.trim();
  if (!trimmed || trimmed.startsWith("$") || trimmed.startsWith("!")) {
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

function summarizeRefresh(results: ServerSyncResult[]): {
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

  let okCount = 0;
  let failCount = 0;
  let totalModels = 0;
  let anyStarting = false;
  const failures: string[] = [];

  for (const r of results) {
    if (r.ok) {
      okCount += 1;
    } else {
      failCount += 1;
      failures.push(`${r.server.name}: ${r.error ?? "unknown error"}`);
    }
    totalModels += r.registeredCount;
    if (r.hasStarting) anyStarting = true;
  }

  const parts = [
    `Basalt refresh: ${okCount} ok, ${failCount} failed, ${totalModels} model(s) registered.`,
  ];
  if (failures.length > 0) {
    parts.push(`Failures: ${failures.join("; ")}.`);
  }
  if (anyStarting) {
    parts.push("Some models are still starting; run /basalt refresh when ready.");
  }

  return {
    message: parts.join(" "),
    level: failCount > 0 ? "warning" : "info",
  };
}

async function handleRefresh(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options?: BasaltCommandOptions,
): Promise<void> {
  const results = await syncAllServers(pi, state, {
    globalPath: options?.globalPath,
    projectPath: options?.projectPath,
    env: options?.env,
    fetchImpl: options?.fetchImpl,
  });
  const summary = summarizeRefresh(results);
  ctx.ui.notify(summary.message, summary.level);
}

async function handleAdd(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options?: BasaltCommandOptions,
): Promise<void> {
  if (ctx.mode && ctx.mode !== "tui") {
    ctx.ui.notify(
      "Interactive /basalt add requires TUI mode.",
      "error",
    );
    return;
  }

  const rawName = await ctx.ui.input("Server name (Enter for: basalt)", "basalt");
  if (rawName === undefined) {
    ctx.ui.notify("Add server canceled.", "info");
    return;
  }
  const name = rawName.trim() || "basalt";

  const rawUrl = await ctx.ui.input(
    "Server URL (Enter for: http://127.0.0.1:8080)",
    "http://127.0.0.1:8080",
  );
  if (rawUrl === undefined) {
    ctx.ui.notify("Add server canceled.", "info");
    return;
  }

  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(rawUrl.trim() || "http://127.0.0.1:8080");
  } catch (err) {
    ctx.ui.notify(`Invalid server URL: ${errorMessage(err)}`, "error");
    return;
  }

  let health: BasaltHealthResponse | undefined;
  try {
    health = await fetchHealth(baseUrl, { fetchImpl: options?.fetchImpl });
  } catch {
    // Health endpoint check is best-effort before API key prompt.
  }

  const keyPrompt =
    health?.api_key === true
      ? "API key (required by server; literal, $ENV_VAR, or !command)"
      : "API key (optional; literal, $ENV_VAR, or !command)";
  const rawApiKey = await ctx.ui.input(keyPrompt, "");
  if (rawApiKey === undefined) {
    ctx.ui.notify("Add server canceled.", "info");
    return;
  }
  const apiKey = rawApiKey.trim() || undefined;

  const selectedApi = await ctx.ui.select("API protocol", API_PROTOCOLS);
  if (selectedApi === undefined) {
    ctx.ui.notify("Add server canceled.", "info");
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

  const result = await syncServer(pi, server, state, {
    deferFailure: true,
    env: options?.env,
    fetchImpl: options?.fetchImpl,
  });

  if (!result.ok) {
    const safeError = scrubSecret(result.error ?? "unknown error", apiKey);
    const saveAnyway = await ctx.ui.confirm(
      `Validation failed for "${name}" (${safeError}). Save anyway?`,
    );
    if (!saveAnyway) {
      ctx.ui.notify(`Canceled saving "${name}".`, "info");
      return;
    }
  }

  upsertServer(server, options?.globalPath);
  if (!result.ok) recordSyncFailure(pi, state, result);

  if (result.ok) {
    ctx.ui.notify(
      `Added Basalt server "${name}" (${baseUrl}, ${result.registeredCount} model(s) registered).`,
      "info",
    );
  } else {
    ctx.ui.notify(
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
    ctx.ui.notify("Interactive /basalt edit requires TUI mode.", "error");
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
      ctx.ui.notify("No Basalt servers configured to edit.", "info");
      return;
    }
    const picked = await ctx.ui.select("Edit Basalt server", names);
    if (!picked) {
      ctx.ui.notify("Edit server canceled.", "info");
      return;
    }
    name = picked;
  }

  const existing =
    config.servers.find((s) => s.name === name) ??
    state.results.get(name)?.server;
  if (!existing) {
    ctx.ui.notify(`Basalt server "${name}" was not found.`, "error");
    return;
  }

  const rawUrl = await ctx.ui.input(
    `Server URL (Enter to keep: ${existing.baseUrl})`,
    existing.baseUrl,
  );
  if (rawUrl === undefined) {
    ctx.ui.notify("Edit server canceled.", "info");
    return;
  }

  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(rawUrl.trim() || existing.baseUrl);
  } catch (err) {
    ctx.ui.notify(`Invalid server URL: ${errorMessage(err)}`, "error");
    return;
  }

  const isRef = Boolean(
    existing.apiKey &&
      (existing.apiKey.startsWith("$") || existing.apiKey.startsWith("!")),
  );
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
    ctx.ui.notify("Edit server canceled.", "info");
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
    ctx.ui.notify("Edit server canceled.", "info");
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
    ctx.ui.notify("Edit server canceled.", "info");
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
      ctx.ui.notify(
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
    ctx.ui.notify("Edit server canceled.", "info");
    return;
  }
  const includeUnloaded = includeUnloadedChoice === "Yes";

  const includeVideoChoice = await ctx.ui.select(
    "Include video modality in Pi input",
    existing.includeVideoModality === true ? ["Yes", "No"] : ["No", "Yes"],
  );
  if (includeVideoChoice === undefined) {
    ctx.ui.notify("Edit server canceled.", "info");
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

  const result = await syncServer(pi, updated, state, {
    deferFailure: true,
    env: options?.env,
    fetchImpl: options?.fetchImpl,
  });

  if (!result.ok) {
    let safeError = scrubSecret(result.error ?? "unknown error", nextApiKey);
    safeError = scrubSecret(safeError, existing.apiKey);
    const saveAnyway = await ctx.ui.confirm(
      `Validation failed for "${name}" (${safeError}). Save anyway?`,
    );
    if (!saveAnyway) {
      ctx.ui.notify(`Canceled updating "${name}".`, "info");
      return;
    }
  }

  upsertServer(updated, options?.globalPath);
  if (!result.ok) recordSyncFailure(pi, state, result);

  if (result.ok) {
    ctx.ui.notify(
      `Updated Basalt server "${name}" (${baseUrl}, ${result.registeredCount} model(s) registered).`,
      "info",
    );
  } else {
    ctx.ui.notify(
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
      ctx.ui.notify("Usage: /basalt remove <name>", "error");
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
      ctx.ui.notify("No Basalt servers configured to remove.", "info");
      return;
    }
    const picked = await ctx.ui.select("Remove Basalt server", names);
    if (!picked) {
      ctx.ui.notify("Remove server canceled.", "info");
      return;
    }
    name = picked;
  }

  const confirmed = await ctx.ui.confirm(`Remove Basalt server "${name}"?`);
  if (!confirmed) {
    ctx.ui.notify(`Removal of "${name}" canceled.`, "info");
    return;
  }

  const removed = removeAndUnregisterServer(
    pi,
    name,
    state,
    options?.globalPath,
  );
  if (removed) {
    ctx.ui.notify(`Removed Basalt server "${name}".`, "info");
  } else {
    ctx.ui.notify(`Basalt server "${name}" was not found.`, "warning");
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
  state: BasaltRuntimeState,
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
      const mapped = state.results
        .get(target.server.name)
        ?.models.find(
          (m) => m.config.id === target.modelId || m.raw.id === target.modelId,
        );
      const note =
        mapped && (mapped.status === "unloaded" || mapped.asleep)
          ? " (will load on first request)"
          : "";
      ctx.ui.notify(
        `Switched to ${providerId}/${target.modelId}${note}.`,
        "info",
      );
      return;
    }
    ctx.ui.notify(
      `Could not switch to "${providerId}/${target.modelId}". Check provider authentication or run /basalt refresh.`,
      "warning",
    );
    return;
  }

  ctx.ui.notify(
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
      ctx.ui.notify(
        `Model "${target}" exists on multiple servers. Specify server/model.`,
        "error",
      );
      return undefined;
    }

    ctx.ui.notify(
      `Model "${target}" not found. Run /basalt list or /basalt refresh.`,
      "error",
    );
    return undefined;
  }

  if (ctx.mode && ctx.mode !== "tui") {
    ctx.ui.notify(`Usage: /basalt ${action} <server/model>`, "error");
    return undefined;
  }

  const entries = sortModelsForAction(collectModelEntries(state), action);
  if (entries.length === 0) {
    ctx.ui.notify("No models available. Run /basalt refresh first.", "info");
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
  await activateModel(pi, state, ctx, target);
}

async function handleBrowse(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options?: BasaltCommandOptions,
): Promise<void> {
  if (ctx.mode && ctx.mode !== "tui") {
    ctx.ui.notify(formatServerList(state), "info");
    return;
  }

  while (true) {
    const entries = sortModelsForAction(collectModelEntries(state), "use");
    if (entries.length === 0) {
      ctx.ui.notify(
        "No Basalt models available. Run /basalt refresh or /basalt add.",
        "info",
      );
      return;
    }

    const choiceMap = new Map<string, ModelEntry>();
    const labels = entries.map((entry) => {
      const label = formatModelPickerRow(entry.server.name, entry.model);
      choiceMap.set(label, entry);
      return label;
    });

    const pickedLabel = await ctx.ui.select("Basalt models", labels);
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
      await activateModel(pi, state, ctx, {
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
      continue;
    }

    if (action === "Inspect details") {
      ctx.ui.notify(formatModelDetails(entry.server, entry.model), "info");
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
  options?: BasaltCommandOptions,
): Promise<void> {
  const target = await resolveModelTarget(state, ctx, rawTarget, action);
  if (!target) return;

  try {
    if (action === "load") {
      await loadModel(target.server, target.modelId, {
        env: options?.env,
        fetchImpl: options?.fetchImpl,
      });
    } else {
      await unloadModel(target.server, target.modelId, {
        env: options?.env,
        fetchImpl: options?.fetchImpl,
      });
    }
  } catch (err) {
    const safeError = scrubSecret(errorMessage(err), target.server.apiKey);
    ctx.ui.notify(
      `Failed to ${action} "${target.server.name}/${target.modelId}": ${safeError}`,
      "error",
    );
    return;
  }

  const refreshed = await syncServer(pi, target.server, state, {
    env: options?.env,
    fetchImpl: options?.fetchImpl,
  });
  const verb = action === "load" ? "Loaded" : "Unloaded";

  if (!refreshed.ok) {
    const safeError = scrubSecret(
      refreshed.error ?? "unknown error",
      target.server.apiKey,
    );
    ctx.ui.notify(
      `${verb} "${target.server.name}/${target.modelId}", but refresh failed: ${safeError}`,
      "warning",
    );
    return;
  }

  const extra = refreshed.hasStarting
    ? " (model starting; run /basalt refresh when ready)"
    : "";
  ctx.ui.notify(
    `${verb} "${target.server.name}/${target.modelId}".${extra}`,
    "info",
  );
}

export function registerBasaltCommand(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  options?: BasaltCommandOptions,
): void {
  pi.registerCommand("basalt", {
    description: "Inspect and manage Basalt LLM servers and models",
    getArgumentCompletions: (prefix) =>
      getBasaltArgumentCompletions(prefix, state, options),
    handler: async (args: string, ctx: PiCommandContext): Promise<void> => {
      const trimmed = args.trim();
      const firstSpace = trimmed.search(/\s/);
      const subcommand = (
        firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)
      ).toLowerCase();
      const rest =
        firstSpace === -1 ? "" : trimmed.slice(firstSpace + 1).trim();

      switch (subcommand) {
        case "": {
          if (ctx.mode === "tui") {
            const choice = await ctx.ui.select("Basalt", MENU_OPTIONS);
            if (!choice) return;
            switch (choice) {
              case "Browse models":
                await handleBrowse(pi, state, ctx, options);
                return;
              case "List models":
                ctx.ui.notify(formatServerList(state), "info");
                return;
              case "Refresh":
                await handleRefresh(pi, state, ctx, options);
                return;
              case "Add server":
                await handleAdd(pi, state, ctx, options);
                return;
              case "Edit server":
                await handleEdit(pi, state, ctx, "", options);
                return;
              case "Remove server":
                await handleRemove(pi, state, ctx, "", options);
                return;
              case "Load model":
                await handleModelLifecycle(pi, state, ctx, "load", "", options);
                return;
              case "Unload model":
                await handleModelLifecycle(
                  pi,
                  state,
                  ctx,
                  "unload",
                  "",
                  options,
                );
                return;
              default:
                return;
            }
          }
          ctx.ui.notify(formatServerList(state), "info");
          return;
        }
        case "list":
        case "status":
          ctx.ui.notify(formatServerList(state), "info");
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
          ctx.ui.notify(
            `Unknown /basalt subcommand "${subcommand}".\n${USAGE_TEXT}`,
            "warning",
          );
          return;
      }
    },
  });
}
