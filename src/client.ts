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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

/** Upper bound for a JSON response body (10 MiB). */
const MAX_RESPONSE_BODY_BYTES = 10 * 1024 * 1024;

function oversizeBodyError(status: number): BasaltClientError {
  return new BasaltClientError(
    "Basalt server returned a response exceeding the 10 MiB limit",
    "invalid_response",
    status,
  );
}

/**
 * Reads the response body with a hard byte cap. A declared Content-Length
 * above the limit is rejected before reading; otherwise the stream is read
 * chunk by chunk and cancelled as soon as the cap is exceeded. Timeouts
 * raised while reading stay classified as timeouts by the caller.
 */
async function readResponseBody(response: Response): Promise<string> {
  const declaredLength = Number(response.headers?.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BODY_BYTES) {
    // Release the unread body before failing so the connection is not kept
    // busy by a response that will never be consumed.
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cancellation failures: the oversize error is what matters.
    }
    throw oversizeBodyError(response.status);
  }

  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    // Responses without a stream body (e.g. test doubles): read as text.
    return typeof response.text === "function" ? response.text() : "";
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      size += value.byteLength;
      if (size > MAX_RESPONSE_BODY_BYTES) {
        // Stop the server early instead of buffering the full payload.
        await reader.cancel().catch(() => {});
        throw oversizeBodyError(response.status);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch (err) {
    if (err instanceof BasaltClientError) {
      throw err;
    }
    // Timeouts and aborts while reading the capped stream are rethrown so the
    // caller can classify them as timeouts.
    throw err;
  }
  return text;
}

/** Prefix budget for error-detail extraction: enough for a JSON reason field. */
const ERROR_DETAIL_MAX_BYTES = 8192;

/**
 * Hard deadline for error-detail extraction. A slow-dripping or endless
 * error body can never stall the thrown error for the request timeout; the
 * reader/body is cancelled promptly and the extraction gives up.
 */
const ERROR_DETAIL_TIMEOUT_MS = 1000;

/**
 * Reads at most `maxBytes` of a response body within a short deadline.
 * Returns undefined when the body cannot be read in time; the reader/body is
 * always released without waiting on cancellation. Never throws.
 */
async function readResponsePrefixWithinDeadline(
  response: Response,
  maxBytes: number,
  timeoutMs: number,
): Promise<string | undefined> {
  // The dedicated deadline races every read step: when it fires, the
  // rejection cancels the reader in the finally block below.
  const deadline = AbortSignal.timeout(timeoutMs);
  const stalled = new Promise<never>((_resolve, reject) => {
    if (deadline.aborted) {
      reject(deadline.reason);
      return;
    }
    deadline.addEventListener("abort", () => reject(deadline.reason), { once: true });
  });
  // The race may settle before the deadline fires; swallow its late rejection.
  stalled.catch(() => {});

  const body = response.body;
  const reader = body && typeof body.getReader === "function"
    ? body.getReader()
    : undefined;
  let text: string | undefined;
  try {
    if (reader) {
      const decoder = new TextDecoder();
      let size = 0;
      let chunks = "";
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), stalled]);
        if (done) break;
        if (value) {
          const remaining = maxBytes - size;
          if (remaining <= 0) break;
          const slice = value.byteLength > remaining
            ? value.subarray(0, remaining)
            : value;
          chunks += decoder.decode(slice, { stream: true });
          size += slice.byteLength;
        }
        // Stop at the prefix budget: the remainder of the body is irrelevant
        // and must never be buffered.
        if (size >= maxBytes) break;
      }
      text = chunks + decoder.decode();
    } else if (typeof response.text === "function") {
      // Responses without a stream body (e.g. test doubles): best-effort
      // text within the same deadline.
      text = await Promise.race([response.text(), stalled]);
    }
  } catch {
    // Timeout or read failure: no candidate text.
    return undefined;
  } finally {
    // Release the reader/body without ever waiting on a cancel that may
    // never resolve: cancellation is fire-and-forget here.
    try {
      if (reader) {
        void reader.cancel().catch(() => {});
      } else if (body) {
        void body.cancel().catch(() => {});
      }
    } catch {
      // Already consumed or cancellation unsupported: nothing to do.
    }
  }
  return text;
}

/**
 * Extracts a sanitized server reason from an already-parsed JSON value.
 * Only known reason fields count; raw/plain-text bodies never reach here.
 */
function extractErrorDetailFromParsed(
  parsed: unknown,
  secrets?: string[],
): string | undefined {
  if (!isRecord(parsed)) return undefined;
  const error = parsed.error;
  // Only non-empty values (after trimming) count, in candidate order.
  const nonEmpty = (value: unknown): value is string =>
    typeof value === "string" && value.trim() !== "";
  let raw: unknown;
  if (isRecord(error) && nonEmpty(error.message)) {
    raw = error.message;
  } else if (nonEmpty(error)) {
    raw = error;
  } else if (nonEmpty(parsed.reason)) {
    raw = parsed.reason;
  } else if (nonEmpty(parsed.message)) {
    raw = parsed.message;
  }
  if (typeof raw !== "string") return undefined;
  // Collapse control characters (C0, DEL and C1) first so no secret can hide
  // across a newline, then redact and cap via the standard sanitizer.
  const detail = sanitizeMessage(
    raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " "),
    secrets,
  );
  return detail.length > 0 ? detail : undefined;
}

/**
 * Best-effort extraction of a sanitized server reason from a non-ok error
 * body. Only a parsed JSON object contributes, via its known reason fields
 * (`error.message` for object `error`, string `error`, `reason`, `message`);
 * only non-empty values count after trimming, so an empty `error.message`
 * falls through to the next candidate. Raw/plain-text bodies are never
 * exposed. Only a small prefix is read within a short dedicated deadline,
 * so the error path never waits on a slow body; incomplete reads, timeouts
 * and read failures simply yield `undefined`. Never throws and never changes
 * the thrown error classification.
 */
async function extractErrorDetail(
  response: Response,
  secrets?: string[],
): Promise<string | undefined> {
  const text = await readResponsePrefixWithinDeadline(
    response,
    ERROR_DETAIL_MAX_BYTES,
    ERROR_DETAIL_TIMEOUT_MS,
  );
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Incomplete prefix or invalid JSON: nothing safe to expose.
    return undefined;
  }
  return extractErrorDetailFromParsed(parsed, secrets);
}

/** Prefix budget for a non-ok status body accepted as a valid payload. */
const ACCEPTED_ERROR_BODY_MAX_BYTES = 64 * 1024;
const ACCEPTED_ERROR_BODY_TIMEOUT_MS = 1000;

/**
 * Reads a non-ok response body as a JSON object within a short deadline, so
 * statuses that also carry a valid payload (for example `/health` with HTTP
 * 503 while a model loads) can be consumed safely. Never throws.
 */
async function readAcceptedErrorJson(
  response: Response,
): Promise<Record<string, unknown> | undefined> {
  const text = await readResponsePrefixWithinDeadline(
    response,
    ACCEPTED_ERROR_BODY_MAX_BYTES,
    ACCEPTED_ERROR_BODY_TIMEOUT_MS,
  );
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isRecord(parsed) ? parsed : undefined;
}

/** Non-ok HTTP statuses that still carry a usable JSON payload. */
interface ErrorStatusAcceptance {
  statuses: readonly number[];
  accept: (status: number, body: Record<string, unknown>) => boolean;
}

async function performJsonRequest(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  secrets?: string[],
  signal?: AbortSignal,
  acceptedErrorStatus?: ErrorStatusAcceptance,
): Promise<{ body: Record<string, unknown>; status: number }> {
  // The per-request timeout is combined with any caller-supplied abort signal.
  // Aborted requests keep being classified as timeouts; callers distinguish
  // them via their own signal.aborted.
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal
    ? AbortSignal.any([timeoutSignal, signal])
    : timeoutSignal;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      // Never follow redirects: configured headers may carry credentials
      // that must not leak to a redirect target on another origin.
      redirect: "error",
      signal: requestSignal,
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
    const err = new BasaltClientError(
      `Authentication failed (HTTP ${response.status})`,
      "auth",
      response.status,
    );
    err.detail = await extractErrorDetail(response, secrets);
    throw err;
  }

  if (!response.ok) {
    if (acceptedErrorStatus?.statuses.includes(response.status)) {
      const candidate = await readAcceptedErrorJson(response);
      if (candidate && acceptedErrorStatus.accept(response.status, candidate)) {
        return { body: candidate, status: response.status };
      }
      const err = new BasaltClientError(
        `Basalt server returned HTTP ${response.status}`,
        "http",
        response.status,
      );
      err.detail = candidate
        ? extractErrorDetailFromParsed(candidate, secrets)
        : undefined;
      throw err;
    }
    const err = new BasaltClientError(
      `Basalt server returned HTTP ${response.status}`,
      "http",
      response.status,
    );
    err.detail = await extractErrorDetail(response, secrets);
    throw err;
  }

  let parsed: unknown;
  try {
    const text = await readResponseBody(response);
    parsed = JSON.parse(text);
  } catch (err) {
    // Oversize bodies and timeout/abort errors keep their own classification.
    if (err instanceof BasaltClientError) {
      throw err;
    }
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

/**
 * Resolves the base URL for model controls. When Basalt runs with a separate
 * web listener (`--web-port`), `/v1/load` and `/v1/unload` live on that
 * listener while discovery and `/metrics` stay on `baseUrl`.
 */
function controlBaseUrl(server: BasaltServerConfig): string {
  return normalizeBaseUrl(server.webUrl ?? server.baseUrl);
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
