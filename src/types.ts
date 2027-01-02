import type {
  BasaltDiscoveryIssue,
  BasaltDiscoverySnapshot,
  BasaltHealth,
  BasaltMetrics,
  BasaltModel,
  BasaltModelCard,
  BasaltModelKv,
  BasaltModelList,
  BasaltModelState,
  BasaltStatus,
} from "basalt-typescript-sdk";
import type { BasaltClientErrorCode } from "./client.ts";

export type {
  BasaltDiscoveryIssue,
  BasaltDiscoverySnapshot,
  BasaltHealth,
  BasaltMetrics,
  BasaltModel,
  BasaltModelCard,
  BasaltModelKv,
  BasaltModelList,
  BasaltModelState,
  BasaltStatus,
};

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

export type BasaltModelRow = BasaltModel;

export type BasaltHealthResponse = BasaltHealth;

export type BasaltMetricsResponse = BasaltMetrics;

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
  raw: BasaltModel;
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
  skippedFailed: BasaltModel[];
  /** Rows hidden from public model lists by includeUnloaded: false. */
  hidden?: BasaltModel[];
  hasStarting: boolean;
  registeredCount: number;
  syncedAt: number;
  /** Whether the server model list was complete without decode/duplicate issues. */
  complete?: boolean;
  /** Non-fatal discovery issues reported by the SDK decoder. */
  issues?: readonly BasaltDiscoveryIssue[];
  /** Normalized discovery snapshot from the SDK (used by snapshot caching). */
  snapshot?: BasaltDiscoverySnapshot;
}

export interface BasaltRuntimeState {
  /** Defaults to Pi for structurally created legacy state objects. */
  host?: HostKind;
  /** Latest session cwd, used when no handler context is available. */
  cwd?: string;
  removeModels?: (
    name: string,
    env?: NodeJS.ProcessEnv,
    host?: HostKind,
  ) => Promise<boolean> | boolean | void;
  saveModels?: (
    server: BasaltServerConfig,
    snapshot: BasaltDiscoverySnapshot,
    secrets: string[],
    env?: NodeJS.ProcessEnv,
    host?: HostKind,
  ) => Promise<boolean> | boolean | void;
  syncTokens?: Map<string, symbol>;
  /** Base URL each pending sync token belongs to; an entry missing here means stale/unowned. */
  syncTokenBaseUrls?: Map<string, string>;
  /** Last registered configuration digest (SHA-256) per provider ID, to skip unchanged re-registration. */
  providerSignatures?: Map<string, string>;
  results: Map<string, ServerSyncResult>;
  registeredProviders: Set<string>;
}
