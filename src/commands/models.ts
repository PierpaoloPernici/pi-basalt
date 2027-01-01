import { answerNow, sleepModel, unloadModel, wakeModel } from "../client.ts";
import { loadConfig } from "../config.ts";
import { formatProviderId } from "../mapper.ts";
import type { CommandRuntime } from "../register.ts";
import { sanitizeText } from "../sanitize.ts";
import { forgetServerState, syncServer } from "../sync.ts";
import type {
  BasaltRuntimeState,
  BasaltServerConfig,
  PiCommandContext,
  PiExtensionAPI,
} from "../types.ts";
import type { ModelEntry } from "../ui.ts";
import {
  formatColorsEnabled,
  formatModelCatalog,
  formatModelDetails,
  formatModelPickerRow,
  isNonTui,
  isTui,
  menuTitle,
  notify,
  sortModelsForAction,
  terminalColumns,
} from "../ui.ts";
import { collectModelMetrics } from "./diagnostics.ts";
import {
  ECHO_MAX_LENGTH,
  collectModelEntries,
  formatClientError,
  sameNormalizedBaseUrl,
  scrubServerSecrets,
} from "./shared.ts";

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
      notify(ctx, `Switched to ${providerId}/${target.modelId}.`, "info");
      return;
    }
    notify(
      ctx,
      `Could not switch to "${providerId}/${target.modelId}". Check provider authentication or run /basalt refresh.`,
      "warning",
    );
    return;
  }

  notify(ctx, `Select "${providerId}/${target.modelId}" via /model.`, "info");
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
      notify(
        ctx,
        `Model "${target}" exists on multiple servers. Specify server/model.`,
        "error",
      );
      return undefined;
    }

    notify(
      ctx,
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

export async function handleUse(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  rawTarget: string,
): Promise<void> {
  const target = await resolveModelTarget(state, ctx, rawTarget, "use");
  if (!target) return;
  await activateModel(pi, ctx, target);
}

export async function handleBrowse(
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
      notify(
        ctx,
        "No Basalt models available. Run /basalt refresh or /basalt add.",
        "info",
      );
      return;
    }

    const choiceMap = new Map<string, ModelEntry>();
    const labels = entries.map((entry) => {
      const selected =
        ctx.model?.provider === formatProviderId(entry.server.name) &&
        ctx.model.id === entry.model.config.id;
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
      const metrics = await collectModelMetrics(
        entry.server,
        entry.model.config.id,
        options,
      );
      notify(
        ctx,
        formatModelDetails(entry.server, entry.model, { metrics }),
        "info",
      );
      continue;
    }
  }
}

/** True when the last sync result for `name` already belongs to `freshServer`'s configuration. */
function resultBelongsToBaseUrl(
  state: BasaltRuntimeState,
  name: string,
  freshBaseUrl: string,
): boolean {
  const result = state.results.get(name);
  return (
    result !== undefined &&
    sameNormalizedBaseUrl(result.server.baseUrl, freshBaseUrl)
  );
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
  return baseUrl !== undefined && sameNormalizedBaseUrl(baseUrl, freshBaseUrl);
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
    notify(
      ctx,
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
    notify(
      ctx,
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
      notify(
        ctx,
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
    notify(
      ctx,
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
    notify(
      ctx,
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
    notify(
      ctx,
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
    notify(
      ctx,
      `Failed to ${action} "${target.server.name}/${target.modelId}": ${formatClientError(err, target.server)}`,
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

export async function handleAnswerNow(
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options: CommandRuntime,
): Promise<void> {
  const providerId = ctx.model?.provider?.trim();
  if (!providerId) {
    notify(
      ctx,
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
    notify(
      ctx,
      `Active model provider "${sanitizeText(providerId, ECHO_MAX_LENGTH)}" is not a configured Basalt server.`,
      "error",
    );
    return;
  }
  if (server.enabled === false) {
    notify(
      ctx,
      `Server "${sanitizeText(server.name, ECHO_MAX_LENGTH)}" is disabled.`,
      "warning",
    );
    return;
  }

  const sessionId = ctx.sessionManager?.getSessionId?.();
  const trimmedSessionId = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!trimmedSessionId) {
    notify(
      ctx,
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
    notify(
      ctx,
      `Requested answer now on "${sanitizeText(server.name, ECHO_MAX_LENGTH)}"${suffix}.`,
      "info",
    );
  } catch (err) {
    notify(
      ctx,
      `Failed to request answer now on "${sanitizeText(server.name, ECHO_MAX_LENGTH)}": ${formatClientError(err, server)}`,
      "error",
    );
  }
}

export async function handleModelLifecycle(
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
