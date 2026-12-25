import { execSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BasaltConfigFile, BasaltServerConfig } from "./types.ts";

export const DEFAULT_GLOBAL_CONFIG_PATH = path.join(
  os.homedir(),
  ".pi",
  "agent",
  "basalt.json",
);

export function getProjectConfigPath(cwd?: string): string {
  return path.join(cwd ?? process.cwd(), ".pi", "basalt.json");
}

export function normalizeBaseUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) {
    throw new Error("Basalt base URL must not be empty");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid Basalt base URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid Basalt base URL protocol "${parsed.protocol}". Expected http: or https:.`,
    );
  }

  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname.endsWith("/v1")) {
    pathname = pathname.slice(0, -3).replace(/\/+$/, "");
  }

  return `${parsed.origin}${pathname}`;
}

const EXACT_ENV_BRACED_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const EXACT_ENV_SIMPLE_RE = /^\$([A-Za-z_][A-Za-z0-9_]*)$/;
const INTERPOLATED_ENV_BRACED_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export function resolveSecretValue(
  value: string | undefined,
  env?: NodeJS.ProcessEnv,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  if (trimmed.startsWith("!")) {
    const command = trimmed.slice(1).trim();
    if (!command) {
      throw new Error("Secret command must not be empty");
    }

    try {
      const output = execSync(command, {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const resolved = output.trim();
      return resolved.length > 0 ? resolved : undefined;
    } catch {
      throw new Error("Failed to resolve secret from command");
    }
  }

  const sourceEnv = env ?? process.env;

  const bracedMatch = EXACT_ENV_BRACED_RE.exec(trimmed);
  if (bracedMatch) {
    const resolved = sourceEnv[bracedMatch[1]]?.trim();
    return resolved && resolved.length > 0 ? resolved : undefined;
  }

  const simpleMatch = EXACT_ENV_SIMPLE_RE.exec(trimmed);
  if (simpleMatch) {
    const resolved = sourceEnv[simpleMatch[1]]?.trim();
    return resolved && resolved.length > 0 ? resolved : undefined;
  }

  if (INTERPOLATED_ENV_BRACED_RE.test(trimmed)) {
    INTERPOLATED_ENV_BRACED_RE.lastIndex = 0;
    const interpolated = trimmed
      .replace(INTERPOLATED_ENV_BRACED_RE, (_match, name: string) => {
        return sourceEnv[name] ?? "";
      })
      .trim();
    return interpolated.length > 0 ? interpolated : undefined;
  }

  return trimmed;
}

function readConfigFile(filePath: string): BasaltConfigFile | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr.code === "ENOENT") {
      return null;
    }
    throw new Error(`Failed to read Basalt config file: ${filePath}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON in Basalt config file: ${filePath}`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `Invalid Basalt config file (${filePath}): expected a JSON object`,
    );
  }

  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.servers)) {
    throw new Error(
      `Invalid Basalt config file (${filePath}): "servers" must be an array`,
    );
  }

  const servers: BasaltServerConfig[] = [];
  for (let i = 0; i < record.servers.length; i++) {
    const item = record.servers[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(
        `Invalid Basalt config file (${filePath}): servers[${i}] must be an object`,
      );
    }
    const server = item as BasaltServerConfig;
    if (typeof server.name !== "string" || !server.name.trim()) {
      throw new Error(
        `Invalid Basalt config file (${filePath}): servers[${i}].name must be a non-empty string`,
      );
    }
    if (server.loadOnSelect !== undefined && !["ask", "always", "lazy"].includes(server.loadOnSelect)) {
      throw new Error(`Invalid servers[${i}].loadOnSelect in ${filePath}. Expected ask, always or lazy.`);
    }
    const timeout = server.loadTimeoutMs;
    if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647)) {
      throw new Error(`Invalid servers[${i}].loadTimeoutMs in ${filePath}. Expected 1 to 2147483647 ms.`);
    }
    servers.push(server);
  }

  return { servers };
}

export function loadConfig(options?: {
  globalPath?: string;
  projectPath?: string;
  env?: NodeJS.ProcessEnv;
}): BasaltConfigFile {
  const env = options?.env ?? process.env;
  const globalPath = options?.globalPath ?? DEFAULT_GLOBAL_CONFIG_PATH;
  const projectPath = options?.projectPath ?? getProjectConfigPath();

  const globalConfig = readConfigFile(globalPath);
  const projectConfig = readConfigFile(projectPath);

  const merged = new Map<string, BasaltServerConfig>();
  for (const server of globalConfig?.servers ?? []) {
    merged.set(server.name, { ...server });
  }
  for (const server of projectConfig?.servers ?? []) {
    // Provider IDs are trimmed, even when the configured names differ.
    if (globalConfig?.servers.some((global) =>
      global.name !== server.name && global.name.trim() === server.name.trim()
    )) {
      throw new Error("Project Basalt server name conflicts with a global provider ID.");
    }
    // Both discovery and Pi consume these fields and may resolve secret references.
    if (Object.hasOwn(server, "apiKey") || Object.hasOwn(server, "headers")) {
      throw new Error(
        "Project Basalt config cannot set apiKey or headers. Set credentials in ~/.pi/agent/basalt.json.",
      );
    }
    const existing = merged.get(server.name);
    if (
      existing &&
      (existing.apiKey || existing.headers) &&
      Object.hasOwn(server, "baseUrl") &&
      (typeof server.baseUrl !== "string" ||
        normalizeBaseUrl(server.baseUrl) !== normalizeBaseUrl(existing.baseUrl))
    ) {
      throw new Error(
        "Project Basalt config cannot change the URL of an authenticated server. Update ~/.pi/agent/basalt.json.",
      );
    }
    merged.set(
      server.name,
      existing ? { ...existing, ...server } : { ...server },
    );
  }

  const servers = Array.from(merged.values());

  if (servers.length === 0) {
    const envUrl = (env.BASALT_URL ?? "").trim();
    if (envUrl.length > 0) {
      const hasApiKey = (env.BASALT_API_KEY ?? "").trim().length > 0;
      const fallbackServer: BasaltServerConfig = {
        name: "basalt",
        baseUrl: envUrl,
      };
      if (hasApiKey) {
        fallbackServer.apiKey = "$BASALT_API_KEY";
      }
      servers.push(fallbackServer);
    }
  }

  return { servers };
}

export function saveGlobalConfig(
  config: BasaltConfigFile,
  globalPath?: string,
): void {
  const target = globalPath ?? DEFAULT_GLOBAL_CONFIG_PATH;
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(config, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  chmodSync(target, 0o600);
}

export function upsertServer(
  server: BasaltServerConfig,
  globalPath?: string,
): BasaltConfigFile {
  const target = globalPath ?? DEFAULT_GLOBAL_CONFIG_PATH;
  const current = readConfigFile(target) ?? { servers: [] };

  const nextServers = [...current.servers];
  const index = nextServers.findIndex((entry) => entry.name === server.name);
  if (index >= 0) {
    nextServers[index] = server;
  } else {
    nextServers.push(server);
  }

  const updated: BasaltConfigFile = { servers: nextServers };
  saveGlobalConfig(updated, target);
  return updated;
}

export function removeServer(
  name: string,
  globalPath?: string,
): { removed: boolean; config: BasaltConfigFile } {
  const target = globalPath ?? DEFAULT_GLOBAL_CONFIG_PATH;
  const current = readConfigFile(target) ?? { servers: [] };

  const nextServers = current.servers.filter((entry) => entry.name !== name);
  const removed = nextServers.length !== current.servers.length;
  const config: BasaltConfigFile = { servers: nextServers };

  if (removed) {
    saveGlobalConfig(config, target);
  }

  return { removed, config };
}
