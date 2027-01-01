import type { BasaltClientErrorCode } from "./client.ts";

export type BasaltApiProtocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages";

export type BasaltModelStatusValue =
  | "loaded"
  | "loading"
  | "unloaded"
  | "starting"
  | "failed";

export interface BasaltModelRow {
  id: string;
  object?: string;
  created?: number;
  owned_by?: string;
  source?: string;
  parent?: string;
  status?: { value: string; error?: string };
  asleep?: boolean;
  context_length?: number;
  meta?: { n_ctx?: number };
  architecture?: {
    input_modalities?: string[];
    output_modalities?: string[];
  };
  reasoning?: {
    supported_efforts?: string[];
    default_effort?: string | null;
  };
  kv?: Record<string, unknown>;
  basalt?: Record<string, unknown>;
  parked_mib?: number | null;
  running?: number;
  queued?: number;
}

export interface BasaltModelsResponse {
  object?: string;
  data?: BasaltModelRow[];
  models?: BasaltModelRow[];
}

export interface BasaltHealthResponse {
  status?: string;
  model?: string;
  max_context?: number;
  images?: boolean;
  api_key?: boolean;
  loaded?: boolean;
  loading?: boolean;
  percent?: number | null;
  progress?: number | null;
  message?: string | null;
  /** True while the server is paused (POST /pause). */
  paused?: boolean;
  /** Loaded model names when the server allows several loaded models at once. */
  loaded_models?: unknown;
  /** Start-up registration progress: { state, total, checked, failed }. */
  startup?: unknown;
  /** Active swap description while one is in progress, absent or null otherwise. */
  swap?: unknown;
}

export interface BasaltMetricsResponse {
  vram?: Record<string, unknown>;
  /** Live model activity, including tok_s, prefill rate and slot counts. */
  live?: {
    state?: string | null;
    tok_s?: number | null;
    prefill_tok_s_mean?: number | null;
    queued?: number | null;
    slots?: {
      total?: number | null;
      active?: number | null;
      queue_depth?: number | null;
    } | null;
    [key: string]: unknown;
  } | null;
  machine?: {
    gpu?: {
      name?: string | null;
      used_mib?: number | null;
      total_mib?: number | null;
      util_pct?: number | null;
      temp_c?: number | null;
      power_w?: number | null;
    } | null;
  } | null;
  /** Console snapshot hardware block: GPU readings in bytes and percent. */
  hardware?: {
    gpus?: Array<{
      index?: number | null;
      util?: number | null;
      mem_used?: number | null;
      mem_total?: number | null;
      temp?: number | null;
      power?: number | null;
    }> | null;
    /** Host RAM readings and breakdown in bytes. */
    ram_used?: number | null;
    ram_total?: number | null;
    ram_parts?: {
      experts?: number | null;
      page_cache?: number | null;
      other?: number | null;
    } | null;
    [key: string]: unknown;
  } | null;
  /** Engine facts, including VRAM reserve/free figures in MiB when reported. */
  engine?: {
    vram_free_mib?: number | null;
    vram_elastic?: boolean | null;
    ram_experts_mib?: number | null;
    resident_budget_requested_bytes?: number | null;
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

export type PiReasoningBudgetLevel =
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface BasaltModelOverride {
  maxTokens?: number;
  contextWindow?: number;
  reasoning?: boolean;
  name?: string;
  reasoningBudget?: Partial<Record<PiReasoningBudgetLevel, number>>;
}

export interface BasaltServerConfig {
  name: string;
  baseUrl: string;
  /**
   * Optional base URL of the Basalt web listener when the server runs with a
   * separate `--web-port`. Model controls (`/v1/load`, `/v1/unload`, `/sleep`,
   * `/wake`) are sent here; discovery, metrics and inference stay on `baseUrl`.
   */
  webUrl?: string;
  apiKey?: string;
  api?: BasaltApiProtocol;
  headers?: Record<string, string>;
  enabled?: boolean;
  includeUnloaded?: boolean;
  includeVideoModality?: boolean;
  maxTokensCap?: number;
  timeoutMs?: number;
  loadTimeoutMs?: number;
  loadOnSelect?: "ask" | "always" | "lazy";
  modelOverrides?: Record<string, BasaltModelOverride>;
}

export interface BasaltConfigFile {
  servers: BasaltServerConfig[];
  /**
   * Maximum time in milliseconds to wait for uncached servers at startup
   * (default 300). Set to 0 to skip the network wait. Overridden
   * by PI_BASALT_STARTUP_MS.
   */
  startupBudgetMs?: number;
}

export type HostKind = "pi" | "omp";

export type PiThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "inherit"
  | "persistent";

/** Thinking selectors exposed by the host extension APIs. */
export type HostThinkingLevel = PiThinkingLevel;

/** Efforts accepted by omp's ThinkingConfig (off and inherit are selectors, not efforts). */
export type OmpThinkingEffort = PiReasoningBudgetLevel | "persistent";

export type OmpThinkingControlMode =
  | "effort"
  | "budget"
  | "google-level"
  | "anthropic-adaptive"
  | "anthropic-budget-effort";

/** Structural form of omp's ThinkingConfig used by the OMP mapper. */
export interface OmpThinkingConfig {
  mode: OmpThinkingControlMode;
  efforts: readonly OmpThinkingEffort[];
  effortMap?: Partial<Record<OmpThinkingEffort, string>>;
  effortBudgets?: Readonly<Partial<Record<OmpThinkingEffort, number>>>;
}

export type PiModelInputModality = "text" | "image" | "video";

export interface PiProviderChatModelConfig {
  id: string;
  name: string;
  type?: "chat";
  api?: string;
  baseUrl?: string;
  reasoning: boolean;
  input: PiModelInputModality[];
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  contextWindow: number;
  maxTokens: number;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  thinking?: OmpThinkingConfig;
  thinkingLevelMap?: Partial<Record<PiThinkingLevel, string | null>>;
  samplingParamsByThinkingLevel?: Partial<
    Record<PiReasoningBudgetLevel, Record<string, unknown>>
  >;
}

export interface PiProviderConfigInput {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  headers?: Record<string, string>;
  authHeader?: boolean;
  models?: PiProviderChatModelConfig[];
}

export interface PiUiContext {
  mode?: string;
  notify(msg: string, level?: "info" | "warning" | "error"): void;
  /**
   * Updates an in-progress status line in place; passing `undefined` text
   * clears it. Optional: callers without it keep notification-based output.
   */
  setStatus?: (key: string, text: string | undefined) => void;
  input(prompt: string, placeholder?: string): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  select(prompt: string, options: string[]): Promise<string | undefined>;
}

export interface PiArgumentCompletion {
  value: string;
  label: string;
}

export interface PiModelRegistry {
  find?(provider: string, modelId: string): unknown;
  getAll?(): unknown[];
}

export interface PiCommandContext {
  mode?: string;
  cwd?: string;
  readonly thinkingLevel?: HostThinkingLevel;
  model?: { provider: string; id: string; name?: string };
  hasUI?: boolean;
  ui: PiUiContext;
  modelRegistry?: PiModelRegistry;
  readonly sessionManager?: {
    getSessionId?(): string;
    getCwd?(): string;
  };
}

export interface PiExtensionAPI {
  /** Present on omp; used only for host feature detection. */
  zod?: { object?: unknown };
  registerProvider(name: string, config: PiProviderConfigInput): void;
  unregisterProvider?(name: string): void;
  setModel?(model: unknown): Promise<boolean>;
  getThinkingLevel?(): HostThinkingLevel | undefined;
  setThinkingLevel?(level: HostThinkingLevel): void;
  registerCommand(
    name: string,
    def: {
      description: string;
      getArgumentCompletions?: (prefix: string) => PiArgumentCompletion[];
      handler: (args: string, ctx: PiCommandContext) => Promise<void> | void;
    },
  ): void;
  on(
    event: string,
    handler: (event: unknown, ctx: PiCommandContext) => Promise<void> | void,
  ): void;
}

export interface MappedBasaltModel {
  raw: BasaltModelRow;
  config: PiProviderChatModelConfig;
  hasVideo: boolean;
  hasImage: boolean;
  supportedEfforts: string[];
  defaultEffort: string | null;
  status: string;
  statusError?: string;
  asleep: boolean;
  parent?: string;
}

export interface ServerSyncResult {
  syncToken?: symbol;
  server: BasaltServerConfig;
  ok: boolean;
  /** True when a newer sync/removal disabled this request: not a failure. */
  superseded?: boolean;
  /** True when the request was aborted via its signal: not a failure. */
  aborted?: boolean;
  error?: string;
  errorCode?: BasaltClientErrorCode;
  latencyMs: number;
  models: MappedBasaltModel[];
  skippedFailed: BasaltModelRow[];
  /** Rows hidden from public model lists by includeUnloaded: false. */
  hidden?: BasaltModelRow[];
  hasStarting: boolean;
  registeredCount: number;
  syncedAt: number;
}

export interface BasaltRuntimeState {
  /** Defaults to Pi for structurally created legacy state objects. */
  host?: HostKind;
  /** Latest session cwd, used when no handler context is available. */
  cwd?: string;
  removeModels?: (name: string, env?: NodeJS.ProcessEnv, host?: HostKind) => void;
  saveModels?: (server: BasaltServerConfig, models: MappedBasaltModel[], secrets: string[], env?: NodeJS.ProcessEnv, host?: HostKind) => void;
  syncTokens?: Map<string, symbol>;
  /** Base URL each pending sync token belongs to; an entry missing here means stale/unowned. */
  syncTokenBaseUrls?: Map<string, string>;
  /** Last registered configuration digest (SHA-256) per provider ID, to skip unchanged re-registration. */
  providerSignatures?: Map<string, string>;
  results: Map<string, ServerSyncResult>;
  registeredProviders: Set<string>;
}
