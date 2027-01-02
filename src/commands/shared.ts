import { BasaltClientError } from "../client.ts";
import {
  getGlobalConfigPath,
  getProjectConfigPath,
  isInsecureRemoteBaseUrl,
  isSecretReference,
  normalizeBaseUrl,
  readConfigFile,
  withStatePathOptions,
} from "../config.ts";
import { formatProviderId } from "../mapper.ts";
import type { BasaltCommandOptions } from "../register.ts";
import { collectSecrets, redactSecrets } from "../sanitize.ts";
import type {
  BasaltApiProtocol,
  BasaltRuntimeState,
  BasaltServerConfig,
  PiCommandContext,
  PiExtensionAPI,
  ServerSyncResult,
} from "../types.ts";
import type { ModelEntry } from "../ui.ts";
import { notify } from "../ui.ts";

/**
 * Echo cap for server-supplied or config-derived text in diagnostics: long
 * values are capped so one field can never flood a notification line.
 */
export const ECHO_MAX_LENGTH = 80;

/** Maximum number of servers probed in parallel by ping and doctor. */
export const DIAGNOSTIC_CONCURRENCY = 4;

export const API_PROTOCOLS: BasaltApiProtocol[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
];

export type LoadOnSelectMode = NonNullable<BasaltServerConfig["loadOnSelect"]>;

export const LOAD_ON_SELECT_MODES: readonly LoadOnSelectMode[] = [
  "ask",
  "always",
  "lazy",
];

export const LOAD_ON_SELECT_LABELS: Record<LoadOnSelectMode, string> = {
  ask: "ask — prompt before loading",
  always: "always — load in background",
  lazy: "lazy — load on first message",
};

export function isApiProtocol(value: string): value is BasaltApiProtocol {
  return (API_PROTOCOLS as string[]).includes(value);
}

// Provider IDs are trimmed server names, so names stay URL/shell-safe.
const SERVER_NAME_RE = /^[A-Za-z0-9._-]+$/;

export function isValidServerName(name: string): boolean {
  return SERVER_NAME_RE.test(name);
}

export function notifyProjectOnlyServer(
  ctx: PiCommandContext,
  name: string,
  options?: BasaltCommandOptions,
  state?: BasaltRuntimeState,
): void {
  const configOptions = state ? withStatePathOptions(state, options) : options;
  const projectPath = configOptions?.projectPath ?? getProjectConfigPath(configOptions?.cwd, configOptions?.host);
  const globalPath = configOptions?.globalPath ?? getGlobalConfigPath(configOptions?.env, configOptions?.host);
  notify(
    ctx,
    `Server "${name}" is defined in the project config (${projectPath}). Edit that file or move it to ${globalPath}.`,
    "error",
  );
}

export function isProjectServer(
  name: string,
  options?: BasaltCommandOptions,
  state?: BasaltRuntimeState,
): boolean {
  const configOptions = state ? withStatePathOptions(state, options) : options;
  const projectFile = readConfigFile(
    configOptions?.projectPath ?? getProjectConfigPath(configOptions?.cwd, configOptions?.host),
  );
  return projectFile?.servers.some((s) => s.name === name) ?? false;
}

export function scrubSecret(
  message: string,
  secret: string | undefined,
): string {
  if (!secret) return message;
  const trimmed = secret.trim();
  if (!trimmed || isSecretReference(trimmed)) {
    return message;
  }
  return redactSecrets(message, [trimmed]);
}

export function scrubServerSecrets(
  message: string,
  server: Pick<BasaltServerConfig, "apiKey" | "headers">,
): string {
  const secrets = collectSecrets(server.apiKey, server.headers)
    .filter((secret) => !isSecretReference(secret));
  return secrets.length > 0 ? redactSecrets(message, secrets) : message;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function formatClientError(
  err: unknown,
  server: Pick<BasaltServerConfig, "apiKey" | "headers">,
): string {
  const baseError = scrubServerSecrets(errorMessage(err), server);
  const detail = err instanceof BasaltClientError && err.detail
    ? scrubServerSecrets(err.detail, server)
    : undefined;
  const withDetail = detail ? `${baseError}: ${detail}` : baseError;
  if (err instanceof BasaltClientError && err.outcome === "unknown") {
    return `${withDetail} (outcome unknown — the server may have applied the request; check status before retrying)`;
  }
  return withDetail;
}

/**
 * True when any server endpoint that receives configured credentials uses
 * plain HTTP to a non-loopback host.
 */
export function hasInsecureRemoteServerUrl(
  server: Pick<BasaltServerConfig, "baseUrl" | "webUrl">,
): boolean {
  return isInsecureRemoteBaseUrl(server.baseUrl) ||
    (typeof server.webUrl === "string" &&
      isInsecureRemoteBaseUrl(server.webUrl));
}

/**
 * Compares two base URLs by their normalized form. Unparseable URLs never
 * compare equal, so a reconfigured or malformed entry is treated as changed.
 */
export function sameNormalizedBaseUrl(a: string, b: string): boolean {
  try {
    return normalizeBaseUrl(a) === normalizeBaseUrl(b);
  } catch {
    return false;
  }
}

/**
 * Maps items through an async worker with bounded parallelism: a fixed pool
 * of workers pulls indices from a shared counter. Results keep input order;
 * worker rejections propagate to the caller.
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const index = nextIndex++;
        if (index >= items.length) return;
        results[index] = await worker(items[index], index);
      }
    }),
  );
  return results;
}

export function collectModelEntries(state: BasaltRuntimeState): ModelEntry[] {
  const entries: ModelEntry[] = [];
  for (const result of state.results.values()) {
    for (const model of result.models) {
      entries.push({ server: result.server, model });
    }
  }
  return entries;
}

export function reconcileRefreshedSession(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  results: ServerSyncResult[],
): void {
  // Read the live selection after discovery: the user may have switched models.
  const active = ctx.model;
  if (!active || !pi.setThinkingLevel) return;
  const result = results.find(
    (r) => formatProviderId(r.server.name) === active.provider,
  );
  if (!result?.ok || state.results.get(result.server.name) !== result) return;
  if (!result.models.some((m) => m.config.id === active.id)) return;
  // The host clamps against the effective registered model. Its session setter
  // is a no-op for a supported level and does not change the global preference.
  const level = pi.getThinkingLevel?.() ?? ctx.thinkingLevel;
  if (typeof level === "string" && String(level) !== "auto") {
    pi.setThinkingLevel(level);
  }
}
