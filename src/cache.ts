import { createHash, randomBytes, scryptSync } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { resolveBasaltPaths } from "./config.ts";
import type { BasaltModelRow, BasaltServerConfig, HostKind, MappedBasaltModel } from "./types.ts";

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

function validRows(value: unknown): value is BasaltModelRow[] {
  return Array.isArray(value) && value.length > 0 && value.every((row) =>
    typeof row === "object" && row !== null && typeof (row as BasaltModelRow).id === "string");
}

export function readModelCache(
  server: BasaltServerConfig,
  env: NodeJS.ProcessEnv = process.env,
  host: HostKind = "pi",
): BasaltModelRow[] | undefined {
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

function cacheRow(model: MappedBasaltModel): BasaltModelRow {
  const raw = model.raw;
  const row: BasaltModelRow = { id: model.config.id };
  if (model.parent !== undefined) row.parent = model.parent;
  if (typeof raw.context_length === "number") row.context_length = raw.context_length;
  if (typeof raw.meta?.n_ctx === "number") row.meta = { n_ctx: raw.meta.n_ctx };
  if (raw.architecture?.input_modalities) row.architecture = { input_modalities: [...raw.architecture.input_modalities] };
  if (model.supportedEfforts.length || model.defaultEffort !== null) {
    row.reasoning = { supported_efforts: [...model.supportedEfforts], default_effort: model.defaultEffort };
  }
  return row;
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
      const values = [row.id, row.parent, ...(row.architecture?.input_modalities ?? []), ...(row.reasoning?.supported_efforts ?? []), row.reasoning?.default_effort];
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
