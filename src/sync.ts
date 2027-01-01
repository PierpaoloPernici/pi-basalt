import { randomBytes, scryptSync } from "node:crypto";
import { BasaltClientError, fetchModels } from "./client.ts";
import { loadConfig, removeServer } from "./config.ts";
import { buildProviderConfig, formatProviderId, mapBasaltModels } from "./mapper.ts";
import type {
  BasaltConfigFile,
  BasaltRuntimeState,
  BasaltServerConfig,
  HostKind,
  PiExtensionAPI,
  ServerSyncResult,
} from "./types.ts";

/** Maximum number of servers discovered in parallel by syncAllServers. */
const DISCOVERY_CONCURRENCY = 4;

/** Per-process salt for in-memory provider configuration digests. */
const PROVIDER_SIGNATURE_SALT = randomBytes(16);

export function createRuntimeState(
  host: HostKind = "pi",
  cwd?: string,
): BasaltRuntimeState {
  return {
    host,
    cwd,
    results: new Map(),
    registeredProviders: new Set(),
  };
}

/** Older hosts may not expose unregisterProvider; always clean local state. */
export function unregisterProviderSafely(
  pi: PiExtensionAPI,
  providerId: string,
): void {
  if (typeof pi.unregisterProvider === "function") {
    pi.unregisterProvider(providerId);
  }
}

export function recordSyncFailure(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  result: ServerSyncResult,
): void {
  // A superseded result describes an outdated request; the newer sync owns the state.
  // An aborted result describes a cancelled request; nothing owns the state.
  if (result.superseded || result.aborted) return;
  if (result.syncToken && state.syncTokens?.get(result.server.name) !== result.syncToken) return;
  const providerId = formatProviderId(result.server.name);
  if (state.registeredProviders.has(providerId)) {
    unregisterProviderSafely(pi, providerId);
    state.registeredProviders.delete(providerId);
    state.providerSignatures?.delete(providerId);
  }
  state.results.set(result.server.name, result);
}

function supersededResult(
  server: BasaltServerConfig,
  syncToken: symbol,
  startedAt: number,
): ServerSyncResult {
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

export async function syncServer(
  pi: PiExtensionAPI,
  server: BasaltServerConfig,
  state: BasaltRuntimeState,
  options?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    deferFailure?: boolean;
    signal?: AbortSignal;
    /** Pre-assigned by syncAllServers so a snapshot can be invalidated before a worker starts. */
    syncToken?: symbol;
  },
): Promise<ServerSyncResult> {
  const startedAt = Date.now();
  // A later sync or removal supersedes this request, including deferred failures.
  const tokens = state.syncTokens ??= new Map<string, symbol>();
  let syncToken: symbol;
  if (options?.syncToken) {
    syncToken = options.syncToken;
    // The token was assigned before this worker started; a newer sync may
    // have removed, disabled or replaced this server meanwhile. Never fetch
    // or register on behalf of an outdated configuration snapshot.
    if (tokens.get(server.name) !== syncToken) {
      return supersededResult(server, syncToken, startedAt);
    }
  } else {
    syncToken = Symbol();
    tokens.set(server.name, syncToken);
    // Remember which configuration this token belongs to, so stale-state
    // cleanup can tell a fresh-config pending sync from an outdated one.
    const baseUrls = state.syncTokenBaseUrls ??= new Map<string, string>();
    baseUrls.set(server.name, server.baseUrl);
  }
  try {
    // An already-aborted signal fails fast instead of issuing a request.
    options?.signal?.throwIfAborted();
    const { models, latencyMs, secrets } = await fetchModels(server, options);
    // Credential resolution happened inside the request; re-check
    // abort/supersede before mapping or registering on behalf of a stale
    // sync. Redaction uses the secrets resolved and sent for THIS request,
    // so an env mutation or changed !command output while the request was
    // in flight can never leak the actually-sent credential into a
    // failed-row status.error.
    options?.signal?.throwIfAborted();
    // A newer sync, removal or disable superseded this request: not a failure.
    if (tokens.get(server.name) !== syncToken) {
      return supersededResult(server, syncToken, startedAt);
    }
    const { mapped, skippedFailed, hidden, hasStarting } = mapBasaltModels(
      models,
      server,
      secrets,
      state.host,
    );
    const providerId = formatProviderId(server.name);
    // Re-register only when the provider is unknown or its config changed.
    const providerConfig = buildProviderConfig(server, mapped, state.host);
    // Store only a digest: the config contains API keys and header values, and
    // the runtime state must not keep an extra copy of credentials in memory.
    const signature = scryptSync(
      JSON.stringify(providerConfig),
      PROVIDER_SIGNATURE_SALT,
      32,
      { N: 1024, r: 8, p: 1 },
    ).toString("hex");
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
      ...(hidden && hidden.length > 0 ? { hidden } : {}),
      hasStarting,
      registeredCount: mapped.length,
      syncedAt: Date.now(),
    };
    state.results.set(server.name, result);
    state.saveModels?.(server, mapped, secrets, options?.env, state.host);
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A newer sync, removal or disable superseded this request: mark the
    // failure as superseded too so callers never report it as a real error.
    // Superseded takes precedence over aborted when both happened.
    const superseded = tokens.get(server.name) !== syncToken;
    if (superseded) {
      return supersededResult(server, syncToken, startedAt);
    }
    const aborted = options?.signal?.aborted === true;
    const result: ServerSyncResult = {
      server,
      syncToken,
      ok: false,
      ...(aborted ? { aborted: true } : {}),
      error: aborted ? "Sync aborted" : message,
      errorCode: aborted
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
    host?: HostKind;
    cwd?: string;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    config?: BasaltConfigFile;
    onSettled?: (name: string) => void;
  },
): Promise<ServerSyncResult[]> {
  const config = options?.config ?? loadConfig({
    ...options,
    host: options?.host ?? state.host,
    cwd: options?.cwd ?? state.cwd,
  });

  const enabledServers = config.servers.filter((s) => s.enabled !== false);
  const enabledNames = new Set(enabledServers.map((s) => s.name));
  const enabledProviderIds = new Set(
    enabledServers.map((s) => formatProviderId(s.name)),
  );

  for (const name of state.syncTokens?.keys() ?? []) {
    if (!enabledNames.has(name)) {
      state.syncTokens?.delete(name);
      state.syncTokenBaseUrls?.delete(name);
    }
  }

  for (const providerId of Array.from(state.registeredProviders)) {
    if (!enabledProviderIds.has(providerId)) {
      unregisterProviderSafely(pi, providerId);
      state.registeredProviders.delete(providerId);
      state.providerSignatures?.delete(providerId);
    }
  }

  for (const name of Array.from(state.results.keys())) {
    if (!enabledNames.has(name)) {
      state.results.delete(name);
    }
  }

  // Assign sync tokens for the whole enabled snapshot before starting any
  // worker. A newer refresh that removes, disables or replaces a server prunes
  // or overwrites these tokens, so workers still queued behind the concurrency
  // cap see themselves superseded instead of registering stale servers.
  const syncTokens = state.syncTokens ??= new Map<string, symbol>();
  const syncTokenBaseUrls = state.syncTokenBaseUrls ??= new Map<string, string>();
  const preassignedTokens = enabledServers.map((server) => {
    const token = Symbol();
    syncTokens.set(server.name, token);
    syncTokenBaseUrls.set(server.name, server.baseUrl);
    return token;
  });

  // Bounded concurrency: a fixed pool of workers pulls from the enabled
  // server list, so many configured servers never spawn unbounded parallel
  // discovery while result order still matches the server order.
  const results: ServerSyncResult[] = new Array(enabledServers.length);
  let nextIndex = 0;
  const workerCount = Math.min(DISCOVERY_CONCURRENCY, enabledServers.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < enabledServers.length) {
        const index = nextIndex++;
        results[index] = await syncServer(pi, enabledServers[index]!, state, {
          env: options?.env,
          fetchImpl: options?.fetchImpl,
          signal: options?.signal,
          syncToken: preassignedTokens[index]!,
        });
        options?.onSettled?.(enabledServers[index]!.name);
      }
    }),
  );
  return results;
}

/**
 * Drops every piece of runtime state a server left behind: its pending sync
 * token (invalidating in-flight syncs), its registered provider (with its
 * config signature) and its last sync result. Safe to call for names with
 * no state at all. With `preserveSyncToken: true` the pending sync token
 * (and its recorded base URL) is kept while everything else is still
 * cleaned — used when a newer configuration already owns the name and its
 * in-flight sync must survive the cleanup of the stale state. Returns true
 * when at least one piece was actually cleaned, so callers can react only
 * to real cleanup.
 */
export function forgetServerState(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  name: string,
  options?: { preserveSyncToken?: boolean },
): boolean {
  let cleaned = false;
  if (options?.preserveSyncToken === true) {
    // Keep the token and its ownership record; only the remaining pieces
    // below can count as cleaned.
  } else if (state.syncTokens?.delete(name)) {
    cleaned = true;
    state.syncTokenBaseUrls?.delete(name);
  }
  const providerId = formatProviderId(name);
  if (state.registeredProviders.has(providerId)) {
    unregisterProviderSafely(pi, providerId);
    state.registeredProviders.delete(providerId);
    cleaned = true;
  }
  // Drop an orphaned signature even when no provider is registered anymore.
  if (state.providerSignatures?.delete(providerId)) {
    cleaned = true;
  }
  if (state.results.delete(name)) {
    cleaned = true;
  }
  return cleaned;
}

/** Clear every provider and runtime record belonging to the previous project. */
export function clearRuntimeState(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
): void {
  const names = new Set<string>();
  const addName = (name: string) => {
    // Server names and provider IDs can differ by surrounding whitespace.
    names.add(name);
    names.add(formatProviderId(name));
  };
  for (const name of state.results.keys()) addName(name);
  for (const result of state.results.values()) addName(result.server.name);
  for (const name of state.syncTokens?.keys() ?? []) addName(name);
  for (const name of state.syncTokenBaseUrls?.keys() ?? []) addName(name);
  for (const providerId of state.registeredProviders) addName(providerId);
  for (const providerId of state.providerSignatures?.keys() ?? []) addName(providerId);

  for (const name of names) {
    forgetServerState(pi, state, name);
  }

  // forgetServerState handles the normal records. Clear the collections as a
  // final guard for orphaned ownership entries and name/provider aliases.
  state.results.clear();
  state.registeredProviders.clear();
  state.syncTokens?.clear();
  state.syncTokenBaseUrls?.clear();
  state.providerSignatures?.clear();
}

export function removeAndUnregisterServer(
  pi: PiExtensionAPI,
  name: string,
  state: BasaltRuntimeState,
  globalPath?: string,
  env?: NodeJS.ProcessEnv,
  host: HostKind = state.host ?? "pi",
): boolean {
  const { removed } = removeServer(name, globalPath, env, host);
  if (removed) state.removeModels?.(name, env, host);
  forgetServerState(pi, state, name);
  return removed;
}
