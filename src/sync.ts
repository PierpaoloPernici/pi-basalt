import { randomBytes, scryptSync } from "node:crypto";
import type {
  BasaltDiscoverySnapshot,
  BasaltErrorDetailHandler,
  BasaltModel,
} from "basalt-typescript-sdk";
import { adaptBasaltError, discoverServer } from "./client.ts";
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

/**
 * Reconciles a discovery snapshot's model list against the last known state
 * for the same server URL.
 * - Complete list (including empty `[]`): authoritative; replaces prior state.
 * - Incomplete list (`complete === false`): updates matching IDs and preserves
 *   unconfirmed absent models from the previous result for the same `baseUrl`.
 */
function reconcileDiscoveryModels(
  snapshot: BasaltDiscoverySnapshot,
  server: BasaltServerConfig,
  previous: ServerSyncResult | undefined,
): BasaltModel[] {
  if (snapshot.complete || !previous || previous.server.baseUrl !== server.baseUrl) {
    return [...snapshot.models];
  }
  const freshIds = new Set(snapshot.models.map((m) => m.id));
  const merged: BasaltModel[] = [...snapshot.models];
  const priorModels: BasaltModel[] = [
    ...previous.models.map((m) => m.raw),
    ...previous.skippedFailed,
    ...(previous.hidden ?? []),
  ];
  for (const prior of priorModels) {
    if (!freshIds.has(prior.id)) {
      freshIds.add(prior.id);
      merged.push(prior);
    }
  }
  return merged;
}

function applyDiscoverySnapshot(
  pi: PiExtensionAPI,
  server: BasaltServerConfig,
  state: BasaltRuntimeState,
  snapshot: BasaltDiscoverySnapshot,
  latencyMs: number,
  secrets: string[],
  env?: NodeJS.ProcessEnv,
): ServerSyncResult {
  const previous = state.results.get(server.name);
  const reconciledModels = reconcileDiscoveryModels(snapshot, server, previous);
  const { mapped, skippedFailed, hidden, hasStarting } = mapBasaltModels(
    reconciledModels,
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
    complete: snapshot.complete,
    ...(snapshot.issues.length > 0 ? { issues: snapshot.issues } : {}),
    snapshot,
  };
  state.results.set(server.name, result);
  const cacheSnapshot: BasaltDiscoverySnapshot = {
    ...snapshot,
    models: mapped.map((m) => m.raw),
  };
  void Promise.resolve(
    state.saveModels?.(server, cacheSnapshot, secrets, env, state.host),
  ).catch(() => {});
  return result;
}

function failedSyncResult(
  server: BasaltServerConfig,
  syncToken: symbol,
  err: unknown,
  startedAt: number,
  secrets: string[] | undefined,
  capturedDetail: string | undefined,
  signal: AbortSignal | undefined,
): ServerSyncResult {
  const aborted = signal?.aborted === true;
  const adapted = aborted
    ? undefined
    : adaptBasaltError(err, secrets, capturedDetail, server.timeoutMs);
  const message = aborted
    ? "Sync aborted"
    : adapted?.message ?? (err instanceof Error ? err.message : String(err));
  return {
    server,
    syncToken,
    ok: false,
    ...(aborted ? { aborted: true } : {}),
    error: message,
    errorCode: aborted ? undefined : adapted?.code,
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
    onErrorDetail?: BasaltErrorDetailHandler;
  },
): Promise<ServerSyncResult> {
  const startedAt = Date.now();
  // A later sync or removal supersedes this request, including deferred failures.
  const tokens = state.syncTokens ??= new Map<string, symbol>();
  let syncToken: symbol;
  if (options?.syncToken) {
    syncToken = options.syncToken;
    if (tokens.get(server.name) !== syncToken) {
      return supersededResult(server, syncToken, startedAt);
    }
  } else {
    syncToken = Symbol();
    tokens.set(server.name, syncToken);
    const baseUrls = state.syncTokenBaseUrls ??= new Map<string, string>();
    baseUrls.set(server.name, server.baseUrl);
  }
  try {
    options?.signal?.throwIfAborted();
    const { snapshot, latencyMs, secrets } = await discoverServer(server, {
      env: options?.env,
      fetchImpl: options?.fetchImpl,
      signal: options?.signal,
      onErrorDetail: options?.onErrorDetail,
    });
    options?.signal?.throwIfAborted();
    if (tokens.get(server.name) !== syncToken) {
      return supersededResult(server, syncToken, startedAt);
    }
    return applyDiscoverySnapshot(
      pi,
      server,
      state,
      snapshot,
      latencyMs,
      secrets,
      options?.env,
    );
  } catch (err) {
    // Superseded takes precedence over aborted when both happened.
    if (tokens.get(server.name) !== syncToken) {
      return supersededResult(server, syncToken, startedAt);
    }
    const result = failedSyncResult(
      server,
      syncToken,
      err,
      startedAt,
      undefined,
      undefined,
      options?.signal,
    );
    if (!options?.deferFailure && !options?.signal?.aborted) {
      recordSyncFailure(pi, state, result);
    }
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
    onErrorDetail?: BasaltErrorDetailHandler;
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

  if (enabledServers.length === 0) {
    return [];
  }

  // Assign sync tokens for the whole enabled snapshot before creating clients
  // or starting any worker.
  const syncTokens = state.syncTokens ??= new Map<string, symbol>();
  const syncTokenBaseUrls = state.syncTokenBaseUrls ??= new Map<string, string>();
  const preassignedTokens = enabledServers.map((server) => {
    const token = Symbol();
    syncTokens.set(server.name, token);
    syncTokenBaseUrls.set(server.name, server.baseUrl);
    return token;
  });

  // Bounded concurrency: each worker resolves credentials and runs discovery
  // independently so a slow !command secret on one server never stalls others.
  // Queued workers check preassigned sync tokens inside syncServer before
  // resolving credentials or issuing HTTP requests, while result order matches
  // the input server list.
  const results: ServerSyncResult[] = new Array(enabledServers.length);
  let nextIndex = 0;
  const workerCount = Math.min(DISCOVERY_CONCURRENCY, enabledServers.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < enabledServers.length) {
        const index = nextIndex++;
        const server = enabledServers[index]!;
        results[index] = await syncServer(pi, server, state, {
          env: options?.env,
          fetchImpl: options?.fetchImpl,
          signal: options?.signal,
          syncToken: preassignedTokens[index]!,
          onErrorDetail: options?.onErrorDetail,
        });
        options?.onSettled?.(server.name);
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
  if (removed) {
    void Promise.resolve(state.removeModels?.(name, env, host)).catch(() => {});
  }
  forgetServerState(pi, state, name);
  return removed;
}
