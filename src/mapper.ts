import { REASONING_BUDGET_LEVELS, normalizeBaseUrl } from "./config.ts";
import { normalizeSecrets, redactSecrets, sanitizeText } from "./sanitize.ts";
import type {
  BasaltApiProtocol,
  BasaltModelOverride,
  BasaltModelRow,
  BasaltServerConfig,
  HostKind,
  MappedBasaltModel,
  OmpThinkingConfig,
  OmpThinkingEffort,
  PiModelInputModality,
  PiProviderChatModelConfig,
  PiProviderConfigInput,
  PiThinkingLevel,
} from "./types.ts";

export const DEFAULT_CONTEXT_WINDOW = 32768;
export const DEFAULT_MAX_TOKENS_CAP = 32768;
export const DEFAULT_API_PROTOCOL: BasaltApiProtocol = "openai-completions";

export function formatProviderId(serverName: string): string {
  return serverName.trim();
}

export function formatContextLabel(contextWindow: number): string {
  if (contextWindow >= 1_000_000) {
    if (contextWindow === 1048576 || contextWindow % 1_048_576 === 0) {
      return `${contextWindow / 1_048_576}M`;
    }
    if (contextWindow % 1_000_000 === 0) {
      return `${contextWindow / 1_000_000}M`;
    }
    return `${(contextWindow / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (contextWindow >= 1024) {
    if (contextWindow % 1024 === 0) {
      return `${contextWindow / 1024}K`;
    }
    return `${Math.round(contextWindow / 1000)}K`;
  }
  return `${contextWindow}`;
}

/** State icon/label shared by both display-name formats. */
function stateLabel(statusValue: string, asleep: boolean): string {
  const status = sanitizeText(statusValue);
  if (asleep || status === "asleep") return "☾ asleep";
  if (status.length === 0 || status === "loaded") return "●";
  const icon = status === "unloaded"
    ? "○"
    : status === "loading" || status === "starting"
      ? "◐"
      : status === "failed"
        ? "✕"
        : "?";
  return `${icon} ${status}`;
}

/**
 * oh-my-pi shows only the model name in its footer and model rows, so the name
 * leads with the state icon/label and the model ID. Context and capabilities
 * stay out: oh-my-pi renders them itself.
 */
export function formatOmpModelName(
  id: string,
  statusValue: string,
  asleep: boolean,
): string {
  const prefix = stateLabel(statusValue, asleep);
  const separator = prefix === "●" ? " " : " · ";
  return `${prefix}${separator}${sanitizeText(id)}`;
}

export function formatModelDisplayName(params: {
  contextWindow: number;
  hasImage: boolean;
  hasVideo: boolean;
  reasoning: boolean;
  status: string;
  asleep: boolean;
}): string {
  const state = stateLabel(params.status, params.asleep);
  const parts = ["Basalt", formatContextLabel(params.contextWindow)];
  if (params.hasImage) {
    parts.push("img");
  }
  if (params.hasVideo) {
    parts.push("vid");
  }
  if (params.reasoning) {
    parts.push("think");
  }
  // The loaded icon sits directly before the name; labelled states keep the
  // middle-dot separator so the icon and label read as one prefix.
  const separator = state === "●" ? " " : " · ";
  return `${state}${separator}${parts.join(" · ")}`;
}

const THINKING_LEVEL_SCALE: readonly PiThinkingLevel[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const OMP_THINKING_LEVEL_SCALE: readonly OmpThinkingEffort[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "persistent",
];

export function computeMaxTokens(
  contextWindow: number,
  maxTokensCap?: number,
  override?: number,
): number {
  const safeContext =
    Number.isFinite(contextWindow) && contextWindow > 0
      ? Math.floor(contextWindow)
      : DEFAULT_CONTEXT_WINDOW;

  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return Math.max(1, Math.min(Math.floor(override), safeContext));
  }

  const cap =
    typeof maxTokensCap === "number" && Number.isFinite(maxTokensCap) && maxTokensCap > 0
      ? Math.floor(maxTokensCap)
      : DEFAULT_MAX_TOKENS_CAP;

  if (safeContext <= 1024) {
    return Math.max(1, safeContext);
  }

  return Math.min(cap, Math.max(1024, Math.floor(safeContext / 2)));
}

export function buildThinkingLevelMap(
  supportedEfforts: string[],
): Partial<Record<PiThinkingLevel, string | null>> | undefined {
  const efforts = new Set(supportedEfforts.map((effort) => effort.trim().toLowerCase()));
  const activeEfforts = [...efforts].filter((effort) => effort && effort !== "none" && effort !== "off");
  if (activeEfforts.length === 0) {
    return undefined;
  }

  // Pi treats omitted standard levels as available. Explicitly hide unsupported ones.
  const map: Partial<Record<PiThinkingLevel, string | null>> = {
    off: efforts.has("none") ? "none" : efforts.has("off") ? "off" : null,
  };
  for (const level of THINKING_LEVEL_SCALE) {
    map[level] = efforts.has(level) ? level : null;
  }

  // Keep models with only custom effort names usable without duplicating an effort.
  if (!THINKING_LEVEL_SCALE.some((level) => efforts.has(level))) {
    map.high = activeEfforts[0];
  }

  return map;
}

/** Build omp's top-level thinking metadata without inventing token budgets. */
export function buildOmpThinking(
  supportedEfforts: string[],
): OmpThinkingConfig | undefined {
  const efforts = new Set(supportedEfforts.map((effort) => effort.trim().toLowerCase()));
  const activeEfforts = [...efforts].filter((effort) => effort && effort !== "none" && effort !== "off");
  if (activeEfforts.length === 0) {
    return undefined;
  }

  const selected = OMP_THINKING_LEVEL_SCALE.filter((level) => efforts.has(level));
  const effortMap: Partial<Record<OmpThinkingEffort, string>> = {};
  for (const level of selected) {
    effortMap[level] = level;
  }
  if (selected.length === 0) {
    // Match the Pi fallback: a model with only custom efforts remains usable
    // by exposing its first custom value as high.
    selected.push("high");
    effortMap.high = activeEfforts[0]!;
  }
  return { mode: "effort", efforts: selected, effortMap };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return isPlainObject(value) ? value : undefined;
}

// Non-empty string only; whitespace-only values do not count as present.
function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

const CANONICAL_MODEL_STATUSES = new Set([
  "loaded",
  "loading",
  "unloaded",
  "starting",
  "failed",
  "asleep",
]);

/** Maximum nested plain-object depth copied from display metadata records. */
const MAX_DISPLAY_RECORD_DEPTH = 8;

/**
 * Copies a JSON-like record from a model row, keeping only display-safe
 * primitives, arrays of primitives and nested plain objects up to a bounded
 * depth so pathologically nested payloads can never exhaust the stack.
 */
function cloneDisplayRecord(
  value: unknown,
  depth = 0,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!key.trim()) continue;
    if (
      typeof entry === "string" ||
      typeof entry === "boolean" ||
      entry === null ||
      (typeof entry === "number" && Number.isFinite(entry))
    ) {
      out[key] = entry;
    } else if (Array.isArray(entry)) {
      out[key] = entry.filter((item): item is string | number | boolean =>
        typeof item === "string" ||
        typeof item === "boolean" ||
        (typeof item === "number" && Number.isFinite(item)));
    } else if (isPlainObject(entry) && depth < MAX_DISPLAY_RECORD_DEPTH) {
      const nested = cloneDisplayRecord(entry, depth + 1);
      if (nested !== undefined) out[key] = nested;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Recursively redacts string values and keys in a display record. */
function redactDisplayValue(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) {
    return value.map((item) =>
      typeof item === "string" ? redactSecrets(item, secrets) : item);
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[redactSecrets(key, secrets)] = redactDisplayValue(entry, secrets);
    }
    return out;
  }
  return value;
}

/**
 * Redacts known secrets from a normalized row's display fields in-place.
 * Canonical protocol statuses are preserved so a secret matching a status
 * token cannot alter model classification; arbitrary status strings are
 * redacted. Returns `false` when an identifier (`id` or `parent`) reflects a
 * secret so callers drop the row rather than displaying a broken identifier.
 */
function redactModelRow(row: BasaltModelRow, secrets: string[]): boolean {
  const normalizedSecrets = normalizeSecrets(secrets);
  if (normalizedSecrets.length === 0) return true;

  if (redactSecrets(row.id, normalizedSecrets) !== row.id) {
    return false;
  }
  if (row.parent !== undefined && redactSecrets(row.parent, normalizedSecrets) !== row.parent) {
    return false;
  }

  if (row.status !== undefined) {
    if (!CANONICAL_MODEL_STATUSES.has(row.status.value)) {
      row.status.value = redactSecrets(row.status.value, normalizedSecrets);
    }
    if (typeof row.status.error === "string") {
      row.status.error = redactSecrets(row.status.error, normalizedSecrets);
    }
  }
  if (row.reasoning?.supported_efforts) {
    row.reasoning.supported_efforts = row.reasoning.supported_efforts.map((effort) =>
      redactSecrets(effort, normalizedSecrets),
    );
  }
  if (typeof row.reasoning?.default_effort === "string") {
    row.reasoning.default_effort = redactSecrets(row.reasoning.default_effort, normalizedSecrets);
  }
  if (row.kv !== undefined) {
    const redacted = redactDisplayValue(row.kv, normalizedSecrets);
    row.kv = isPlainObject(redacted) ? redacted : undefined;
  }
  if (row.basalt !== undefined) {
    const redacted = redactDisplayValue(row.basalt, normalizedSecrets);
    row.basalt = isPlainObject(redacted) ? redacted : undefined;
  }

  return true;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

// Keeps only string entries; non-string junk in arrays is dropped.
function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === "string");
}

/**
 * Normalises one untrusted `/v1/models` row into a `BasaltModelRow`.
 * Returns `null` when the row is not a plain object or has no valid id, so
 * callers can drop it. All other fields are normalised: wrong types become
 * missing/defaults instead of throwing later in the mapping pipeline.
 */
function normalizeModelRow(value: unknown): BasaltModelRow | null {
  if (!isPlainObject(value)) return null;
  const id = asNonEmptyString(value.id);
  if (id === undefined) return null;

  const row: BasaltModelRow = { id };

  const parent = asNonEmptyString(value.parent);
  if (parent !== undefined) row.parent = parent;

  const status = asObject(value.status);
  const statusValue = asNonEmptyString(status?.value) ?? "loaded";
  const statusError = typeof status?.error === "string" ? status.error : undefined;
  row.status = statusError === undefined ? { value: statusValue } : { value: statusValue, error: statusError };

  if (value.asleep === true) row.asleep = true;

  const contextLength = asFiniteNumber(value.context_length);
  if (contextLength !== undefined) row.context_length = contextLength;

  const meta = asObject(value.meta);
  const nCtx = asFiniteNumber(meta?.n_ctx);
  if (nCtx !== undefined) row.meta = { n_ctx: nCtx };

  const architecture = asObject(value.architecture);
  const inputModalities = asStringArray(architecture?.input_modalities)?.map((m) => m.toLowerCase());
  if (inputModalities !== undefined) {
    row.architecture = { input_modalities: inputModalities };
  }

  const reasoning = asObject(value.reasoning);
  const supportedEfforts = asStringArray(reasoning?.supported_efforts);
  if (supportedEfforts !== undefined || typeof reasoning?.default_effort === "string") {
    row.reasoning = {
      ...(supportedEfforts !== undefined ? { supported_efforts: supportedEfforts } : {}),
      ...(typeof reasoning?.default_effort === "string"
        ? { default_effort: reasoning.default_effort }
        : {}),
    };
  }

  const kv = cloneDisplayRecord(value.kv);
  if (kv !== undefined) row.kv = kv;
  const basalt = cloneDisplayRecord(value.basalt);
  if (basalt !== undefined) row.basalt = basalt;

  const running = asFiniteNumber(value.running);
  if (running !== undefined) row.running = running;
  const queued = asFiniteNumber(value.queued);
  if (queued !== undefined) row.queued = queued;

  const parkedMib = asFiniteNumber(value.parked_mib);
  if (parkedMib !== undefined) row.parked_mib = parkedMib;

  return row;
}

/** Header pinning each conversation to one Basalt slot (user override wins). */
const SESSION_CONVERSATIONS_HEADER = "x-session-conversations";

function buildSessionHeaders(server: BasaltServerConfig): Record<string, string> {
  const headers: Record<string, string> = { ...(server.headers ?? {}) };
  const hasOverride = Object.keys(headers).some(
    (key) => key.toLowerCase() === SESSION_CONVERSATIONS_HEADER,
  );
  if (!hasOverride) {
    headers[SESSION_CONVERSATIONS_HEADER] = "1";
  }
  return headers;
}

/** Compatibility fields recognized by omp's OpenAI-compatible request builder. */
function buildOmpModelCompat(
  api: BasaltApiProtocol,
): Record<string, unknown> | undefined {
  if (api === "openai-completions") {
    return { supportsStore: false, supportsDeveloperRole: true };
  }
  return undefined;
}

/**
 * Basalt session affinity: Pi sends the stable session id so Basalt keeps
 * the conversation on its own slot and, on dialects that pin a session date,
 * preserves the date. openai-responses already sends `session-id`
 * by default; openai-completions and anthropic-messages need the compat flag.
 */
function buildModelCompat(
  api: BasaltApiProtocol,
): Record<string, unknown> | undefined {
  if (api === "openai-completions") {
    return {
      supportsStore: false,
      supportsDeveloperRole: true,
      sendSessionAffinityHeaders: true,
    };
  }
  if (api === "anthropic-messages") {
    return { sendSessionAffinityHeaders: true };
  }
  return undefined;
}

/**
 * Per-level native Basalt thinking budgets. Pi 1.12 merges these into the
 * request body as-is (`Object.assign(params, samplingParams)`) for
 * `openai-completions` and `openai-responses`, so `reasoning_budget_tokens`
 * reaches Basalt unfiltered. `anthropic-messages` already carries Pi's
 * thinking budget in `thinking.budget_tokens`.
 */
function buildReasoningBudgets(
  override: BasaltModelOverride | undefined,
  api: BasaltApiProtocol,
): PiProviderChatModelConfig["samplingParamsByThinkingLevel"] | undefined {
  if (api !== "openai-completions" && api !== "openai-responses") {
    return undefined;
  }
  const configured = override?.reasoningBudget;
  if (!configured) return undefined;
  const byLevel: Partial<
    Record<(typeof REASONING_BUDGET_LEVELS)[number], Record<string, unknown>>
  > = {};
  for (const level of REASONING_BUDGET_LEVELS) {
    const tokens = configured[level];
    if (typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0) {
      byLevel[level] = { reasoning_budget_tokens: tokens };
    }
  }
  return Object.keys(byLevel).length > 0 ? byLevel : undefined;
}

/**
 * Builds the mapped display model from an already-normalized (and, when the
 * caller redacted secrets, already-redacted) row. Pure mapping only: no
 * status filtering, no normalization and no redaction happen here, so
 * callers decide once per row whether it is failed/unloaded and whether its
 * error text still needs redaction.
 */
function buildMappedModel(
  normalized: BasaltModelRow,
  server: BasaltServerConfig,
  host: HostKind = "pi",
): MappedBasaltModel {
  const status = normalized.status?.value ?? "loaded";

  const override = server.modelOverrides?.[normalized.id];
  const contextWindow =
    (override?.contextWindow && override.contextWindow > 0 ? override.contextWindow : undefined) ??
    (normalized.context_length && normalized.context_length > 0 ? normalized.context_length : undefined) ??
    (normalized.meta?.n_ctx && normalized.meta.n_ctx > 0 ? normalized.meta.n_ctx : undefined) ??
    DEFAULT_CONTEXT_WINDOW;

  const maxTokens = computeMaxTokens(contextWindow, server.maxTokensCap, override?.maxTokens);

  // Modalities are already lower-cased strings; unknown entries are ignored.
  const rawModalities = normalized.architecture?.input_modalities ?? ["text"];
  const hasImage = rawModalities.includes("image");
  const hasVideo = rawModalities.includes("video");
  const input: PiModelInputModality[] = ["text"];
  if (hasImage) {
    input.push("image");
  }
  if (hasVideo && server.includeVideoModality === true) {
    input.push("video");
  }

  const supportedEfforts = normalized.reasoning?.supported_efforts ?? [];
  const defaultEffort = normalized.reasoning?.default_effort ?? null;
  const thinkingLevelMap = host === "pi" ? buildThinkingLevelMap(supportedEfforts) : undefined;
  const ompThinking = host === "omp" ? buildOmpThinking(supportedEfforts) : undefined;
  const reasoning =
    override?.reasoning !== undefined
      ? override.reasoning
      : host === "pi"
        ? thinkingLevelMap !== undefined
        : ompThinking !== undefined;

  const api = server.api ?? DEFAULT_API_PROTOCOL;
  const compat = host === "pi" ? buildModelCompat(api) : buildOmpModelCompat(api);
  const samplingParamsByThinkingLevel = host === "pi" && reasoning
    ? buildReasoningBudgets(override, api)
    : undefined;

  const asleep = normalized.asleep === true;
  const config: PiProviderChatModelConfig = {
    id: normalized.id,
    // oh-my-pi shows the model name in its footer and model rows without the
    // ID, so its name is the state prefix plus the model ID. Pi renders the ID
    // next to the name and keeps the state-prefixed capability summary.
    name:
      override?.name ??
      (host === "omp"
        ? formatOmpModelName(normalized.id, status, asleep)
        : formatModelDisplayName({
          contextWindow,
          hasImage,
          hasVideo,
          reasoning,
          status,
          asleep,
        })),
    ...(host === "pi" ? { type: "chat" as const } : {}),
    api,
    reasoning,
    input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
  };

  if (compat) {
    config.compat = compat;
  }
  if (host === "pi") {
    if (reasoning && thinkingLevelMap) {
      config.thinkingLevelMap = thinkingLevelMap;
    }
    if (samplingParamsByThinkingLevel) {
      config.samplingParamsByThinkingLevel = samplingParamsByThinkingLevel;
    }
  } else if (reasoning && ompThinking) {
    config.thinking = ompThinking;
  }

  return {
    raw: normalized,
    config,
    hasVideo,
    hasImage,
    supportedEfforts,
    defaultEffort,
    status,
    statusError: normalized.status?.error,
    asleep,
    parent: normalized.parent,
  };
}

export function mapBasaltModel(
  row: unknown,
  server: BasaltServerConfig,
  secrets: string[] = [],
  host: HostKind = "pi",
): MappedBasaltModel | null {
  const normalized = normalizeModelRow(row);
  if (normalized === null) return null;
  // Classify status before redaction so credentials matching protocol status
  // tokens cannot alter filtering.
  const status = normalized.status?.value ?? "loaded";
  // Server-supplied fields may echo credentials: drop rows whose identifiers
  // reflect a secret and redact all remaining display fields before mapping.
  if (!redactModelRow(normalized, secrets)) return null;

  if (status === "failed") {
    return null;
  }
  if ((status === "unloaded" || normalized.asleep === true) && server.includeUnloaded === false) {
    return null;
  }
  return buildMappedModel(normalized, server, host);
}

/**
 * Builds a display model for `/basalt info` from an already-normalized and
 * already-redacted failed row (e.g. an entry of a sync result's
 * `skippedFailed`). The stored row is neither mutated nor redacted again;
 * only the display mapping runs. Returns null when the row cannot produce a
 * display model.
 */
export function mapBasaltModelForDetails(
  row: unknown,
  server: BasaltServerConfig,
  host: HostKind = "pi",
): MappedBasaltModel | null {
  const normalized = normalizeModelRow(row);
  if (normalized === null) return null;
  return buildMappedModel(normalized, server, host);
}

export function mapBasaltModels(
  rows: unknown[],
  server: BasaltServerConfig,
  secrets: string[] = [],
  host: HostKind = "pi",
): {
  mapped: MappedBasaltModel[];
  skippedFailed: BasaltModelRow[];
  hidden?: BasaltModelRow[];
  hasStarting: boolean;
} {
  const mapped: MappedBasaltModel[] = [];
  const skippedFailed: BasaltModelRow[] = [];
  const hidden: BasaltModelRow[] = [];

  let hasStarting = false;
  for (const entry of rows) {
    const normalized = normalizeModelRow(entry);
    // Rows without a plain-object shape or a valid id are dropped silently.
    if (normalized === null) continue;
    // Classify status before redaction so credentials matching protocol status
    // tokens cannot alter filtering, skippedFailed or hasStarting.
    const status = normalized.status?.value ?? "loaded";
    if (!redactModelRow(normalized, secrets)) continue;
    if (status === "failed") {
      skippedFailed.push(normalized);
      continue;
    }
    if ((status === "unloaded" || normalized.asleep === true) && server.includeUnloaded === false) {
      hidden.push(normalized);
      continue;
    }
    if (status === "starting") {
      hasStarting = true;
    }
    mapped.push(buildMappedModel(normalized, server, host));
  }

  return {
    mapped,
    skippedFailed,
    ...(hidden.length > 0 ? { hidden } : {}),
    hasStarting,
  };
}

/**
 * Display order shared by Pi's /model selector and pi-basalt list/status
 * views: ready models first, then transitional, asleep, unloaded.
 */
export function modelStateRank(model: Pick<MappedBasaltModel, "status" | "asleep">): number {
  if (model.asleep || model.status === "asleep") return 2;
  switch (model.status) {
    case "loaded":
      return 0;
    case "loading":
    case "starting":
      return 1;
    case "unloaded":
      return 3;
    default:
      return 4;
  }
}

/** Stable comparator: equal states keep the server's original order. */
export function compareModelsByState(
  a: Pick<MappedBasaltModel, "status" | "asleep">,
  b: Pick<MappedBasaltModel, "status" | "asleep">,
): number {
  return modelStateRank(a) - modelStateRank(b);
}

export function buildProviderConfig(
  server: BasaltServerConfig,
  mapped: MappedBasaltModel[],
  host: HostKind = "pi",
): PiProviderConfigInput {
  const base = normalizeBaseUrl(server.baseUrl);
  const api = server.api ?? DEFAULT_API_PROTOCOL;
  const baseUrl = api === "anthropic-messages" ? base : `${base}/v1`;
  const hasApiKey = Boolean(server.apiKey?.trim());
  // Keep the server's order within each state while surfacing ready models
  // first in the host's /model selector.
  const orderedModels = [...mapped]
    .sort(compareModelsByState)
    .map((model) => {
      if (host === "pi") return model.config;
      const {
        type: _type,
        thinkingLevelMap: _thinkingLevelMap,
        samplingParamsByThinkingLevel: _samplingParams,
        compat,
        thinking: existingThinking,
        ...config
      } = model.config;
      const ompCompat = compat ? { ...compat } : undefined;
      if (ompCompat) delete ompCompat.sendSessionAffinityHeaders;
      const thinking = existingThinking ?? (config.reasoning
        ? buildOmpThinking(model.supportedEfforts)
        : undefined);
      return {
        ...config,
        ...(ompCompat && Object.keys(ompCompat).length > 0 ? { compat: ompCompat } : {}),
        ...(thinking ? { thinking } : {}),
      };
    });

  return {
    ...(host === "pi" ? { name: formatProviderId(server.name) } : {}),
    baseUrl,
    apiKey: hasApiKey ? server.apiKey : "basalt",
    api,
    headers: buildSessionHeaders(server),
    authHeader: hasApiKey,
    models: orderedModels,
  };
}
