import { normalizeBaseUrl } from "./config.ts";
import type {
  BasaltApiProtocol,
  BasaltModelRow,
  BasaltServerConfig,
  MappedBasaltModel,
  PiModelInputModality,
  PiProviderChatModelConfig,
  PiProviderConfigInput,
  PiThinkingLevel,
} from "./types.ts";

export const DEFAULT_CONTEXT_WINDOW = 32768;
export const DEFAULT_MAX_TOKENS_CAP = 32768;
export const DEFAULT_API_PROTOCOL: BasaltApiProtocol = "openai-completions";

export function formatProviderId(serverName: string): string {
  const trimmed = serverName.trim();
  if (/^basalt(?:[-_].*)?$/i.test(trimmed)) {
    return trimmed;
  }
  return `basalt-${trimmed}`;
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

export function formatModelDisplayName(params: {
  contextWindow: number;
  hasImage: boolean;
  hasVideo: boolean;
  reasoning: boolean;
  status: string;
  asleep: boolean;
}): string {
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
  if (params.asleep) {
    parts.push("asleep");
  } else if (params.status !== "loaded") {
    parts.push(params.status);
  }
  return parts.join(" · ");
}

const THINKING_LEVEL_SCALE: readonly PiThinkingLevel[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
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
): Partial<Record<PiThinkingLevel, string>> | undefined {
  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const raw of supportedEfforts) {
    const effort = raw.trim().toLowerCase();
    if (!effort || effort === "none" || seen.has(effort)) {
      continue;
    }
    seen.add(effort);
    normalized.push(effort);
  }

  if (normalized.length === 0) {
    return undefined;
  }

  const indexedEfforts = normalized
    .map((effort) => ({
      effort,
      index: THINKING_LEVEL_SCALE.indexOf(effort as PiThinkingLevel),
    }))
    .filter((entry) => entry.index !== -1);

  const map: Partial<Record<PiThinkingLevel, string>> = {};

  for (let targetIdx = 0; targetIdx < THINKING_LEVEL_SCALE.length; targetIdx += 1) {
    const lvl = THINKING_LEVEL_SCALE[targetIdx];

    if (seen.has(lvl)) {
      map[lvl] = lvl;
      continue;
    }

    if (indexedEfforts.length === 0) {
      map[lvl] = normalized[0];
      continue;
    }

    let best = indexedEfforts[0];
    let bestDist = Math.abs(best.index - targetIdx);

    for (let i = 1; i < indexedEfforts.length; i += 1) {
      const candidate = indexedEfforts[i];
      const dist = Math.abs(candidate.index - targetIdx);
      if (dist < bestDist || (dist === bestDist && candidate.index > best.index)) {
        best = candidate;
        bestDist = dist;
      }
    }

    map[lvl] = best.effort;
  }

  return map;
}

export function mapBasaltModel(
  row: BasaltModelRow,
  server: BasaltServerConfig,
): MappedBasaltModel | null {
  const status = row.status?.value ?? "loaded";
  if (status === "failed") {
    return null;
  }
  if (status === "unloaded" && server.includeUnloaded === false) {
    return null;
  }

  const override = server.modelOverrides?.[row.id];
  const contextWindow =
    (override?.contextWindow && override.contextWindow > 0 ? override.contextWindow : undefined) ??
    (row.context_length && row.context_length > 0 ? row.context_length : undefined) ??
    (row.meta?.n_ctx && row.meta.n_ctx > 0 ? row.meta.n_ctx : undefined) ??
    DEFAULT_CONTEXT_WINDOW;

  const maxTokens = computeMaxTokens(contextWindow, server.maxTokensCap, override?.maxTokens);

  const rawModalities = (row.architecture?.input_modalities ?? ["text"]).map((m) =>
    m.toLowerCase(),
  );
  const hasImage = rawModalities.includes("image");
  const hasVideo = rawModalities.includes("video");
  const input: PiModelInputModality[] = ["text"];
  if (hasImage) {
    input.push("image");
  }
  if (hasVideo && server.includeVideoModality === true) {
    input.push("video");
  }

  const supportedEfforts = row.reasoning?.supported_efforts ?? [];
  const defaultEffort = row.reasoning?.default_effort ?? null;
  const thinkingLevelMap = buildThinkingLevelMap(supportedEfforts);
  const reasoning =
    override?.reasoning !== undefined
      ? override.reasoning
      : thinkingLevelMap !== undefined;

  const api = server.api ?? DEFAULT_API_PROTOCOL;
  const compat =
    api === "openai-completions"
      ? { supportsStore: false, supportsDeveloperRole: true }
      : undefined;

  const asleep = row.asleep === true;
  const config: PiProviderChatModelConfig = {
    id: row.id,
    name:
      override?.name ??
      formatModelDisplayName({
        contextWindow,
        hasImage,
        hasVideo,
        reasoning,
        status,
        asleep,
      }),
    type: "chat",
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
  if (reasoning && thinkingLevelMap) {
    config.thinkingLevelMap = thinkingLevelMap;
  }

  return {
    raw: row,
    config,
    hasVideo,
    hasImage,
    supportedEfforts,
    defaultEffort,
    status,
    statusError: row.status?.error,
    asleep: row.asleep === true,
    parent: row.parent,
  };
}

export function mapBasaltModels(
  rows: BasaltModelRow[],
  server: BasaltServerConfig,
): {
  mapped: MappedBasaltModel[];
  skippedFailed: BasaltModelRow[];
  hasStarting: boolean;
} {
  const mapped: MappedBasaltModel[] = [];
  const skippedFailed: BasaltModelRow[] = [];

  for (const row of rows) {
    const status = row.status?.value ?? "loaded";
    if (status === "failed") {
      skippedFailed.push(row);
      continue;
    }
    const item = mapBasaltModel(row, server);
    if (item !== null) {
      mapped.push(item);
    }
  }

  const hasStarting = mapped.some((m) => m.status === "starting");
  return { mapped, skippedFailed, hasStarting };
}

export function buildProviderConfig(
  server: BasaltServerConfig,
  mapped: MappedBasaltModel[],
): PiProviderConfigInput {
  const base = normalizeBaseUrl(server.baseUrl);
  const api = server.api ?? DEFAULT_API_PROTOCOL;
  const baseUrl = api === "anthropic-messages" ? base : `${base}/v1`;
  const hasApiKey = Boolean(server.apiKey?.trim());

  return {
    name: formatProviderId(server.name),
    baseUrl,
    apiKey: hasApiKey ? server.apiKey : "basalt",
    api,
    headers: server.headers,
    authHeader: hasApiKey,
    models: mapped.map((m) => m.config),
  };
}
