import { normalizeBaseUrl, resolveSecretValueAsync } from "./config.ts";
import { collectSecrets, redactSecrets, sanitizeText } from "./sanitize.ts";
import type {
  BasaltHealthResponse,
  BasaltMetricsResponse,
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
  /**
   * Best-effort sanitized server reason extracted from a JSON error body.
   * Never contains raw body text or credentials; undefined when nothing
   * safe could be extracted.
   */
  detail?: string;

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

/**
 * True when a 503 body is a Basalt health payload rather than a transport
 * error: `--health-loading 503` reports status loading (with progress and
 * message), and a booting server reports status starting the same way.
 */
function isHealthStatusPayload(body: Record<string, unknown>): boolean {
  const status = body.status;
  return status === "loading" ||
    status === "starting" ||
    body.loading === true ||
    typeof body.progress === "number" ||
    typeof body.percent === "number";
}

export async function fetchHealth(
  baseUrl: string,
  options?: {
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<BasaltHealthResponse> {
  const url = `${normalizeBaseUrl(baseUrl)}/health`;
  const timeoutMs = options?.timeoutMs ?? 5000;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;

  const { body } = await performJsonRequest(
    url,
    { method: "GET" },
    timeoutMs,
    fetchImpl,
    undefined,
    options?.signal,
    {
      statuses: [503],
      accept: (_status, payload) => isHealthStatusPayload(payload),
    },
  );

  return body as BasaltHealthResponse;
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
  },
): Promise<BasaltMetricsResponse> {
  const apiKey = await resolveSecretValueAsync(server.apiKey, options?.env);
  const model = options?.model?.trim();
  const query = model ? `?model=${encodeURIComponent(model)}` : "";
  const url = `${normalizeBaseUrl(server.baseUrl)}/metrics${query}`;
  const resolvedHeaders = await resolveHeaderValues(server.headers, options?.env);
  const headers = buildAuthHeaders(apiKey, resolvedHeaders);
  const timeoutMs = options?.timeoutMs ?? server.timeoutMs ?? 5000;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;

  const { body } = await performJsonRequest(
    url,
    { method: "GET", headers },
    timeoutMs,
    fetchImpl,
    collectSecrets(apiKey, resolvedHeaders),
    options?.signal,
  );

  return body as BasaltMetricsResponse;
}

export async function fetchModels(
  server: BasaltServerConfig,
  options?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<{ models: BasaltModelRow[]; latencyMs: number; secrets: string[] }> {
  const apiKey = await resolveSecretValueAsync(server.apiKey, options?.env);
  const url = `${normalizeBaseUrl(server.baseUrl)}/v1/models`;
  const resolvedHeaders = await resolveHeaderValues(server.headers, options?.env);
  const headers = buildAuthHeaders(apiKey, resolvedHeaders);
  const timeoutMs = server.timeoutMs ?? 5000;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;

  // The exact secrets resolved and sent for THIS request: callers use them
  // to redact anything the server echoes back (e.g. failed-row status
  // errors), so redaction can never drift from what was transmitted.
  const secrets = collectSecrets(apiKey, resolvedHeaders);

  const start = performance.now();
  const { body, status } = await performJsonRequest(
    url,
    { method: "GET", headers },
    timeoutMs,
    fetchImpl,
    secrets,
    options?.signal,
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

  return { models, latencyMs, secrets };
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

export async function loadModel(
  server: BasaltServerConfig,
  modelId?: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<Record<string, unknown>> {
  const apiKey = await resolveSecretValueAsync(server.apiKey, options?.env);
  const url = `${controlBaseUrl(server)}/v1/load`;
  const resolvedHeaders = await resolveHeaderValues(server.headers, options?.env);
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
    collectSecrets(apiKey, resolvedHeaders),
    options?.signal,
  );

  return body;
}

export async function unloadModel(
  server: BasaltServerConfig,
  modelId?: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<Record<string, unknown>> {
  const apiKey = await resolveSecretValueAsync(server.apiKey, options?.env);
  const url = `${controlBaseUrl(server)}/v1/unload`;
  const resolvedHeaders = await resolveHeaderValues(server.headers, options?.env);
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
    collectSecrets(apiKey, resolvedHeaders),
    options?.signal,
  );

  return body;
}

export async function sleepModel(
  server: BasaltServerConfig,
  modelId?: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<Record<string, unknown>> {
  const apiKey = await resolveSecretValueAsync(server.apiKey, options?.env);
  const url = `${controlBaseUrl(server)}/sleep`;
  const resolvedHeaders = await resolveHeaderValues(server.headers, options?.env);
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
    collectSecrets(apiKey, resolvedHeaders),
    options?.signal,
  );

  return body;
}

export async function wakeModel(
  server: BasaltServerConfig,
  modelId?: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<Record<string, unknown>> {
  const apiKey = await resolveSecretValueAsync(server.apiKey, options?.env);
  const url = `${controlBaseUrl(server)}/wake`;
  const resolvedHeaders = await resolveHeaderValues(server.headers, options?.env);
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
    collectSecrets(apiKey, resolvedHeaders),
    options?.signal,
  );

  return body;
}

/**
 * Ends a running reply's thinking so it answers now. Unlike the interactive
 * model controls (`/v1/load`, `/v1/unload`), `/v1/answer_now` is served on the
 * API listener (`baseUrl`) alongside inference. The request targets either a
 * request id or the current session id.
 */
export async function answerNow(
  server: BasaltServerConfig,
  target: { sessionId?: string; requestId?: string },
  options?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<Record<string, unknown>> {
  const requestId = target.requestId?.trim();
  const sessionId = target.sessionId?.trim();
  if (!requestId && !sessionId) {
    throw new Error("answerNow requires a request_id or session_id");
  }
  const apiKey = await resolveSecretValueAsync(server.apiKey, options?.env);
  const url = `${normalizeBaseUrl(server.baseUrl)}/v1/answer_now`;
  const resolvedHeaders = await resolveHeaderValues(server.headers, options?.env);
  const headers = buildJsonPostHeaders(apiKey, resolvedHeaders);
  const timeoutMs = server.timeoutMs ?? 15000;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const payload = requestId ? { request_id: requestId } : { session_id: sessionId };

  const { body } = await performJsonRequest(
    url,
    {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    },
    timeoutMs,
    fetchImpl,
    collectSecrets(apiKey, resolvedHeaders),
    options?.signal,
  );

  return body;
}
