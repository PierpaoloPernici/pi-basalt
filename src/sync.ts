import { createHash } from "node:crypto";
import { BasaltClientError, fetchModels } from "./client.ts";
import { loadConfig, removeServer } from "./config.ts";
import { buildProviderConfig, formatProviderId, mapBasaltModels } from "./mapper.ts";
import type {
  BasaltRuntimeState,
  BasaltServerConfig,
  PiExtensionAPI,
  ServerSyncResult,
} from "./types.ts";

export function createRuntimeState(): BasaltRuntimeState {
  return {
    results: new Map(),
    registeredProviders: new Set(),
  };
}

export function recordSyncFailure(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  result: ServerSyncResult,
): void {
  // A superseded result describes an outdated request; the newer sync owns the state.
  if (result.superseded) return;
  if (result.syncToken && state.syncTokens?.get(result.server.name) !== result.syncToken) return;
  const providerId = formatProviderId(result.server.name);
  if (state.registeredProviders.has(providerId)) {
    pi.unregisterProvider(providerId);
    state.registeredProviders.delete(providerId);
    state.providerSignatures?.delete(providerId);
  }
  state.results.set(result.server.name, result);
}

export async function syncServer(
  pi: PiExtensionAPI,
  server: BasaltServerConfig,
  state: BasaltRuntimeState,
  options?: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; deferFailure?: boolean; signal?: AbortSignal },
): Promise<ServerSyncResult> {
  const startedAt = Date.now();
  // A later sync or removal supersedes this request, including deferred failures.
  const tokens = state.syncTokens ??= new Map<string, symbol>();
  const syncToken = Symbol();
  tokens.set(server.name, syncToken);
  try {
    const { models, latencyMs } = await fetchModels(server, options);
    options?.signal?.throwIfAborted();
    // A newer sync, removal or disable superseded this request: not a failure.
    if (tokens.get(server.name) !== syncToken) {
      return {
        server,
        syncToken,
        ok: false,
        superseded: true,
        error: "Sync superseded",
        latencyMs: Math.max(0, Date.now() - startedAt),
        models: [],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 0,
        syncedAt: Date.now(),
      };
    }
    const { mapped, skippedFailed, hasStarting } = mapBasaltModels(models, server);
    const providerId = formatProviderId(server.name);
    // Re-register only when the provider is unknown or its config changed.
    const providerConfig = buildProviderConfig(server, mapped);
    // Store only a digest: the config contains API keys and header values, and
    // the runtime state must not keep an extra copy of credentials in memory.
    const signature = createHash("sha256")
      .update(JSON.stringify(providerConfig))
      .digest("hex");
    const signatures = state.providerSignatures ??= new Map<string, string>();
    if (!state.registeredProviders.has(providerId) || signatures.get(providerId) !== signature) {
      pi.registerProvider(providerId, providerConfig);
      state.registeredProviders.add(providerId);
      signatures.set(providerId, signature);
    }

    const result: ServerSyncResult = {
      server,
      ok: true,
      latencyMs,
      models: mapped,
      skippedFailed,
      hasStarting,
      registeredCount: mapped.length,
      syncedAt: Date.now(),
    };
    state.results.set(server.name, result);
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A newer sync, removal or disable superseded this request: mark the
    // failure as superseded too so callers never report it as a real error.
    const superseded = tokens.get(server.name) !== syncToken;
    const result: ServerSyncResult = {
      server,
      syncToken,
      ok: false,
      ...(superseded ? { superseded: true } : {}),
      error: superseded ? "Sync superseded" : message,
      errorCode: superseded
        ? undefined
        : err instanceof BasaltClientError
          ? err.code
          : undefined,
      latencyMs: Math.max(0, Date.now() - startedAt),
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    };
    // A proposed server edit can still be cancelled after validation fails.
    if (!options?.deferFailure && !options?.signal?.aborted) recordSyncFailure(pi, state, result);
    return result;
  }
}

export async function syncAllServers(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  options?: {
    globalPath?: string;
    projectPath?: string;
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
  },
): Promise<ServerSyncResult[]> {
  const config = loadConfig({
    globalPath: options?.globalPath,
    projectPath: options?.projectPath,
    env: options?.env,
  });

  const enabledServers = config.servers.filter((s) => s.enabled !== false);
  const enabledNames = new Set(enabledServers.map((s) => s.name));
  const enabledProviderIds = new Set(
    enabledServers.map((s) => formatProviderId(s.name)),
  );

  for (const name of state.syncTokens?.keys() ?? []) {
    if (!enabledNames.has(name)) state.syncTokens?.delete(name);
  }

  for (const providerId of Array.from(state.registeredProviders)) {
    if (!enabledProviderIds.has(providerId)) {
      pi.unregisterProvider(providerId);
      state.registeredProviders.delete(providerId);
      state.providerSignatures?.delete(providerId);
    }
  }

  for (const name of Array.from(state.results.keys())) {
    if (!enabledNames.has(name)) {
      state.results.delete(name);
    }
  }

  return Promise.all(
    enabledServers.map((server) =>
      syncServer(pi, server, state, {
        env: options?.env,
        fetchImpl: options?.fetchImpl,
      }),
    ),
  );
}

export function removeAndUnregisterServer(
  pi: PiExtensionAPI,
  name: string,
  state: BasaltRuntimeState,
  globalPath?: string,
): boolean {
  const { removed } = removeServer(name, globalPath);
  state.syncTokens?.delete(name);
  const providerId = formatProviderId(name);
  if (state.registeredProviders.has(providerId)) {
    pi.unregisterProvider(providerId);
    state.registeredProviders.delete(providerId);
    state.providerSignatures?.delete(providerId);
  }
  state.results.delete(name);
  return removed;
}
