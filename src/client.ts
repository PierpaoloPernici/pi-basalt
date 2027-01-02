import {
  createBasaltClient,
  isBasaltError,
  type BasaltAnswerNowResult,
  type BasaltAnswerNowTarget,
  type BasaltAuth,
  type BasaltClient,
  type BasaltDiscoveryIssue,
  type BasaltDiscoverySnapshot,
  type BasaltErrorDetailEvent,
  type BasaltErrorDetailHandler,
  type BasaltErrorKind,
  type BasaltErrorOutcome,
  type BasaltErrorState,
  type BasaltHeaders,
  type BasaltHealth,
  type BasaltLoadResult,
  type BasaltMetrics,
  type BasaltModel,
  type BasaltModelProgressEvent,
  type BasaltSleepResult,
  type BasaltSleepTarget,
  type BasaltStatus,
  type BasaltUnloadResult,
  type BasaltWaitForModelResult,
  type BasaltWakeResult,
  type BasaltWakeTarget,
} from "basalt-typescript-sdk";
import { normalizeBaseUrl, resolveSecretValueAsync } from "./config.ts";
import { collectSecrets, redactSecrets, sanitizeText } from "./sanitize.ts";
import type { BasaltServerConfig } from "./types.ts";

export type BasaltClientErrorCode =
  | "auth"
  | "timeout"
  | "network"
  | "http"
  | "invalid_response";

export class BasaltClientError extends Error {
  code: BasaltClientErrorCode;
  status?: number;
  /**
   * Best-effort sanitized server reason extracted from a JSON error body.
   * Never contains raw body text or credentials; undefined when nothing
   * safe could be extracted.
   */
  detail?: string;
  /** Set to "unknown" when a mutating request may have been applied by the server. */
  outcome?: BasaltErrorOutcome;
  /** Optional server Retry-After hint in milliseconds. */
  retryAfterMs?: number;
  /** Underlying SDK error kind when adapted from BasaltError. */
  sdkKind?: BasaltErrorKind;
  /** Validated remote error code when reported by Basalt. */
  remoteCode?: string;
  /** Validated request state reported by Basalt (for example on answer-now refusals). */
  state?: BasaltErrorState;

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

function mapSdkErrorKind(kind: BasaltErrorKind): BasaltClientErrorCode {
  switch (kind) {
    case "unauthorized":
    case "forbidden":
      return "auth";
    case "timeout":
    case "aborted":
      return "timeout";
    case "network":
      return "network";
    case "invalidJson":
    case "tooLarge":
    case "protocol":
    case "input":
      return "invalid_response";
    case "notFound":
    case "conflict":
    case "unsupported":
    case "rateLimited":
    case "unavailable":
    case "http":
    case "modelFailed":
    case "modelMissing":
      return "http";
    default:
      return "http";
  }
}

function formatSdkErrorMessage(
  err: {
    kind: BasaltErrorKind;
    status?: number;
    message: string;
  },
  secrets?: string[],
  timeoutMs?: number,
): string {
  switch (err.kind) {
    case "unauthorized":
    case "forbidden":
      return err.status !== undefined
        ? `Authentication failed (HTTP ${err.status})`
        : "Authentication failed";
    case "timeout":
    case "aborted":
      return timeoutMs !== undefined
        ? `Request timed out after ${timeoutMs}ms`
        : sanitizeMessage(err.message, secrets) || "Request timed out";
    case "network": {
      const detail = sanitizeMessage(err.message, secrets) || "Network error";
      return `Network error reaching Basalt server: ${detail}`;
    }
    case "invalidJson":
      return "Basalt server returned invalid JSON";
    case "tooLarge":
      return "Basalt server returned a response exceeding the 10 MiB limit";
    case "protocol":
      return "Basalt server returned an unexpected JSON payload";
    case "input": {
      const detail = sanitizeMessage(err.message, secrets) || "invalid input";
      return `Invalid Basalt configuration: ${detail}`;
    }
    default:
      return err.status !== undefined
        ? `Basalt server returned HTTP ${err.status}`
        : sanitizeMessage(err.message, secrets) || "Basalt server error";
  }
}

export function adaptBasaltError(
  err: unknown,
  secrets?: string[],
  capturedDetail?: string,
  timeoutMs?: number,
): BasaltClientError {
  if (err instanceof BasaltClientError) {
    if (capturedDetail && !err.detail) {
      const sanitized = sanitizeMessage(capturedDetail, secrets);
      if (sanitized.length > 0) err.detail = sanitized;
    }
    return err;
  }

  if (isBasaltError(err)) {
    const code = mapSdkErrorKind(err.kind);
    const message = formatSdkErrorMessage(err, secrets, timeoutMs);
    const adapted = new BasaltClientError(message, code, err.status);
    adapted.sdkKind = err.kind;
    if (err.outcome !== undefined) adapted.outcome = err.outcome;
    if (err.retryAfterMs !== undefined) adapted.retryAfterMs = err.retryAfterMs;
    if (err.code !== undefined) adapted.remoteCode = err.code;
    if (err.state !== undefined) adapted.state = err.state;
    if (capturedDetail) {
      const sanitized = sanitizeMessage(capturedDetail, secrets);
      if (sanitized.length > 0) adapted.detail = sanitized;
    }
    return adapted;
  }

  if (isTimeoutError(err)) {
    return new BasaltClientError(
      timeoutMs !== undefined
        ? `Request timed out after ${timeoutMs}ms`
        : "Request timed out",
      "timeout",
    );
  }

  const rawMessage = err instanceof Error ? err.message : String(err);
  const message = sanitizeMessage(rawMessage, secrets) || "Network error";
  return new BasaltClientError(
    `Network error reaching Basalt server: ${message}`,
    "network",
  );
}

function hasExplicitAuthorizationHeader(headers: Record<string, string>): boolean {
  return Object.entries(headers).some(
    ([key, value]) =>
      key.toLowerCase() === "authorization" && value.trim().length > 0,
  );
}

function splitAuthAndHeaders(
  apiKey: string | undefined,
  resolvedHeaders: Record<string, string>,
): { auth: BasaltAuth; headers: BasaltHeaders } {
  const hasExplicitAuth = hasExplicitAuthorizationHeader(resolvedHeaders);
  const trimmedKey = apiKey?.trim();
  // Explicit Authorization header takes precedence over apiKey and avoids
  // the SDK conflict error between bearer auth and Authorization header.
  const auth: BasaltAuth = !hasExplicitAuth && trimmedKey
    ? { type: "bearer", token: trimmedKey }
    : { type: "none" };
  return { auth, headers: resolvedHeaders };
}

export async function createServerBasaltClient(
  server: BasaltServerConfig,
  options?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    onErrorDetail?: BasaltErrorDetailHandler;
    includeWeb?: boolean;
  },
): Promise<{ client: BasaltClient; secrets: string[] }> {
  const apiKey = await resolveSecretValueAsync(server.apiKey, options?.env);
  const resolvedHeaders = await resolveHeaderValues(server.headers, options?.env);
  const secrets = collectSecrets(apiKey, resolvedHeaders);
  const { auth, headers } = splitAuthAndHeaders(apiKey, resolvedHeaders);

  const apiUrl = normalizeBaseUrl(server.baseUrl);
  const webUrl = options?.includeWeb !== false && server.webUrl
    ? normalizeBaseUrl(server.webUrl)
    : undefined;
  const crossOriginWeb = webUrl !== undefined &&
    new URL(webUrl).origin !== new URL(apiUrl).origin;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;

  try {
    const client = createBasaltClient({
      apiUrl,
      ...(webUrl !== undefined ? { webUrl } : {}),
      apiAuth: auth,
      ...(Object.keys(headers).length > 0 ? { apiHeaders: headers } : {}),
      // Cross-origin webUrl requires explicit webAuth/webHeaders (SDK does not inherit).
      ...(crossOriginWeb
        ? {
            webAuth: auth,
            ...(Object.keys(headers).length > 0 ? { webHeaders: headers } : {}),
          }
        : {}),
      fetch: fetchImpl,
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.onErrorDetail !== undefined ? { onErrorDetail: options.onErrorDetail } : {}),
    });
    return { client, secrets };
  } catch (err) {
    throw adaptBasaltError(err, secrets, undefined, options?.timeoutMs);
  }
}

function createErrorDetailCapture(
  external?: BasaltErrorDetailHandler,
): {
  getDetail: () => string | undefined;
  handler: BasaltErrorDetailHandler;
} {
  let captured: string | undefined;
  const handler: BasaltErrorDetailHandler = (event: BasaltErrorDetailEvent) => {
    if (event.detail) {
      captured = event.detail;
    }
    if (external) {
      try {
        external(event);
      } catch {
        // External diagnostic callbacks must never disrupt client errors.
      }
    }
  };
  return {
    getDetail: () => captured,
    handler,
  };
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

/** Maximum length of a sanitized server-derived message. */
const MESSAGE_MAX_LENGTH = 200;

/**
 * Redacts known secrets, collapses control characters to single spaces and
 * caps the result (surrogate-safe) via the central sanitizer.
 */
function sanitizeMessage(text: string, secrets?: string[]): string {
  return sanitizeText(redactSecrets(text, secrets), MESSAGE_MAX_LENGTH);
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const name = (err as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

/**
 * Resolves header secret references against env. Undefined/empty resolved
 * values are skipped so unresolved references are never sent verbatim.
 * Resolution errors (e.g. failing !command) propagate with their existing
 * secret-free message. !command resolution is async and cached (see
 * resolveSecretValueAsync).
 */
async function resolveHeaderValues(
  headers: Record<string, string> | undefined,
  env?: NodeJS.ProcessEnv,
): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {};
  if (!headers) {
    return resolved;
  }
  for (const [key, value] of Object.entries(headers)) {
    const trimmedKey = key.trim();
    if (!trimmedKey) {
      continue;
    }
    const resolvedValue = await resolveSecretValueAsync(value, env);
    if (resolvedValue === undefined || !resolvedValue.trim()) {
      continue;
    }
    resolved[trimmedKey] = resolvedValue;
  }
  return resolved;
}

export async function fetchHealth(
  baseUrl: string,
  options?: {
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    onErrorDetail?: BasaltErrorDetailHandler;
  },
): Promise<BasaltHealth> {
  const apiUrl = normalizeBaseUrl(baseUrl);
  const timeoutMs = options?.timeoutMs ?? 5000;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const capture = createErrorDetailCapture(options?.onErrorDetail);

  let client: BasaltClient;
  try {
    client = createBasaltClient({
      apiUrl,
      apiAuth: { type: "none" },
      fetch: fetchImpl,
      timeoutMs,
    });
  } catch (err) {
    throw adaptBasaltError(err, undefined, capture.getDetail(), timeoutMs);
  }

  try {
    return await client.health({
      timeoutMs,
      onErrorDetail: capture.handler,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    throw adaptBasaltError(err, undefined, capture.getDetail(), timeoutMs);
  }
}

/**
 * Fetches runtime metrics from GET {baseUrl}/metrics. The server returns
 * JSON by default, so no Prometheus Accept header is sent.
 */
export async function fetchMetrics(
  server: BasaltServerConfig,
  options?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    /** Per-request timeout override; defaults to the server timeout or 5000ms. */
    timeoutMs?: number;
    /** Optional model id: requests that model's own metrics via `?model=NAME`. */
    model?: string;
    onErrorDetail?: BasaltErrorDetailHandler;
  },
): Promise<BasaltMetrics> {
  const timeoutMs = options?.timeoutMs ?? server.timeoutMs ?? 5000;
  const capture = createErrorDetailCapture(options?.onErrorDetail);
  const { client, secrets } = await createServerBasaltClient(server, {
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    timeoutMs,
    includeWeb: false,
  });

  try {
    const model = options?.model?.trim();
    return await client.metrics({
      ...(model ? { model } : {}),
      timeoutMs,
      onErrorDetail: capture.handler,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    throw adaptBasaltError(err, secrets, capture.getDetail(), timeoutMs);
  }
}

/**
 * Fetches normalized server status from GET {baseUrl}/v1/status.
 */
export async function fetchStatus(
  server: BasaltServerConfig,
  options?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    timeoutMs?: number;
    onErrorDetail?: BasaltErrorDetailHandler;
  },
): Promise<BasaltStatus> {
  const timeoutMs = options?.timeoutMs ?? server.timeoutMs ?? 5000;
  const capture = createErrorDetailCapture(options?.onErrorDetail);
  const { client, secrets } = await createServerBasaltClient(server, {
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    timeoutMs,
    includeWeb: false,
  });

  try {
    return await client.status({
      timeoutMs,
      onErrorDetail: capture.handler,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    throw adaptBasaltError(err, secrets, capture.getDetail(), timeoutMs);
  }
}

export async function fetchModels(
  server: BasaltServerConfig,
  options?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    timeoutMs?: number;
    onErrorDetail?: BasaltErrorDetailHandler;
  },
): Promise<{
  models: BasaltModel[];
  complete: boolean;
  issues: readonly BasaltDiscoveryIssue[];
  latencyMs: number;
  secrets: string[];
}> {
  const timeoutMs = options?.timeoutMs ?? server.timeoutMs ?? 5000;
  const capture = createErrorDetailCapture(options?.onErrorDetail);
  const { client, secrets } = await createServerBasaltClient(server, {
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    timeoutMs,
    includeWeb: false,
  });

  const start = performance.now();
  try {
    const list = await client.listModels({
      timeoutMs,
      onErrorDetail: capture.handler,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const latencyMs = Math.max(0, Math.round(performance.now() - start));
    return {
      models: [...list.models],
      complete: list.complete,
      issues: list.issues,
      latencyMs,
      secrets,
    };
  } catch (err) {
    throw adaptBasaltError(err, secrets, capture.getDetail(), timeoutMs);
  }
}

export async function discoverServer(
  server: BasaltServerConfig,
  options?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    timeoutMs?: number;
    onErrorDetail?: BasaltErrorDetailHandler;
  },
): Promise<{
  snapshot: BasaltDiscoverySnapshot;
  latencyMs: number;
  secrets: string[];
}> {
  const timeoutMs = options?.timeoutMs ?? server.timeoutMs ?? 5000;
  const capture = createErrorDetailCapture(options?.onErrorDetail);
  const { client, secrets } = await createServerBasaltClient(server, {
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    timeoutMs,
    includeWeb: false,
  });

  const start = performance.now();
  try {
    const snapshot = await client.discover({
      props: "none",
      timeoutMs,
      onErrorDetail: capture.handler,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const latencyMs = Math.max(0, Math.round(performance.now() - start));
    return { snapshot, latencyMs, secrets };
  } catch (err) {
    throw adaptBasaltError(err, secrets, capture.getDetail(), timeoutMs);
  }
}

export interface ControlRequestOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  onErrorDetail?: BasaltErrorDetailHandler;
}

export interface LoadModelOptions extends ControlRequestOptions {
  onProgress?: (event: BasaltModelProgressEvent) => void;
  includeProgressMessage?: boolean;
}

export interface WaitForModelRequestOptions extends LoadModelOptions {
  missingAsleep?: "wait" | "acceptLoaded";
}

export async function loadModel(
  server: BasaltServerConfig,
  modelId: string,
  options?: LoadModelOptions,
): Promise<BasaltLoadResult> {
  const timeoutMs = options?.timeoutMs ?? server.timeoutMs ?? 30_000;
  const capture = createErrorDetailCapture(options?.onErrorDetail);
  const { client, secrets } = await createServerBasaltClient(server, {
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    timeoutMs,
  });

  try {
    return await client.load(
      { model: modelId },
      {
        timeoutMs,
        onErrorDetail: capture.handler,
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.onProgress ? { onProgress: options.onProgress } : {}),
        ...(options?.includeProgressMessage !== undefined
          ? { includeProgressMessage: options.includeProgressMessage }
          : {}),
      },
    );
  } catch (err) {
    throw adaptBasaltError(err, secrets, capture.getDetail(), timeoutMs);
  }
}

export async function unloadModel(
  server: BasaltServerConfig,
  modelId: string,
  options?: ControlRequestOptions,
): Promise<BasaltUnloadResult> {
  const timeoutMs = options?.timeoutMs ?? server.timeoutMs ?? 15_000;
  const capture = createErrorDetailCapture(options?.onErrorDetail);
  const { client, secrets } = await createServerBasaltClient(server, {
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    timeoutMs,
  });

  try {
    return await client.unload(
      { model: modelId },
      {
        timeoutMs,
        onErrorDetail: capture.handler,
        ...(options?.signal ? { signal: options.signal } : {}),
      },
    );
  } catch (err) {
    throw adaptBasaltError(err, secrets, capture.getDetail(), timeoutMs);
  }
}

export async function sleepModel(
  server: BasaltServerConfig,
  target: BasaltSleepTarget,
  options?: ControlRequestOptions,
): Promise<BasaltSleepResult<"sleep">> {
  const timeoutMs = options?.timeoutMs ?? server.timeoutMs ?? 30_000;
  const capture = createErrorDetailCapture(options?.onErrorDetail);
  const { client, secrets } = await createServerBasaltClient(server, {
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    timeoutMs,
  });

  try {
    return await client.sleep(target, {
      timeoutMs,
      onErrorDetail: capture.handler,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    throw adaptBasaltError(err, secrets, capture.getDetail(), timeoutMs);
  }
}

export async function wakeModel(
  server: BasaltServerConfig,
  target: BasaltWakeTarget,
  options?: ControlRequestOptions,
): Promise<BasaltWakeResult> {
  const timeoutMs = options?.timeoutMs ?? server.timeoutMs ?? 30_000;
  const capture = createErrorDetailCapture(options?.onErrorDetail);
  const { client, secrets } = await createServerBasaltClient(server, {
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    timeoutMs,
  });

  try {
    return await client.wake(target, {
      timeoutMs,
      onErrorDetail: capture.handler,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    throw adaptBasaltError(err, secrets, capture.getDetail(), timeoutMs);
  }
}

/**
 * Ends a running reply's thinking so it answers now. Unlike the interactive
 * model controls (`/v1/load`, `/v1/unload`), `/v1/answer_now` is served on the
 * API listener (`baseUrl`) alongside inference. The request targets either a
 * request id or a session id exclusively.
 */
export async function answerNow(
  server: BasaltServerConfig,
  target: BasaltAnswerNowTarget,
  options?: ControlRequestOptions,
): Promise<BasaltAnswerNowResult> {
  const timeoutMs = options?.timeoutMs ?? server.timeoutMs ?? 15_000;
  const capture = createErrorDetailCapture(options?.onErrorDetail);
  const { client, secrets } = await createServerBasaltClient(server, {
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    timeoutMs,
    includeWeb: false,
  });

  try {
    return await client.answerNow(target, {
      timeoutMs,
      onErrorDetail: capture.handler,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    throw adaptBasaltError(err, secrets, capture.getDetail(), timeoutMs);
  }
}

export async function waitForModel(
  server: BasaltServerConfig,
  modelId: string,
  options?: WaitForModelRequestOptions,
): Promise<BasaltWaitForModelResult> {
  const timeoutMs = options?.timeoutMs ?? server.loadTimeoutMs ?? 300_000;
  const capture = createErrorDetailCapture(options?.onErrorDetail);
  const { client, secrets } = await createServerBasaltClient(server, {
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    timeoutMs,
    includeWeb: false,
  });

  try {
    return await client.waitForModel(modelId, {
      timeoutMs,
      onErrorDetail: capture.handler,
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.onProgress ? { onProgress: options.onProgress } : {}),
      ...(options?.includeProgressMessage !== undefined
        ? { includeProgressMessage: options.includeProgressMessage }
        : {}),
      ...(options?.missingAsleep ? { missingAsleep: options.missingAsleep } : {}),
    });
  } catch (err) {
    throw adaptBasaltError(err, secrets, capture.getDetail(), timeoutMs);
  }
}
