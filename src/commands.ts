import { fetchHealth, loadModel, unloadModel } from "./client.ts";
import { loadConfig, normalizeBaseUrl, upsertServer } from "./config.ts";
import {
  removeAndUnregisterServer,
  syncAllServers,
  syncServer,
} from "./sync.ts";
import type {
  BasaltApiProtocol,
  BasaltHealthResponse,
  BasaltRuntimeState,
  BasaltServerConfig,
  MappedBasaltModel,
  PiCommandContext,
  PiExtensionAPI,
  ServerSyncResult,
} from "./types.ts";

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
  "List models",
  "Refresh",
  "Add server",
  "Remove server",
  "Load model",
  "Unload model",
];

const USAGE_TEXT = [
  "Usage: /basalt [subcommand]",
  "  list | status        Show configured servers and discovered models",
  "  refresh              Re-sync all servers and update Pi providers",
  "  add                  Interactive wizard to add a Basalt server",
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

function formatModelStatus(model: MappedBasaltModel): string {
  if (model.asleep) {
    if (model.status && model.status !== "loaded" && model.status !== "asleep") {
      return `${model.status},asleep`;
    }
    return "asleep";
  }
  return model.status || "unknown";
}

function formatModalities(model: MappedBasaltModel): string {
  const tags: string[] = ["text"];
  if (model.hasImage) tags.push("img");
  if (model.hasVideo) tags.push("vid");
  const base = tags.join(",");
  if (model.hasVideo && !model.config.input.includes("video")) {
    return `${base} (video off in Pi)`;
  }
  return base;
}

function formatReasoning(model: MappedBasaltModel): string {
  const efforts = model.supportedEfforts;
  if (model.config.reasoning && efforts.length > 0) {
    return `efforts=[${efforts.join(",")}]`;
  }
  return "no-reasoning";
}

export function formatServerList(state: BasaltRuntimeState): string {
  if (state.results.size === 0) {
    return "No Basalt servers configured. Run /basalt add or set BASALT_URL to get started.";
  }

  const blocks: string[] = [];

  for (const result of state.results.values()) {
    const api = result.server.api ?? "openai-completions";
    const statusText = result.ok
      ? "ok"
      : `error: ${result.error ?? "unknown error"}`;
    const lines: string[] = [
      `[${result.server.name}] ${result.server.baseUrl} — ${statusText} (${result.latencyMs}ms, api=${api})`,
    ];

    if (result.models.length === 0) {
      if (result.ok) {
        lines.push("  (no models available)");
      }
    } else {
      for (const model of result.models) {
        const parts = [
          model.config.id,
          formatModelStatus(model),
          `ctx=${model.config.contextWindow} max=${model.config.maxTokens}`,
          formatModalities(model),
          formatReasoning(model),
        ];
        if (model.parent) {
          parts.push(`parent=${model.parent}`);
        }
        if (
          typeof model.raw.running === "number" ||
          typeof model.raw.queued === "number"
        ) {
          parts.push(
            `running=${model.raw.running ?? 0} queued=${model.raw.queued ?? 0}`,
          );
        }
        lines.push(`  - ${parts.join(" | ")}`);
      }
    }

    if (result.skippedFailed.length > 0) {
      const skipped = result.skippedFailed.map((row) => {
        const err = row.status?.error ? ` (${row.status.error})` : "";
        return `${row.id}${err}`;
      });
      lines.push(`  skipped (failed): ${skipped.join(", ")}`);
    }

    if (result.hasStarting) {
      lines.push("  hint: model(s) starting; run /basalt refresh when ready.");
    }

    blocks.push(lines.join("\n"));
  }

  return blocks.join("\n\n");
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

  const rawName = await ctx.ui.input("Server name", "basalt");
  if (rawName === undefined) {
    ctx.ui.notify("Add server canceled.", "info");
    return;
  }
  const name = rawName.trim();
  if (!name) {
    ctx.ui.notify("Server name cannot be empty.", "error");
    return;
  }

  const rawUrl = await ctx.ui.input("Server URL", "http://127.0.0.1:8080");
  if (rawUrl === undefined) {
    ctx.ui.notify("Add server canceled.", "info");
    return;
  }

  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(rawUrl);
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

async function resolveModelTarget(
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  rawTarget: string,
  action: "load" | "unload",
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

    const matches: ModelTarget[] = [];
    for (const result of state.results.values()) {
      const found = result.models.find(
        (m) => m.config.id === target || m.raw.id === target,
      );
      if (found) {
        matches.push({ server: result.server, modelId: found.config.id });
      }
    }

    if (matches.length === 1) {
      return matches[0];
    }

    if (matches.length > 1) {
      if (ctx.mode === "tui") {
        const choiceMap = new Map<string, ModelTarget>();
        const labels = matches.map((m) => {
          const label = `${m.server.name}/${m.modelId}`;
          choiceMap.set(label, m);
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

  const choiceMap = new Map<string, ModelTarget>();
  const labels: string[] = [];
  for (const result of state.results.values()) {
    for (const model of result.models) {
      const label = `${result.server.name}/${model.config.id}`;
      choiceMap.set(label, { server: result.server, modelId: model.config.id });
      labels.push(label);
    }
  }

  if (labels.length === 0) {
    ctx.ui.notify("No models available. Run /basalt refresh first.", "info");
    return undefined;
  }

  const picked = await ctx.ui.select(
    `Select model to ${action}`,
    labels,
  );
  return picked ? choiceMap.get(picked) : undefined;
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
              case "List models":
                ctx.ui.notify(formatServerList(state), "info");
                return;
              case "Refresh":
                await handleRefresh(pi, state, ctx, options);
                return;
              case "Add server":
                await handleAdd(pi, state, ctx, options);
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
        case "refresh":
          await handleRefresh(pi, state, ctx, options);
          return;
        case "add":
          await handleAdd(pi, state, ctx, options);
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
