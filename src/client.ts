import { normalizeBaseUrl, resolveSecretValue } from "./config.ts";
import type {
  BasaltHealthResponse,
  BasaltModelRow,
  BasaltServerConfig,
} from "./types.ts";

export type BasaltClientErrorCode =
  | "auth"
  | "timeout"
  | "network"
  | "http"
  | "invalid_response";

export class BasaltClientError extends Error {
  code: BasaltClientErrorCode;
  status?: number;

  constructor(
    message: string,
    code: BasaltClientErrorCode,
    status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "BasaltClientError";
    this.code = code;
    if (status !== undefined) {
      this.status = status;
    }
  }
}

export function buildAuthHeaders(
  apiKey?: string,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  let hasAuthHeader = false;

  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      const trimmedKey = key.trim();
      if (!trimmedKey || value === undefined) {
        continue;
      }
      headers[trimmedKey] = value;
      if (trimmedKey.toLowerCase() === "authorization") {
        hasAuthHeader = value.trim().length > 0;
      }
    }
  }

  const trimmedKey = apiKey?.trim();
  if (trimmedKey && !hasAuthHeader) {
    headers.Authorization = `Bearer ${trimmedKey}`;
  }

  return headers;
}

function sanitizeMessage(text: string, secrets?: string[]): string {
  let sanitized = text;
  for (const secret of secrets ?? []) {
    const trimmedSecret = secret?.trim();
    if (trimmedSecret) {
      sanitized = sanitized.replaceAll(trimmedSecret, "[REDACTED]");
    }
  }
  return sanitized.trim().slice(0, 200);
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const name = (err as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Header values may be literal strings or secret references ($ENV, ${ENV},
 * !command). Collect every secret that could appear verbatim in an error
 * message so sanitizeMessage can redact it. Short values are skipped:
 * redacting them would mangle unrelated messages.
 */
function collectMessageSecrets(
  apiKey?: string,
  headers?: Record<string, string>,
): string[] {
  const secrets: string[] = [];
  const trimmedKey = apiKey?.trim();
  if (trimmedKey) {
    secrets.push(trimmedKey);
  }
  for (const value of Object.values(headers ?? {})) {
    const trimmed = value?.trim();
    if (trimmed && trimmed.length >= 4) {
      secrets.push(trimmed);
    }
  }
  return secrets;
}

/**
 * Resolves header secret references against env. Undefined/empty resolved
 * values are skipped so unresolved references are never sent verbatim.
 * Resolution errors (e.g. failing !command) propagate with their existing
 * secret-free message.
 */
function resolveHeaderValues(
  headers: Record<string, string> | undefined,
  env?: NodeJS.ProcessEnv,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  if (!headers) {
    return resolved;
  }
  for (const [key, value] of Object.entries(headers)) {
    const trimmedKey = key.trim();
    if (!trimmedKey) {
      continue;
    }
    const resolvedValue = resolveSecretValue(value, env);
    if (resolvedValue === undefined || !resolvedValue.trim()) {
      continue;
    }
    resolved[trimmedKey] = resolvedValue;
  }
  return resolved;
}

async function performJsonRequest(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  secrets?: string[],
): Promise<{ body: Record<string, unknown>; status: number }> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      // Never follow redirects: configured headers may carry credentials
      // that must not leak to a redirect target on another origin.
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (isTimeoutError(err)) {
      throw new BasaltClientError(
        `Request timed out after ${timeoutMs}ms`,
        "timeout",
      );
    }
    const rawMessage = err instanceof Error ? err.message : String(err);
    const message = sanitizeMessage(rawMessage, secrets) || "Network error";
    throw new BasaltClientError(
      `Network error reaching Basalt server: ${message}`,
      "network",
    );
  }

  if (response.status === 401 || response.status === 403) {
    throw new BasaltClientError(
      `Authentication failed (HTTP ${response.status})`,
      "auth",
      response.status,
    );
  }

  if (!response.ok) {
    throw new BasaltClientError(
      `Basalt server returned HTTP ${response.status}`,
      "http",
      response.status,
    );
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch (err) {
    // The request timeout may fire while the body is still being read; in
    // that case the failure is a timeout, not an invalid response.
    if (isTimeoutError(err)) {
      throw new BasaltClientError(
        `Request timed out after ${timeoutMs}ms`,
        "timeout",
      );
    }
    throw new BasaltClientError(
      "Basalt server returned invalid JSON",
      "invalid_response",
      response.status,
    );
  }

  if (!isRecord(parsed)) {
    throw new BasaltClientError(
      "Basalt server returned an unexpected JSON payload",
      "invalid_response",
      response.status,
    );
  }

  return { body: parsed, status: response.status };
}

export async function fetchHealth(
  baseUrl: string,
  options?: { timeoutMs?: number; fetchImpl?: typeof fetch },
): Promise<BasaltHealthResponse> {
  const url = `${normalizeBaseUrl(baseUrl)}/health`;
  const timeoutMs = options?.timeoutMs ?? 5000;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;

  const { body } = await performJsonRequest(
    url,
    { method: "GET" },
    timeoutMs,
    fetchImpl,
  );

  return body as BasaltHealthResponse;
}

export async function fetchModels(
  server: BasaltServerConfig,
  options?: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch },
): Promise<{ models: BasaltModelRow[]; latencyMs: number }> {
  const apiKey = resolveSecretValue(server.apiKey, options?.env);
  const url = `${normalizeBaseUrl(server.baseUrl)}/v1/models`;
  const resolvedHeaders = resolveHeaderValues(server.headers, options?.env);
  const headers = buildAuthHeaders(apiKey, resolvedHeaders);
  const timeoutMs = server.timeoutMs ?? 5000;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;

  const start = performance.now();
  const { body, status } = await performJsonRequest(
    url,
    { method: "GET", headers },
    timeoutMs,
    fetchImpl,
    collectMessageSecrets(apiKey, resolvedHeaders),
  );
  const latencyMs = Math.max(0, Math.round(performance.now() - start));

  const models = Array.isArray(body.data)
    ? (body.data as BasaltModelRow[])
    : Array.isArray(body.models)
      ? (body.models as BasaltModelRow[])
      : null;

  if (models === null) {
    throw new BasaltClientError(
      "Invalid /v1/models response: expected data or models array",
      "invalid_response",
      status,
    );
  }

  return { models, latencyMs };
}

function buildJsonPostHeaders(
  apiKey?: string,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  const headers = buildAuthHeaders(apiKey, extraHeaders);
  const hasContentType = Object.keys(headers).some(
    (key) => key.toLowerCase() === "content-type",
  );
  if (!hasContentType) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

export async function loadModel(
  server: BasaltServerConfig,
  modelId?: string,
  options?: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch },
): Promise<Record<string, unknown>> {
  const apiKey = resolveSecretValue(server.apiKey, options?.env);
  const url = `${normalizeBaseUrl(server.baseUrl)}/v1/load`;
  const resolvedHeaders = resolveHeaderValues(server.headers, options?.env);
  const headers = buildJsonPostHeaders(apiKey, resolvedHeaders);
  const timeoutMs = server.timeoutMs ?? 30000;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const payload = modelId ? { model: modelId } : {};

  const { body } = await performJsonRequest(
    url,
    {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    },
    timeoutMs,
    fetchImpl,
    collectMessageSecrets(apiKey, resolvedHeaders),
  );

  return body;
}

export async function unloadModel(
  server: BasaltServerConfig,
  modelId?: string,
  options?: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch },
): Promise<Record<string, unknown>> {
  const apiKey = resolveSecretValue(server.apiKey, options?.env);
  const url = `${normalizeBaseUrl(server.baseUrl)}/v1/unload`;
  const resolvedHeaders = resolveHeaderValues(server.headers, options?.env);
  const headers = buildJsonPostHeaders(apiKey, resolvedHeaders);
  const timeoutMs = server.timeoutMs ?? 15000;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const payload = modelId ? { model: modelId } : {};

  const { body } = await performJsonRequest(
    url,
    {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    },
    timeoutMs,
    fetchImpl,
    collectMessageSecrets(apiKey, resolvedHeaders),
  );

  return body;
}
