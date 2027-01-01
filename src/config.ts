import { exec, execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  fchmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeText } from "./sanitize.ts";
import type {
  BasaltApiProtocol,
  BasaltConfigFile,
  BasaltServerConfig,
  HostKind,
  PiExtensionAPI,
  PiReasoningBudgetLevel,
} from "./types.ts";

export const DEFAULT_STARTUP_BUDGET_MS = 300;
export const REASONING_BUDGET_LEVELS: readonly PiReasoningBudgetLevel[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Resolves how long Pi startup should wait for initial discovery before
 * continuing in the background. Returns `null` to wait for full discovery.
 *
 * Precedence:
 * 1. `envValue` (`PI_BASALT_STARTUP_MS`): `"full"` / `"infinite"` (case-insensitive)
 *    returns `null`; an integer in `[0, 2147483647]` returns that value; invalid
 *    values are ignored and fall through.
 * 2. `configBudgetMs` (`startupBudgetMs` from `basalt.json`) if valid.
 * 3. `DEFAULT_STARTUP_BUDGET_MS` (300 ms).
 */
export function resolveStartupBudgetMs(
  envValue?: string,
  configBudgetMs?: number,
): number | null {
  const trimmed = envValue?.trim();
  if (trimmed) {
    if (/^(?:full|infinite)$/i.test(trimmed)) {
      return null;
    }
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed <= MAX_TIMEOUT_MS) {
        return parsed;
      }
    }
  }
  if (
    typeof configBudgetMs === "number" &&
    Number.isInteger(configBudgetMs) &&
    configBudgetMs >= 0 &&
    configBudgetMs <= MAX_TIMEOUT_MS
  ) {
    return configBudgetMs;
  }
  return DEFAULT_STARTUP_BUDGET_MS;
}

export interface BasaltPathOptions {
  host?: HostKind;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface BasaltResolvedPaths {
  host: HostKind;
  agentDir: string;
  globalPath: string;
  projectPath: string;
  cacheDir: string;
}

export interface BasaltConfigPathOptions extends BasaltPathOptions {
  globalPath?: string;
  projectPath?: string;
}

function expandAgentDirOverride(override: string): string {
  if (override === "~") return os.homedir();
  if (override.startsWith("~/") || override.startsWith("~\\")) {
    return path.join(os.homedir(), override.slice(2));
  }
  return path.resolve(override);
}

function ompConfigDirName(env: NodeJS.ProcessEnv): string {
  return env.PI_CONFIG_DIR?.trim() || ".omp";
}

function ompProfile(env: NodeJS.ProcessEnv): string | undefined {
  // An explicitly empty OMP_PROFILE selects the default profile and must not
  // fall through to the legacy variable. Invalid values are ignored here, as
  // path resolution must never prevent startup or command completion.
  const raw = env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE;
  const profile = raw?.trim();
  if (!profile || profile === "default") return undefined;
  if (
    !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile) ||
    profile === "." || profile === ".." || profile.endsWith(".")
  ) {
    return undefined;
  }
  return profile;
}

/** Detect omp once from its injected schema builder; Pi has no such marker. */
export function detectHost(pi: Pick<PiExtensionAPI, "zod">): HostKind {
  return typeof pi.zod?.object === "function" ? "omp" : "pi";
}

function projectConfigPath(cwd: string | undefined, host: HostKind): string {
  return path.join(cwd ?? process.cwd(), host === "omp" ? ".omp" : ".pi", "basalt.json");
}

/** Fill missing host/cwd options from runtime state without changing explicit values. */
export function withStatePathOptions<T extends BasaltPathOptions>(
  state: BasaltPathOptions,
  options?: T,
): T & BasaltPathOptions {
  return {
    ...options,
    host: options?.host ?? state.host,
    cwd: options?.cwd ?? state.cwd,
  } as T & BasaltPathOptions;
}

/** Resolve host-native config and cache locations without cross-host fallback. */
export function resolveBasaltPaths(options: BasaltPathOptions = {}): BasaltResolvedPaths {
  const host = options.host ?? "pi";
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  let agentDir: string;
  if (host === "omp") {
    const profile = ompProfile(env);
    const configDir = ompConfigDirName(env);
    if (profile) {
      agentDir = path.join(os.homedir(), configDir, "profiles", profile, "agent");
    } else {
      const override = env.PI_CODING_AGENT_DIR?.trim();
      agentDir = override
        ? expandAgentDirOverride(override)
        : path.join(os.homedir(), configDir, "agent");
    }
  } else {
    const override = env.PI_CODING_AGENT_DIR?.trim();
    agentDir = override
      ? expandAgentDirOverride(override)
      : path.join(os.homedir(), ".pi", "agent");
  }
  return {
    host,
    agentDir,
    globalPath: path.join(agentDir, "basalt.json"),
    projectPath: projectConfigPath(cwd, host),
    cacheDir: path.join(agentDir, "basalt-cache"),
  };
}

/** Resolve explicit paths first, then fill missing paths from the host resolver. */
export function resolveConfigPaths(
  options: BasaltConfigPathOptions = {},
): Pick<BasaltResolvedPaths, "globalPath" | "projectPath"> {
  if (options.globalPath !== undefined && options.projectPath !== undefined) {
    return { globalPath: options.globalPath, projectPath: options.projectPath };
  }
  const paths = resolveBasaltPaths(options);
  return {
    globalPath: options.globalPath ?? paths.globalPath,
    projectPath: options.projectPath ?? paths.projectPath,
  };
}

export function getAgentDir(
  env: NodeJS.ProcessEnv = process.env,
  host: HostKind = "pi",
): string {
  return resolveBasaltPaths({ host, env }).agentDir;
}

export function getGlobalConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  host: HostKind = "pi",
): string {
  return resolveBasaltPaths({ host, env }).globalPath;
}

export function getProjectConfigPath(
  cwd?: string,
  host: HostKind = "pi",
): string {
  return projectConfigPath(cwd, host);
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

  // Embedded credentials (https://user:pass@host) are rejected instead of being
  // silently dropped, so configured secrets are never lost without an error.
  if (parsed.username || parsed.password) {
    throw new Error(
      "Invalid Basalt base URL: credentials are not allowed in the URL",
    );
  }

  // Query parameters and hash fragments are rejected instead of silently
  // stripped: a configured URL must reach the server exactly as written.
  if (parsed.search) {
    throw new Error(
      "Invalid Basalt base URL: query parameters are not supported",
    );
  }
  if (parsed.hash) {
    throw new Error(
      "Invalid Basalt base URL: hash fragments are not supported",
    );
  }

  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname.endsWith("/v1")) {
    pathname = pathname.slice(0, -3).replace(/\/+$/, "");
  }

  return `${parsed.origin}${pathname}`;
}

export const VALID_API_PROTOCOLS: readonly BasaltApiProtocol[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
];

/**
 * Returns the normalized http(s) base URL when valid (no credentials, query,
 * or fragment), or an empty string otherwise. Safe for UI display and defaults.
 */
export function formatSafeBaseUrl(baseUrl: unknown): string {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return "";
  try {
    return normalizeBaseUrl(baseUrl);
  } catch {
    return "";
  }
}

/**
 * Returns true when the base URL would send credentials over plain HTTP: the
 * protocol is http: and the host is not loopback (localhost, *.localhost,
 * 127.0.0.0/8, ::1). Invalid URLs are treated as safe (false).
 */
export function isInsecureRemoteBaseUrl(baseUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") {
    return false;
  }
  // IPv6 hostnames keep their brackets in URL.hostname.
  const host = parsed.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (host === "localhost" || host.endsWith(".localhost")) {
    return false;
  }
  if (/^127\./.test(host) || host === "::1") {
    return false;
  }
  return true;
}

const EXACT_ENV_BRACED_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const EXACT_ENV_SIMPLE_RE = /^\$([A-Za-z_][A-Za-z0-9_]*)$/;
const INTERPOLATED_ENV_BRACED_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export function isSecretReference(value?: string): boolean {
  return parseSecretReference(value).kind !== "literal";
}

/** Syntactic kind of a configured secret value. */
export type SecretReferenceKind = "env" | "command" | "literal";

export interface SecretReference {
  kind: SecretReferenceKind;
  /** Environment variable name when `kind` is "env". */
  name?: string;
}

/**
 * Classifies a configured secret value without resolving or executing it.
 * Mirrors the resolver exactly: only a balanced exact `$VAR` or `${VAR}` is
 * an env reference, and only `!command` with a non-empty command is a command
 * reference. Malformed forms such as `${VAR` or `$VAR}` stay literals.
 */
export function parseSecretReference(value?: string): SecretReference {
  const trimmed = value?.trim() ?? "";
  const braced = EXACT_ENV_BRACED_RE.exec(trimmed);
  if (braced) return { kind: "env", name: braced[1] };
  const simple = EXACT_ENV_SIMPLE_RE.exec(trimmed);
  if (simple) return { kind: "env", name: simple[1] };
  if (trimmed.startsWith("!") && trimmed.length > 1) return { kind: "command" };
  return { kind: "literal" };
}

/** Shared env-reference and literal handling for the sync and async resolvers. */
function resolveSecretLiteral(
  trimmed: string,
  sourceEnv: NodeJS.ProcessEnv,
): string | undefined {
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

  const sourceEnv = env ?? process.env;

  if (trimmed.startsWith("!")) {
    const command = trimmed.slice(1).trim();
    if (!command) {
      throw new Error("Secret command must not be empty");
    }

    try {
      const output = execSync(command, {
        encoding: "utf8",
        timeout: SECRET_COMMAND_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "pipe"],
        env: sourceEnv,
      });
      const resolved = output.trim();
      return resolved.length > 0 ? resolved : undefined;
    } catch {
      throw new Error("Failed to resolve secret from command");
    }
  }

  return resolveSecretLiteral(trimmed, sourceEnv);
}

const SECRET_COMMAND_TIMEOUT_MS = 5000;
const SECRET_COMMAND_CACHE_TTL_MS = 30_000;
const SECRET_COMMAND_CACHE_MAX_ENTRIES = 64;

interface SecretCommandCacheEntry {
  value: string | undefined;
  expiresAt: number;
}

/**
 * Resolved !command values are cached per env object for a short TTL so
 * lifecycle polling does not spawn a shell on every request. The cache is
 * bounded; the oldest entries are evicted when it overflows.
 */
const secretCommandCaches = new WeakMap<NodeJS.ProcessEnv, Map<string, SecretCommandCacheEntry>>();

function getSecretCommandCache(
  env: NodeJS.ProcessEnv,
): Map<string, SecretCommandCacheEntry> {
  let cache = secretCommandCaches.get(env);
  if (!cache) {
    cache = new Map<string, SecretCommandCacheEntry>();
    secretCommandCaches.set(env, cache);
  }
  return cache;
}

function cacheSecretCommandValue(
  cache: Map<string, SecretCommandCacheEntry>,
  command: string,
  value: string | undefined,
): void {
  const now = Date.now();
  // Drop expired entries, then keep the cache bounded by eviction order.
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) {
      cache.delete(key);
    }
  }
  cache.delete(command);
  cache.set(command, { value, expiresAt: now + SECRET_COMMAND_CACHE_TTL_MS });
  while (cache.size > SECRET_COMMAND_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) {
      break;
    }
    cache.delete(oldest.value);
  }
}

function execSecretCommand(
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    exec(
      command,
      {
        encoding: "utf8",
        timeout: SECRET_COMMAND_TIMEOUT_MS,
        env,
      },
      (err: Error | null, stdout: string) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * Async counterpart of resolveSecretValue. !command references run without
 * blocking the event loop (no execSync on request paths) and their resolved
 * values are cached per env object for a short TTL. Error messages match the
 * synchronous resolver and never echo command output.
 */
export async function resolveSecretValueAsync(
  value: string | undefined,
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  if (!trimmed.startsWith("!")) {
    return resolveSecretValue(trimmed, env);
  }

  const command = trimmed.slice(1).trim();
  if (!command) {
    throw new Error("Secret command must not be empty");
  }

  const sourceEnv = env ?? process.env;
  const cache = getSecretCommandCache(sourceEnv);
  const cached = cache.get(command);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  let output: string;
  try {
    output = await execSecretCommand(command, sourceEnv);
  } catch {
    throw new Error("Failed to resolve secret from command");
  }
  const resolved = output.trim();
  const result = resolved.length > 0 ? resolved : undefined;
  cacheSecretCommandValue(cache, command, result);
  return result;
}

export function readConfigFile(
  filePath: string,
  options?: { requireBaseUrl?: boolean },
): BasaltConfigFile | null {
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

  let startupBudgetMs: number | undefined;
  if (Object.hasOwn(record, "startupBudgetMs") && record.startupBudgetMs !== undefined) {
    const value = record.startupBudgetMs;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > MAX_TIMEOUT_MS
    ) {
      throw new Error(
        `Invalid Basalt config file (${filePath}): startupBudgetMs must be an integer between 0 and 2147483647`,
      );
    }
    startupBudgetMs = value;
  }

  const servers: BasaltServerConfig[] = [];
  // Provider IDs are trimmed, so names that differ only by surrounding
  // whitespace would collapse onto the same provider ID within one file.
  const seenNames = new Map<string, number>();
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
    if (/[\u0000-\u001f\u007f-\u009f]/.test(server.name)) {
      throw new Error(
        `Invalid Basalt config file (${filePath}): servers[${i}].name must not contain control characters`,
      );
    }
    const trimmedName = server.name.trim();
    const previousIndex = seenNames.get(trimmedName);
    if (previousIndex !== undefined) {
      throw new Error(
        `Invalid Basalt config file (${filePath}): servers[${i}].name conflicts with servers[${previousIndex}].name`,
      );
    }
    seenNames.set(trimmedName, i);
    if (options?.requireBaseUrl && !Object.hasOwn(server, "baseUrl")) {
      throw new Error(
        `Invalid Basalt config file (${filePath}): servers[${i}].baseUrl is required`,
      );
    }
    // baseUrl is optional on project entries that only override global fields,
    // but when present it must normalize cleanly. Error messages never echo it.
    if (Object.hasOwn(server, "baseUrl")) {
      if (typeof server.baseUrl !== "string" || !server.baseUrl.trim()) {
        throw new Error(
          `Invalid Basalt config file (${filePath}): servers[${i}].baseUrl must be a non-empty string`,
        );
      }
      try {
        normalizeBaseUrl(server.baseUrl);
      } catch {
        throw new Error(
          `Invalid Basalt config file (${filePath}): servers[${i}].baseUrl is not a valid http(s) URL`,
        );
      }
    }
    // webUrl is optional, but when present it follows the same URL rules as
    // baseUrl. Error messages never echo the configured value.
    if (Object.hasOwn(server, "webUrl")) {
      if (typeof server.webUrl !== "string" || !server.webUrl.trim()) {
        throw new Error(
          `Invalid Basalt config file (${filePath}): servers[${i}].webUrl must be a non-empty string`,
        );
      }
      try {
        normalizeBaseUrl(server.webUrl);
      } catch {
        throw new Error(
          `Invalid Basalt config file (${filePath}): servers[${i}].webUrl is not a valid http(s) URL`,
        );
      }
    }
    if (Object.hasOwn(server, "api") && server.api !== undefined) {
      if (
        typeof server.api !== "string" ||
        !(VALID_API_PROTOCOLS as readonly string[]).includes(server.api)
      ) {
        throw new Error(
          `Invalid Basalt config file (${filePath}): servers[${i}].api must be one of openai-completions, openai-responses, anthropic-messages`,
        );
      }
    }
    if (server.maxTokensCap !== undefined &&
      (!Number.isSafeInteger(server.maxTokensCap) || server.maxTokensCap < 1)) {
      throw new Error(
        `Invalid Basalt config file (${filePath}): servers[${i}].maxTokensCap must be a positive integer`,
      );
    }
    if (server.timeoutMs !== undefined &&
      (!Number.isInteger(server.timeoutMs) || server.timeoutMs < 1 || server.timeoutMs > 2_147_483_647)) {
      throw new Error(
        `Invalid Basalt config file (${filePath}): servers[${i}].timeoutMs must be an integer between 1 and 2147483647`,
      );
    }
    if (server.enabled !== undefined && typeof server.enabled !== "boolean") {
      throw new Error(
        `Invalid Basalt config file (${filePath}): servers[${i}].enabled must be a boolean`,
      );
    }
    for (const field of ["includeUnloaded", "includeVideoModality"] as const) {
      if (server[field] !== undefined && typeof server[field] !== "boolean") {
        throw new Error(
          `Invalid Basalt config file (${filePath}): servers[${i}].${field} must be a boolean`,
        );
      }
    }
    if (Object.hasOwn(server, "modelOverrides")) {
      const overrides: unknown = server.modelOverrides;
      if (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)) {
        throw new Error(
          `Invalid Basalt config file (${filePath}): servers[${i}].modelOverrides must be an object of model override entries`,
        );
      }
      for (const [modelId, entry] of Object.entries(overrides as Record<string, unknown>)) {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
          throw new Error(
            `Invalid Basalt config file (${filePath}): servers[${i}].modelOverrides.${modelId} must be an object`,
          );
        }
        const override = entry as Record<string, unknown>;
        for (const field of ["maxTokens", "contextWindow"] as const) {
          const value = override[field];
          if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < 1)) {
            throw new Error(
              `Invalid Basalt config file (${filePath}): servers[${i}].modelOverrides.${modelId}.${field} must be a positive integer`,
            );
          }
        }
        if (override.reasoning !== undefined && typeof override.reasoning !== "boolean") {
          throw new Error(
            `Invalid Basalt config file (${filePath}): servers[${i}].modelOverrides.${modelId}.reasoning must be a boolean`,
          );
        }
        if (override.name !== undefined && typeof override.name !== "string") {
          throw new Error(
            `Invalid Basalt config file (${filePath}): servers[${i}].modelOverrides.${modelId}.name must be a string`,
          );
        }
        if (override.reasoningBudget !== undefined) {
          const budget = override.reasoningBudget;
          if (typeof budget !== "object" || budget === null || Array.isArray(budget)) {
            throw new Error(
              `Invalid Basalt config file (${filePath}): servers[${i}].modelOverrides.${modelId}.reasoningBudget must be an object of thinking-level budgets`,
            );
          }
          for (const [level, tokens] of Object.entries(budget as Record<string, unknown>)) {
            if (!(REASONING_BUDGET_LEVELS as readonly string[]).includes(level)) {
              throw new Error(
                `Invalid Basalt config file (${filePath}): servers[${i}].modelOverrides.${modelId}.reasoningBudget has an unknown level (use minimal, low, medium, high, xhigh, max)`,
              );
            }
            if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 1) {
              throw new Error(
                `Invalid Basalt config file (${filePath}): servers[${i}].modelOverrides.${modelId}.reasoningBudget.${level} must be a positive integer`,
              );
            }
          }
        }
      }
    }
    if (server.loadOnSelect !== undefined && !["ask", "always", "lazy"].includes(server.loadOnSelect)) {
      throw new Error(`Invalid servers[${i}].loadOnSelect in ${filePath}. Expected ask, always or lazy.`);
    }
    const timeout = server.loadTimeoutMs;
    if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647)) {
      throw new Error(`Invalid servers[${i}].loadTimeoutMs in ${filePath}. Expected 1 to 2147483647 ms.`);
    }
    // Credentials may hold literal keys or secret references; error messages must never echo them.
    if (Object.hasOwn(server, "apiKey") && typeof server.apiKey !== "string") {
      throw new Error(
        `Invalid Basalt config file (${filePath}): servers[${i}].apiKey must be a string.`,
      );
    }
    if (Object.hasOwn(server, "headers")) {
      const headers: unknown = server.headers;
      if (typeof headers !== "object" || headers === null || Array.isArray(headers)) {
        throw new Error(
          `Invalid Basalt config file (${filePath}): servers[${i}].headers must be an object of string values.`,
        );
      }
      for (const value of Object.values(headers as Record<string, unknown>)) {
        if (typeof value !== "string") {
          throw new Error(
            `Invalid Basalt config file (${filePath}): servers[${i}].headers values must be strings.`,
          );
        }
      }
    }
    servers.push(server);
  }

  return startupBudgetMs !== undefined ? { servers, startupBudgetMs } : { servers };
}

export function loadConfig(options?: BasaltConfigPathOptions): BasaltConfigFile {
  const env = options?.env ?? process.env;
  const { globalPath, projectPath } = resolveConfigPaths({ ...options, env });

  const globalConfig = readConfigFile(globalPath, { requireBaseUrl: true });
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
        `Project Basalt config cannot set apiKey or headers. Set credentials in ${globalPath}.`,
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
        `Project Basalt config cannot change the URL of an authenticated server. Update ${globalPath}.`,
      );
    }
    if (
      existing &&
      (existing.apiKey || existing.headers) &&
      Object.hasOwn(server, "webUrl") &&
      (typeof server.webUrl !== "string" ||
        normalizeBaseUrl(server.webUrl) !==
          normalizeBaseUrl(existing.webUrl ?? existing.baseUrl))
    ) {
      throw new Error(
        `Project Basalt config cannot change the URL of an authenticated server. Update ${globalPath}.`,
      );
    }
    merged.set(
      server.name,
      existing ? { ...existing, ...server } : { ...server },
    );
  }

  const servers = Array.from(merged.values());
  for (const server of servers) {
    if (typeof server.baseUrl !== "string" || server.baseUrl.trim().length === 0) {
      throw new Error(
        `Invalid Basalt config: server "${sanitizeText(server.name)}" is missing required "baseUrl"`,
      );
    }
  }

  if (servers.length === 0) {
    const envUrl = (env.BASALT_URL ?? "").trim();
    if (envUrl.length > 0) {
      let normalizedUrl: string;
      try {
        normalizedUrl = normalizeBaseUrl(envUrl);
      } catch {
        throw new Error(
          "Invalid BASALT_URL environment variable: expected a valid http(s) URL without credentials, query parameters, or fragments.",
        );
      }
      const hasApiKey = (env.BASALT_API_KEY ?? "").trim().length > 0;
      const fallbackServer: BasaltServerConfig = {
        name: "basalt",
        baseUrl: normalizedUrl,
      };
      if (hasApiKey) {
        fallbackServer.apiKey = "$BASALT_API_KEY";
      }
      servers.push(fallbackServer);
    }
  }

  const startupBudgetMs = projectConfig?.startupBudgetMs ?? globalConfig?.startupBudgetMs;
  return startupBudgetMs !== undefined ? { servers, startupBudgetMs } : { servers };
}

export function saveGlobalConfig(
  config: BasaltConfigFile,
  globalPath?: string,
  env?: NodeJS.ProcessEnv,
  host: HostKind = "pi",
): void {
  const target = globalPath ?? resolveBasaltPaths({ host, env }).globalPath;
  const dir = path.dirname(target);
  mkdirSync(dir, { recursive: true });

  // Write atomically: exclusive 0600 temporary file in the target directory,
  // then rename over the destination so readers never observe a partial file.
  const tmpPath = path.join(
    dir,
    `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`,
  );
  // Keep additional top-level keys the user may have added to the file;
  // "servers" always comes from the argument. Spreading config preserves any
  // toJSON/serialization behaviour the caller relies on.
  const preserved = readUnknownTopLevelKeys(target);
  const payload = { ...preserved, ...config, servers: config.servers };
  let created = false;
  try {
    const fd = openSync(tmpPath, "wx", 0o600);
    created = true;
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, JSON.stringify(payload, null, 2) + "\n", "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, target);
  } catch {
    // Cleanup must never mask the safe write-failure error below.
    if (created) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup failures.
      }
    }
    throw new Error(`Failed to write Basalt config file: ${target}`);
  }
}

/**
 * Reads the target config file and returns all top-level keys except
 * "servers". Missing, unreadable or malformed files simply preserve nothing.
 */
function readUnknownTopLevelKeys(filePath: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (key !== "servers") {
      extras[key] = value;
    }
  }
  return extras;
}

export function upsertServer(
  server: BasaltServerConfig,
  globalPath?: string,
  env?: NodeJS.ProcessEnv,
  host: HostKind = "pi",
): BasaltConfigFile {
  const target = globalPath ?? resolveBasaltPaths({ host, env }).globalPath;
  const current = readConfigFile(target) ?? { servers: [] };

  const nextServers = [...current.servers];
  const index = nextServers.findIndex((entry) => entry.name === server.name);
  if (index >= 0) {
    nextServers[index] = server;
  } else {
    nextServers.push(server);
  }

  const updated: BasaltConfigFile = {
    servers: nextServers,
    ...(current.startupBudgetMs !== undefined
      ? { startupBudgetMs: current.startupBudgetMs }
      : {}),
  };
  saveGlobalConfig(updated, target, env, host);
  return updated;
}

export function removeServer(
  name: string,
  globalPath?: string,
  env?: NodeJS.ProcessEnv,
  host: HostKind = "pi",
): { removed: boolean; config: BasaltConfigFile } {
  const target = globalPath ?? resolveBasaltPaths({ host, env }).globalPath;
  const current = readConfigFile(target) ?? { servers: [] };

  const nextServers = current.servers.filter((entry) => entry.name !== name);
  const removed = nextServers.length !== current.servers.length;
  const config: BasaltConfigFile = {
    servers: nextServers,
    ...(current.startupBudgetMs !== undefined
      ? { startupBudgetMs: current.startupBudgetMs }
      : {}),
  };

  if (removed) {
    saveGlobalConfig(config, target, env, host);
  }

  return { removed, config };
}
