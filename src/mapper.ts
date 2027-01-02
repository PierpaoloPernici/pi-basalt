import { REASONING_BUDGET_LEVELS, normalizeBaseUrl } from "./config.ts";
import { normalizeSecrets, redactSecrets, sanitizeText } from "./sanitize.ts";
import type {
  BasaltApiProtocol,
  BasaltModel,
  BasaltModelCard,
  BasaltModelKv,
  BasaltModelOverride,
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

function redactStringArray(
  values: readonly string[] | null,
  secrets: string[],
): string[] | null {
  if (values === null) return null;
  return values.map((entry) => redactSecrets(entry, secrets));
}

function redactKv(kv: BasaltModelKv | null, secrets: string[]): BasaltModelKv | null {
  if (kv === null) return null;
  return {
    supported: redactStringArray(kv.supported, secrets),
    default: kv.default !== null ? redactSecrets(kv.default, secrets) : null,
    experimental: redactStringArray(kv.experimental, secrets),
  };
}

function redactCard(card: BasaltModelCard | null, secrets: string[]): BasaltModelCard | null {
  if (card === null) return null;
  return {
    ...card,
    kv: card.kv !== null ? redactSecrets(card.kv, secrets) : null,
  };
}

/**
 * Redacts known secrets from a normalized `BasaltModel`'s display fields,
 * returning a redacted shallow copy. Canonical protocol statuses are preserved
 * so a secret matching a status token cannot alter model classification;
 * arbitrary status strings are redacted. Returns `null` when an identifier
 * (`id` or `parent`) reflects a secret so callers drop the row rather than
 * displaying a broken identifier.
 */
function redactBasaltModel(model: BasaltModel, secrets: string[]): BasaltModel | null {
  const normalizedSecrets = normalizeSecrets(secrets);
  if (normalizedSecrets.length === 0) return model;

  if (redactSecrets(model.id, normalizedSecrets) !== model.id) {
    return null;
  }
  if (
    model.parent !== null &&
    redactSecrets(model.parent, normalizedSecrets) !== model.parent
  ) {
    return null;
  }

  const stateRaw =
    model.stateRaw !== null && !CANONICAL_MODEL_STATUSES.has(model.stateRaw)
      ? redactSecrets(model.stateRaw, normalizedSecrets)
      : model.stateRaw;
  const stateError =
    model.stateError !== null
      ? redactSecrets(model.stateError, normalizedSecrets)
      : null;
  const reasoning = model.reasoning !== null
    ? {
        supportedEfforts: model.reasoning.supportedEfforts.map((effort) =>
          redactSecrets(effort, normalizedSecrets),
        ),
        defaultEffort:
          model.reasoning.defaultEffort !== null
            ? redactSecrets(model.reasoning.defaultEffort, normalizedSecrets)
            : null,
      }
    : null;
  const kv = redactKv(model.kv, normalizedSecrets);
  const card = redactCard(model.card, normalizedSecrets);

  return {
    ...model,
    stateRaw,
    stateError,
    reasoning,
    kv,
    card,
  };
}

export interface MapBasaltModelOptions {
  /** Mark the mapped model as a provisional cached entry without mutating the source model. */
  cached?: boolean;
}

function resolveModelStatus(
  model: BasaltModel,
  options?: MapBasaltModelOptions,
): string {
  if (options?.cached) return "cached";
  if (model.state === "unknown") {
    const raw = asNonEmptyString(model.stateRaw);
    return raw ?? "loaded";
  }
  return model.state;
}

/**
 * Normalizes a `BasaltModel` input safely: returns `null` when the value is
 * not an object with a non-empty string `id`.
 */
function ensureBasaltModel(value: unknown): BasaltModel | null {
  if (!isPlainObject(value)) return null;
  const id = asNonEmptyString(value.id);
  if (id === undefined) return null;
  return value as unknown as BasaltModel;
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
 * caller redacted secrets, already-redacted) `BasaltModel`. Pure mapping only:
 * no status filtering and no redaction happen here, so callers decide once per
 * model whether it is failed/unloaded and whether its error text still needs
 * redaction.
 */
function buildMappedModel(
  model: BasaltModel,
  server: BasaltServerConfig,
  host: HostKind = "pi",
  options?: MapBasaltModelOptions,
): MappedBasaltModel {
  const status = resolveModelStatus(model, options);

  const override = server.modelOverrides?.[model.id];
  const contextWindow =
    (override?.contextWindow && override.contextWindow > 0 ? override.contextWindow : undefined) ??
    (model.contextLength !== null && model.contextLength > 0 ? model.contextLength : undefined) ??
    DEFAULT_CONTEXT_WINDOW;

  const maxTokens = computeMaxTokens(contextWindow, server.maxTokensCap, override?.maxTokens);

  const rawModalities = model.inputModalities
    ? model.inputModalities.map((m) => m.toLowerCase())
    : [];
  const hasImage =
    model.capabilities?.vision === true || rawModalities.includes("image");
  const hasVideo =
    model.capabilities?.video === true ||
    model.card?.video === true ||
    rawModalities.includes("video");
  const input: PiModelInputModality[] = ["text"];
  if (hasImage) {
    input.push("image");
  }
  if (hasVideo && server.includeVideoModality === true) {
    input.push("video");
  }

  const supportedEfforts = model.reasoning?.supportedEfforts
    ? [...model.reasoning.supportedEfforts]
    : [];
  const defaultEffort = model.reasoning?.defaultEffort ?? null;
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

  const asleep = options?.cached ? false : model.asleep === true;
  const config: PiProviderChatModelConfig = {
    id: model.id,
    // oh-my-pi shows the model name in its footer and model rows without the
    // ID, so its name is the state prefix plus the model ID. Pi renders the ID
    // next to the name and keeps the state-prefixed capability summary.
    name:
      override?.name ??
      (host === "omp"
        ? formatOmpModelName(model.id, status, asleep)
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
    raw: model,
    config,
    hasVideo,
    hasImage,
    supportedEfforts,
    defaultEffort,
    status,
    statusError: model.stateError ?? undefined,
    asleep,
    parent: model.parent ?? undefined,
  };
}

export function mapBasaltModel(
  modelInput: unknown,
  server: BasaltServerConfig,
  secrets: string[] = [],
  host: HostKind = "pi",
  options?: MapBasaltModelOptions,
): MappedBasaltModel | null {
  const model = ensureBasaltModel(modelInput);
  if (model === null) return null;
  // Classify status before redaction so credentials matching protocol status
  // tokens cannot alter filtering.
  const status = resolveModelStatus(model, options);
  // Server-supplied fields may echo credentials: drop rows whose identifiers
  // reflect a secret and redact all remaining display fields before mapping.
  const redacted = redactBasaltModel(model, secrets);
  if (redacted === null) return null;

  if (!options?.cached && status === "failed") {
    return null;
  }
  if (
    !options?.cached &&
    (status === "unloaded" || model.asleep === true) &&
    server.includeUnloaded === false
  ) {
    return null;
  }
  return buildMappedModel(redacted, server, host, options);
}

/**
 * Builds a display model for `/basalt info` from an already-normalized and
 * already-redacted failed model (e.g. an entry of a sync result's
 * `skippedFailed`). The stored model is neither mutated nor redacted again;
 * only the display mapping runs. Returns null when the input cannot produce a
 * display model.
 */
export function mapBasaltModelForDetails(
  modelInput: unknown,
  server: BasaltServerConfig,
  host: HostKind = "pi",
): MappedBasaltModel | null {
  const model = ensureBasaltModel(modelInput);
  if (model === null) return null;
  return buildMappedModel(model, server, host);
}

export function mapBasaltModels(
  rows: readonly unknown[],
  server: BasaltServerConfig,
  secrets: string[] = [],
  host: HostKind = "pi",
  options?: MapBasaltModelOptions,
): {
  mapped: MappedBasaltModel[];
  skippedFailed: BasaltModel[];
  hidden?: BasaltModel[];
  hasStarting: boolean;
} {
  const mapped: MappedBasaltModel[] = [];
  const skippedFailed: BasaltModel[] = [];
  const hidden: BasaltModel[] = [];

  let hasStarting = false;
  for (const entry of rows) {
    const model = ensureBasaltModel(entry);
    if (model === null) continue;
    // Classify status before redaction so credentials matching protocol status
    // tokens cannot alter filtering, skippedFailed or hasStarting.
    const status = resolveModelStatus(model, options);
    const redacted = redactBasaltModel(model, secrets);
    if (redacted === null) continue;
    if (!options?.cached && status === "failed") {
      skippedFailed.push(redacted);
      continue;
    }
    if (
      !options?.cached &&
      (status === "unloaded" || model.asleep === true) &&
      server.includeUnloaded === false
    ) {
      hidden.push(redacted);
      continue;
    }
    if (!options?.cached && status === "starting") {
      hasStarting = true;
    }
    mapped.push(buildMappedModel(redacted, server, host, options));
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
