import { createHash, randomBytes, scryptSync } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { resolveBasaltPaths } from "./config.ts";
import type { BasaltModel, BasaltServerConfig, HostKind, MappedBasaltModel } from "./types.ts";

const TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_VERSION = 1;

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

function filePath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  host: HostKind = "pi",
): string {
  const key = createHash("sha256").update(name).digest("hex");
  return join(resolveBasaltPaths({ host, env }).cacheDir, `${key}.json`);
}

function digest(config: string, salt: string, sensitive: boolean): string {
  return sensitive
    ? scryptSync(config, Buffer.from(salt, "hex"), 32, { N: 1024, r: 8, p: 1 }).toString("hex")
    : createHash("sha256").update(config).digest("hex");
}

function isSensitive(server: BasaltServerConfig): boolean {
  return Boolean(server.apiKey || (server.headers && Object.keys(server.headers).length));
}

function validRows(value: unknown): value is BasaltModel[] {
  return Array.isArray(value) && value.length > 0 && value.every((row) =>
    typeof row === "object" && row !== null && typeof (row as BasaltModel).id === "string");
}

export function readModelCache(
  server: BasaltServerConfig,
  env: NodeJS.ProcessEnv = process.env,
  host: HostKind = "pi",
): BasaltModel[] | undefined {
  try {
    const data = JSON.parse(readFileSync(filePath(server.name, env, host), "utf8")) as Record<string, unknown>;
    if (data.version !== CACHE_VERSION || typeof data.savedAt !== "number" ||
      Date.now() - data.savedAt > TTL_MS || Date.now() < data.savedAt ||
      typeof data.salt !== "string" || typeof data.configDigest !== "string" ||
      data.configDigest !== digest(identity(server), data.salt, isSensitive(server)) || !validRows(data.rows)) return undefined;
    return data.rows;
  } catch {
    return undefined;
  }
}

function cacheRow(model: MappedBasaltModel): BasaltModel {
  const raw = model.raw;
  return {
    id: model.config.id,
    state: "unknown",
    stateRaw: "cached",
    stateError: null,
    asleep: null,
    contextLength: typeof raw.contextLength === "number" ? raw.contextLength : null,
    contextSource: raw.contextSource ?? null,
    contextConflicts: [],
    inputModalities: raw.inputModalities ? [...raw.inputModalities] : null,
    outputModalities: raw.outputModalities ? [...raw.outputModalities] : null,
    capabilities: raw.capabilities ?? {
      tools: null,
      parallelTools: null,
      vision: null,
      video: null,
      reasoningEffort: null,
      systemRole: null,
      preserveReasoning: null,
    },
    reasoning: model.supportedEfforts.length || model.defaultEffort !== null
      ? { supportedEfforts: [...model.supportedEfforts], defaultEffort: model.defaultEffort }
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

export function removeModelCache(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  host: HostKind = "pi",
): void {
  try {
    unlinkSync(filePath(name, env, host));
  } catch {
    // Missing or inaccessible cache files must not block server removal.
  }
}

export function writeModelCache(
  server: BasaltServerConfig,
  mapped: MappedBasaltModel[],
  secrets: string[],
  env: NodeJS.ProcessEnv = process.env,
  host: HostKind = "pi",
): void {
  try {
    // Drop any cache row whose whitelisted values still contain a known secret.
    const rows = mapped.map(cacheRow).filter((row) => {
      const values = [
        row.id,
        row.parent,
        ...(row.inputModalities ?? []),
        ...(row.reasoning?.supportedEfforts ?? []),
        row.reasoning?.defaultEffort,
      ];
      return !secrets.some((secret) => secret && values.some((value) => typeof value === "string" && value.includes(secret)));
    });
    if (rows.length === 0) {
      return removeModelCache(server.name, env, host);
    }
    const path = filePath(server.name, env, host);
    const salt = randomBytes(16).toString("hex");
    const payload = JSON.stringify({ version: CACHE_VERSION, savedAt: Date.now(), salt, configDigest: digest(identity(server), salt, isSensitive(server)), rows });
    const dir = join(resolveBasaltPaths({ host, env }).cacheDir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      writeFileSync(temp, payload, { mode: 0o600, flag: "wx" });
      renameSync(temp, path);
    } finally {
      try { unlinkSync(temp); } catch { /* already renamed */ }
    }
  } catch {
    // A cache is an optimization; filesystem failures must not affect sync.
  }
}
