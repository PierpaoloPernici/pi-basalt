import { createHash, randomBytes, scryptSync } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createSnapshotCache,
  type BasaltCacheStore,
  type BasaltDiscoverySnapshot,
  type BasaltHealth,
  type BasaltModel,
} from "basalt-typescript-sdk";
import { resolveBasaltPaths } from "./config.ts";
import type { BasaltServerConfig, HostKind } from "./types.ts";

const TTL_MS = 24 * 60 * 60 * 1000;
const KEY_PREFIX = "basalt-cache:v1:";
const EMPTY_CAPABILITIES = Object.freeze({
  tools: null,
  parallelTools: null,
  vision: null,
  video: null,
  reasoningEffort: null,
  systemRole: null,
  preserveReasoning: null,
});

export interface ModelCacheOptions {
  /** Custom async backing store (defaults to the private filesystem store). */
  store?: BasaltCacheStore;
  /** Clock override in epoch milliseconds (defaults to Date.now). */
  now?: () => number;
}

interface StoredEnvelope {
  salt?: string;
  key: string;
  record: unknown;
}

function identity(server: BasaltServerConfig): string {
  return JSON.stringify({
    name: server.name,
    baseUrl: server.baseUrl,
    webUrl: server.webUrl,
    api: server.api,
    apiKey: server.apiKey,
    headers: server.headers,
    enabled: server.enabled,
    includeUnloaded: server.includeUnloaded,
    includeVideoModality: server.includeVideoModality,
    maxTokensCap: server.maxTokensCap,
    modelOverrides: server.modelOverrides,
  });
}

function isSensitive(server: BasaltServerConfig): boolean {
  return Boolean(
    server.apiKey || (server.headers && Object.keys(server.headers).length > 0),
  );
}

function digestIdentity(config: string, salt: string, sensitive: boolean): string {
  return sensitive
    ? scryptSync(config, Buffer.from(salt, "hex"), 32, { N: 1024, r: 8, p: 1 }).toString("hex")
    : createHash("sha256").update(config).digest("hex");
}

function filePathForServerId(cacheDir: string, serverId: string): string {
  const hash = createHash("sha256").update(serverId).digest("hex");
  return join(cacheDir, `${hash}.json`);
}

// Cache filesystem operations for the same server are serialized in call order,
// so a removal always wins over an earlier in-flight save instead of racing it.
const pendingOperations = new Map<string, Promise<void>>();

function queueCacheOperation<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const previous = pendingOperations.get(path) ?? Promise.resolve();
  const next = previous.then(operation, operation);
  const tracked = next.then(
    () => undefined,
    () => undefined,
  ).finally(() => {
    if (pendingOperations.get(path) === tracked) pendingOperations.delete(path);
  });
  pendingOperations.set(path, tracked);
  return next;
}

async function deleteCacheFile(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // Missing or inaccessible cache files must not block cleanup.
  }
}

function parseServerIdFromKey(key: string): string {
  if (key.startsWith(KEY_PREFIX)) {
    try {
      const parsed = JSON.parse(key.slice(KEY_PREFIX.length)) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        typeof parsed[1] === "string" &&
        parsed[1].length > 0
      ) {
        return parsed[1];
      }
    } catch {
      // Fall through to full-key hashing for unexpected key formats.
    }
  }
  return key;
}

function isStoredEnvelope(value: unknown): value is StoredEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as StoredEnvelope).key === "string" &&
    "record" in value
  );
}

async function atomicWriteJson(
  cacheDir: string,
  targetPath: string,
  payload: StoredEnvelope,
): Promise<void> {
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const temp = `${targetPath}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(payload), { mode: 0o600, flag: "wx" });
    await rename(temp, targetPath);
  } finally {
    try {
      await unlink(temp);
    } catch {
      // Already renamed or never created.
    }
  }
}

async function readEnvelope(targetPath: string): Promise<StoredEnvelope | undefined> {
  try {
    const raw = await readFile(targetPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isStoredEnvelope(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Private filesystem backing store for the SDK snapshot cache.
 * Each server maps to one file named by SHA-256(serverId). The stored
 * envelope retains the full SDK cache key (containing an opaque hashed
 * namespace) so any credential or configuration change misses immediately.
 */
export function createFsCacheStore(
  cacheDir: string,
  saltForWrite?: () => string | undefined,
): BasaltCacheStore {
  return {
    async get(key: string): Promise<unknown> {
      const serverId = parseServerIdFromKey(key);
      const envelope = await readEnvelope(filePathForServerId(cacheDir, serverId));
      if (!envelope || envelope.key !== key) return undefined;
      return envelope.record;
    },
    async set(key: string, value: unknown): Promise<void> {
      const serverId = parseServerIdFromKey(key);
      const salt = saltForWrite?.();
      const envelope: StoredEnvelope = salt
        ? { salt, key, record: value }
        : { key, record: value };
      await atomicWriteJson(cacheDir, filePathForServerId(cacheDir, serverId), envelope);
    },
    async delete(key: string): Promise<void> {
      const serverId = parseServerIdFromKey(key);
      await deleteCacheFile(filePathForServerId(cacheDir, serverId));
    },
  };
}

function stableHealth(): BasaltHealth {
  return {
    status: "ok",
    httpStatus: 200,
    service: "basalt",
    apiKey: null,
    model: null,
    maxContext: null,
    images: null,
    loaded: null,
    loading: null,
    percent: null,
    progress: null,
    message: null,
    contextLimited: false,
    swap: null,
    startup: null,
    loadedModels: null,
    queueLimits: null,
    paused: false,
  };
}

function stableModel(model: BasaltModel): BasaltModel {
  return {
    id: model.id,
    state: "unknown",
    stateRaw: null,
    stateError: null,
    asleep: null,
    contextLength: typeof model.contextLength === "number" ? model.contextLength : null,
    contextSource: model.contextSource ?? null,
    contextConflicts: [],
    inputModalities: model.inputModalities ? [...model.inputModalities] : null,
    outputModalities: model.outputModalities ? [...model.outputModalities] : null,
    capabilities: { ...EMPTY_CAPABILITIES },
    reasoning: model.reasoning
      ? {
          supportedEfforts: [...model.reasoning.supportedEfforts],
          defaultEffort: model.reasoning.defaultEffort ?? null,
        }
      : null,
    source: null,
    ownedBy: null,
    created: null,
    parent: model.parent ?? null,
    kv: null,
    card: null,
    elasticKvCeiling: null,
    parkedMib: null,
    running: null,
    queued: null,
    props: null,
  };
}

function containsSecret(model: BasaltModel, secrets: readonly string[]): boolean {
  const values: unknown[] = [
    model.id,
    model.parent,
    ...(model.inputModalities ?? []),
    ...(model.outputModalities ?? []),
    ...(model.reasoning?.supportedEfforts ?? []),
    model.reasoning?.defaultEffort,
  ];
  return secrets.some((secret) => {
    if (!secret) return false;
    return values.some((value) => {
      if (typeof value !== "string") return false;
      return value.includes(secret) || JSON.stringify(value).includes(secret);
    });
  });
}

function stableSnapshot(
  snapshot: BasaltDiscoverySnapshot,
  secrets: readonly string[],
): BasaltDiscoverySnapshot {
  const models = snapshot.models
    .filter((model) => !containsSecret(model, secrets))
    .map(stableModel);
  return {
    health: stableHealth(),
    models,
    complete: snapshot.complete,
    issues: [],
    observedAt: snapshot.observedAt,
  };
}

function resolveCacheDir(env: NodeJS.ProcessEnv, host: HostKind): string {
  return resolveBasaltPaths({ host, env }).cacheDir;
}

export async function readModelCache(
  server: BasaltServerConfig,
  env: NodeJS.ProcessEnv = process.env,
  host: HostKind = "pi",
  options?: ModelCacheOptions,
): Promise<BasaltDiscoverySnapshot | undefined> {
  try {
    const cacheDir = resolveCacheDir(env, host);
    const path = filePathForServerId(cacheDir, server.name);
    return await queueCacheOperation(path, async () => {
      let salt: string | undefined;
      if (!options?.store) {
        const envelope = await readEnvelope(path);
        if (!envelope) return undefined;
        salt = typeof envelope.salt === "string" ? envelope.salt : undefined;
        if (isSensitive(server) && !salt) return undefined;
      }
      const namespace = digestIdentity(
        identity(server),
        salt ?? "",
        isSensitive(server) && !options?.store,
      );
      const store = options?.store ?? createFsCacheStore(cacheDir);
      const cache = createSnapshotCache(store, {
        ...(options?.now ? { now: options.now } : {}),
      });
      const result = await cache.read(namespace, server.name);
      if (result.status !== "hit" || result.snapshot.models.length === 0) {
        return undefined;
      }
      return result.snapshot;
    });
  } catch {
    return undefined;
  }
}

export async function removeModelCache(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  host: HostKind = "pi",
): Promise<boolean> {
  try {
    const cacheDir = resolveCacheDir(env, host);
    const path = filePathForServerId(cacheDir, name);
    await queueCacheOperation(path, () => deleteCacheFile(path));
    return true;
  } catch {
    // Missing or inaccessible cache files must not block server removal.
    return false;
  }
}

export async function writeModelCache(
  server: BasaltServerConfig,
  snapshot: BasaltDiscoverySnapshot,
  secrets: string[],
  env: NodeJS.ProcessEnv = process.env,
  host: HostKind = "pi",
  options?: ModelCacheOptions,
): Promise<boolean> {
  try {
    const cacheDir = resolveCacheDir(env, host);
    const path = filePathForServerId(cacheDir, server.name);
    return await queueCacheOperation(path, async () => {
      const sensitive = isSensitive(server) && !options?.store;
      const salt = sensitive ? randomBytes(16).toString("hex") : undefined;
      const namespace = digestIdentity(identity(server), salt ?? "", sensitive);
      const sanitized = stableSnapshot(snapshot, secrets);
      const store = options?.store ?? createFsCacheStore(cacheDir, () => salt);
      const cache = createSnapshotCache(store, {
        ...(options?.now ? { now: options.now } : {}),
      });

      if (sanitized.models.length === 0) {
        if (sanitized.complete) {
          return await cache.remove(namespace, server.name);
        }
        return false;
      }

      return await cache.write(namespace, server.name, sanitized, TTL_MS);
    });
  } catch {
    // A cache is an optimization; filesystem failures must not affect sync.
    return false;
  }
}
