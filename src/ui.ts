import { formatSafeBaseUrl } from "./config.ts";
import {
  DEFAULT_API_PROTOCOL,
  compareModelsByState,
  formatContextLabel,
  formatProviderId,
} from "./mapper.ts";
import { sanitizeText } from "./sanitize.ts";
import type {
  BasaltMetricsResponse,
  BasaltModelCard,
  BasaltModelKv,
  BasaltRuntimeState,
  BasaltServerConfig,
  BasaltStatus,
  MappedBasaltModel,
  PiCommandContext,
  ServerSyncResult,
} from "./types.ts";

export interface ModelEntry {
  server: BasaltServerConfig;
  model: MappedBasaltModel;
}

/** Reference to the currently selected model, used to mark its list row. */
export interface CurrentModelRef {
  provider: string;
  id: string;
}

/** Active-row marker: replaces the two leading spaces, same display width. */
const ACTIVE_MARKER = "▸ ";

/** True when the row is the model the current selection points at. */
function isActiveModel(
  serverName: string,
  model: MappedBasaltModel,
  current: CurrentModelRef | undefined,
): boolean {
  if (current === undefined) return false;
  return formatProviderId(serverName) === current.provider &&
    model.config.id === current.id;
}

export interface ServerStatusExtras {
  metrics?: BasaltMetricsResponse;
  status?: BasaltStatus;
  metricsError?: string;
}

export interface ModelDetailsExtras {
  metrics?: BasaltMetricsResponse;
}

export function formatStatusIcon(model: MappedBasaltModel): string {
  if (model.asleep) {
    return "☾";
  }
  switch (model.status) {
    case "loaded":
      return "●";
    case "loading":
    case "starting":
      return "◐";
    case "unloaded":
      return "○";
    case "failed":
      return "✕";
    default:
      return "?";
  }
}

export function formatModelStatusLabel(model: MappedBasaltModel): string {
  if (model.asleep) {
    if (model.status && model.status !== "loaded" && model.status !== "asleep") {
      return `${model.status},asleep`;
    }
    return "asleep";
  }
  return model.status || "unknown";
}

export function formatModalities(model: MappedBasaltModel): string {
  const tags = ["text"];
  if (model.hasImage) {
    tags.push("img");
  }
  if (model.hasVideo) {
    tags.push("vid");
  }
  const base = tags.join(", ");
  if (model.hasVideo && !model.config.input.includes("video")) {
    return `${base} (video off in Pi)`;
  }
  return base;
}

export function formatModelPickerRow(
  serverName: string,
  model: MappedBasaltModel,
): string {
  const icon = formatStatusIcon(model);
  const providerId = sanitizeText(formatProviderId(serverName));
  const ctxLabel = formatContextLabel(model.config.contextWindow);
  const meta = [providerId, ctxLabel];
  if (model.hasImage) {
    meta.push("img");
  }
  if (model.hasVideo) {
    meta.push("vid");
  }
  if (model.config.reasoning) {
    meta.push("think");
  }
  if (model.asleep) {
    meta.push("asleep");
  } else if (model.status !== "loaded") {
    meta.push(sanitizeText(model.status) || "unknown");
  }
  return `${icon} ${sanitizeText(model.config.id)}  [${meta.join(" · ")}]`;
}

/** Sanitized effort tokens with empty/control-only entries removed. */
function sanitizedEfforts(model: MappedBasaltModel): string[] {
  return model.supportedEfforts
    .map((effort) => sanitizeText(effort))
    .filter((effort) => effort.length > 0);
}

function formatReasoningSummary(efforts: string[], reasoning: boolean): string {
  // Effort tokens are server-supplied: sanitized and joined only when present.
  if (efforts.length > 0) return efforts.join(" · ");
  // Reasoning forced on by a model override may advertise no effort levels.
  return reasoning ? "enabled" : "no-reasoning";
}

/** Indented detail row: label padded to 10 columns plus two spaces. */
function detailRow(label: string, value: string): string {
  return `  ${label.padEnd(10)}  ${value}`;
}

function formatBytesGib(bytes: number): string {
  return (bytes / (1024 * 1024 * 1024)).toFixed(1);
}

function formatTokenRate(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * Compact per-model activity row from /metrics?model=NAME: slots/queue and
 * decode/prefill throughput. Kept separate from Memory so neither row wraps
 * awkwardly on 80-100 column terminals. Returns undefined when empty; never
 * throws on bad data.
 */
function formatModelMetricsLine(
  metrics: BasaltMetricsResponse | undefined,
): string | undefined {
  if (metrics === undefined) return undefined;
  try {
    const parts: string[] = [];
    const live = metrics.live;
    const slots = live && typeof live === "object" ? live.slots : undefined;
    if (slots && typeof slots === "object") {
      const total = finiteNumber(slots.total);
      const active = finiteNumber(slots.active);
      if (total !== undefined && total > 0 && active !== undefined && active >= 0) {
        const totalInt = Math.trunc(total);
        const activeInt = Math.min(Math.trunc(active), totalInt);
        let slotText = `slots ${activeInt}/${totalInt}`;
        const queued = finiteNumber(slots.queueDepth) ?? finiteNumber(live?.queued);
        if (queued !== undefined && queued > 0) {
          slotText += ` (${Math.trunc(queued)} queued)`;
        }
        parts.push(slotText);
      }
    }
    const decode = finiteNumber(live?.tokensPerSecond);
    if (decode !== undefined && decode >= 0) {
      parts.push(`${formatTokenRate(decode)} tok/s`);
    }
    const prefill = finiteNumber(live?.prefillTokensPerSecondMean);
    if (prefill !== undefined && prefill > 0) {
      parts.push(`prefill ${formatTokenRate(prefill)} tok/s`);
    }
    return parts.length > 0 ? parts.join(" · ") : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Compact per-model memory row: host RAM usage and resident experts when
 * reported. Returns undefined when nothing usable is present; never throws.
 */
function formatModelMemoryLine(
  metrics: BasaltMetricsResponse | undefined,
): string | undefined {
  if (metrics === undefined) return undefined;
  try {
    const parts: string[] = [];
    const hw = metrics.hardware;
    if (hw && typeof hw === "object") {
      const used = finiteNumber(hw.ramUsedBytes);
      const total = finiteNumber(hw.ramTotalBytes);
      if (used !== undefined && used >= 0 && total !== undefined && total > 0) {
        parts.push(`RAM ${formatBytesGib(used)}/${formatBytesGib(total)} GiB`);
      }
    }
    const expertsMib = finiteNumber(metrics.engine?.ramExpertsMib);
    if (expertsMib !== undefined && expertsMib > 0) {
      parts.push(`experts ${formatGiB(expertsMib)} GiB`);
    } else {
      const expertsBytes = finiteNumber(metrics.hardware?.ramPartsBytes?.experts);
      if (expertsBytes !== undefined && expertsBytes > 0) {
        parts.push(`experts ${formatBytesGib(expertsBytes)} GiB`);
      }
    }
    return parts.length > 0 ? parts.join(" · ") : undefined;
  } catch {
    return undefined;
  }
}

const DETAIL_VALUE_MAX_LENGTH = 80;

/** Formats one scalar or primitive array value from a server metadata record. */
function formatDetailScalar(value: unknown): string {
  if (typeof value === "string") return sanitizeText(value, DETAIL_VALUE_MAX_LENGTH);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (value === null) return "none";
  if (Array.isArray(value)) {
    const items = value.map(formatDetailScalar).filter((item) => item.length > 0);
    return items.length > 0 ? items.join(", ") : "none";
  }
  return "";
}

/** Compact `key=value · key=value` rendering of a server metadata record. */
function formatDetailRecord(
  record: Record<string, unknown>,
  preferredOrder: string[] = [],
  skipKeys: string[] = [],
): string | undefined {
  const skipped = new Set(skipKeys);
  const entries: Array<[string, unknown]> = [];
  for (const key of preferredOrder) {
    if (!skipped.has(key) && Object.hasOwn(record, key)) entries.push([key, record[key]]);
  }
  for (const [key, value] of Object.entries(record)) {
    if (!preferredOrder.includes(key) && !skipped.has(key)) entries.push([key, value]);
  }
  const parts: string[] = [];
  for (const [key, value] of entries) {
    const cleanKey = sanitizeText(key, DETAIL_VALUE_MAX_LENGTH);
    if (cleanKey.length === 0) continue;
    const formatted = formatDetailScalar(value);
    if (formatted.length === 0) continue;
    parts.push(`${cleanKey}=${formatted}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * Compact KV-format metadata from the normalized `BasaltModelKv` object.
 * The active type from `card.kv` leads the row with its default in parentheses
 * (`<type> (default: <default>)`).
 */
function formatKvDetails(
  kv: BasaltModelKv | null | undefined,
  activeKv = "",
): string | undefined {
  const parts: string[] = [];
  if (activeKv.length > 0) parts.push(activeKv);
  if (kv !== null && kv !== undefined) {
    const supported = Array.isArray(kv.supported)
      ? kv.supported.map(formatDetailScalar).filter((item) => item.length > 0)
      : [];
    const defaultFormat = typeof kv.default === "string"
      ? sanitizeText(kv.default, DETAIL_VALUE_MAX_LENGTH)
      : "";
    const experimental = Array.isArray(kv.experimental)
      ? kv.experimental.map(formatDetailScalar).filter((item) => item.length > 0)
      : [];
    if (defaultFormat.length > 0) {
      if (activeKv.length > 0) {
        parts[0] = `${activeKv} (default: ${defaultFormat})`;
      } else {
        parts.push(`(default: ${defaultFormat})`);
      }
    }
    if (supported.length > 0) parts.push(`supported ${supported.join(", ")}`);
    if (experimental.length > 0) parts.push(`experimental ${experimental.join(", ")}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * Compact placement facts (`BasaltModelCard`) in a stable key order.
 * `slots` is omitted when Metrics reports slot counts, and `kv` is omitted
 * when the KV row already names the in-use type.
 */
function formatBasaltDetails(
  card: BasaltModelCard | null | undefined,
  omitSlots = false,
  omitKv = false,
): string | undefined {
  if (card === null || card === undefined) return undefined;
  const record: Record<string, unknown> = {};
  if (card.gpus !== null) record.gpus = card.gpus;
  if (card.gpuIds !== null) record.gpu_ids = [...card.gpuIds];
  if (card.kv !== null && !omitKv) record.kv = card.kv;
  if (card.slots !== null && !omitSlots) record.slots = card.slots;
  if (card.video !== null) record.video = card.video;
  return formatDetailRecord(
    record,
    ["gpus", "gpu_ids", "kv", "slots", "video"],
  );
}

/** True when /metrics reports usable live slot counts in the Metrics row. */
function metricsHasSlots(metrics: BasaltMetricsResponse | undefined): boolean {
  const live = metrics?.live;
  if (!live || typeof live !== "object") return false;
  const slots = live.slots;
  if (!slots || typeof slots !== "object") return false;
  const total = finiteNumber(slots.total);
  const active = finiteNumber(slots.active);
  return total !== undefined && total > 0 && active !== undefined && active >= 0;
}

export function formatModelDetails(
  server: BasaltServerConfig,
  model: MappedBasaltModel,
  extras?: ModelDetailsExtras,
): string {
  const efforts = model.config.reasoning ? sanitizedEfforts(model) : [];
  const reasoningBase = formatReasoningSummary(efforts, model.config.reasoning === true);
  const defaultEffort = sanitizeText(model.defaultEffort);
  const reasoningLine = efforts.length > 0 && defaultEffort
    ? `${reasoningBase} (default: ${defaultEffort})`
    : reasoningBase;

  const statusError =
    typeof model.statusError === "string" && model.statusError.trim() !== ""
      ? truncateToWidth(sanitizeText(model.statusError), STATUS_ERROR_MAX_COLUMNS)
      : "";
  // The status label derives from the server-supplied model status: collapse
  // control characters so it can never fake extra lines.
  const statusLabel = sanitizeText(formatModelStatusLabel(model));
  const statusValue = `${formatStatusIcon(model)} ${statusLabel}${
    statusError !== "" ? ` (${statusError})` : ""
  }`;

  const safeUrl = formatSafeBaseUrl(server.baseUrl);
  const displayUrl = safeUrl ||
    (typeof server.baseUrl === "string" && server.baseUrl.trim().length > 0
      ? "(invalid URL)"
      : "(missing URL)");

  const metricsLine = formatModelMetricsLine(extras?.metrics);
  const memoryLine = formatModelMemoryLine(extras?.metrics);
  const lines = [
    // Title line: the sanitized model id alone, so the notification prefix
    // never shifts it while the indented label rows below keep their column.
    sanitizeText(model.config.id) || "(unknown model)",
    detailRow(
      "Provider",
      `${sanitizeText(formatProviderId(server.name))} · ${displayUrl}`,
    ),
    detailRow("Status", statusValue),
    detailRow(
      "Context",
      `${formatContextLabel(model.config.contextWindow)} (${model.config.contextWindow}) · output ${formatContextLabel(model.config.maxTokens)} (${model.config.maxTokens})`,
    ),
    detailRow("Modalities", formatModalities(model)),
    detailRow("Reasoning", reasoningLine),
  ];

  const rawActiveKv = model.raw.card?.kv;
  const activeKv = typeof rawActiveKv === "string"
    ? sanitizeText(rawActiveKv, DETAIL_VALUE_MAX_LENGTH)
    : "";
  const kvLine = formatKvDetails(model.raw.kv, activeKv);
  if (kvLine !== undefined) {
    lines.push(detailRow("KV", kvLine));
  }
  const basaltLine = formatBasaltDetails(
    model.raw.card,
    metricsHasSlots(extras?.metrics),
    activeKv.length > 0,
  );
  if (basaltLine !== undefined) {
    lines.push(detailRow("Basalt", basaltLine));
  }

  const parent = sanitizeText(model.parent);
  if (parent) {
    lines.push(detailRow("Parent", parent));
  }

  if (
    typeof model.raw.running === "number" ||
    typeof model.raw.queued === "number"
  ) {
    lines.push(
      detailRow(
        "Queue",
        `running=${model.raw.running ?? 0} · queued=${model.raw.queued ?? 0}`,
      ),
    );
  }

  if (metricsLine !== undefined) {
    lines.push(detailRow("Metrics", metricsLine));
  }
  if (memoryLine !== undefined) {
    lines.push(detailRow("Memory", memoryLine));
  }

  return lines.join("\n");
}

function getActionRank(
  model: MappedBasaltModel,
  action: "load" | "unload" | "sleep" | "wake" | "use",
): number {
  if (action === "sleep") {
    if (!model.asleep && model.status === "loaded") return 0;
    if (!model.asleep && (model.status === "loading" || model.status === "starting")) return 1;
    if (model.asleep) return 2;
    if (model.status === "unloaded") return 3;
    return 4;
  }
  if (action === "wake") {
    if (model.asleep) return 0;
    if (model.status === "loading" || model.status === "starting") return 1;
    if (model.status === "loaded") return 2;
    if (model.status === "unloaded") return 3;
    return 4;
  }
  if (action === "load") {
    if (model.asleep || model.status === "unloaded") {
      return 0;
    }
    if (model.status === "starting" || model.status === "loading") {
      return 1;
    }
    if (model.status === "loaded") {
      return 2;
    }
    return 3;
  }

  if (!model.asleep && model.status === "loaded") {
    return 0;
  }
  if (
    model.asleep ||
    model.status === "loading" ||
    model.status === "starting"
  ) {
    return 1;
  }
  if (model.status === "unloaded") {
    return 2;
  }
  return 3;
}

export function sortModelsForAction(
  entries: ModelEntry[],
  action: "load" | "unload" | "sleep" | "wake" | "use",
): ModelEntry[] {
  return [...entries].sort((a, b) => {
    const rankDiff =
      getActionRank(a.model, action) - getActionRank(b.model, action);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    const serverDiff = a.server.name.localeCompare(b.server.name);
    if (serverDiff !== 0) {
      return serverDiff;
    }
    return a.model.config.id.localeCompare(b.model.config.id);
  });
}

/** Short, secret-free sync failure label shared by lists and diagnostics. */
export function formatSyncProblem(result: ServerSyncResult): string {
  switch (result.errorCode) {
    case "network": return "unreachable";
    case "timeout": return `request timed out after ${result.server.timeoutMs ?? 5000} ms`;
    case "auth": return "authentication failed";
    // HTTP failures keep only the client's canned, secret-free message shape.
    case "http": {
      const message = sanitizeText(result.error ?? "");
      return /^Basalt server returned HTTP \d+$/.test(message) ? message : "server error";
    }
    case "invalid_response": return "invalid response";
    // Unknown failures never echo arbitrary thrown messages into the UI.
    default: return "unknown error";
  }
}

export function formatSyncFailure(result: ServerSyncResult): string {
  const name = sanitizeText(result.server.name);
  const safeUrl = formatSafeBaseUrl(result.server.baseUrl);
  const host = safeUrl ? ` (${new URL(safeUrl).host})` : "";
  if (result.errorCode === "network") {
    return `${name} is unreachable${host}. Run /basalt refresh when the server is back online.`;
  }
  const hint = result.errorCode === "auth"
    ? "Check the API key and permissions, then run /basalt refresh."
    : "Run /basalt refresh to retry.";
  return `${name}${host}: ${formatSyncProblem(result)}. ${hint}`;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function formatGiB(mib: number): string {
  return (mib / 1024).toFixed(1);
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Grapheme clusters so truncation and padding never split a surrogate pair. */
function graphemes(text: string): string[] {
  return Array.from(graphemeSegmenter.segment(text), (part) => part.segment);
}

/** Terminal columns of one code point: 0 combining, 2 wide/emoji, 1 otherwise. */
function codePointColumns(cp: number): number {
  if (cp === 0) return 0;
  // Control characters (ESC, tab, newline, DEL, C1) have no printable width.
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0x1f3fb && cp <= 0x1f3ff)
  ) {
    return 0;
  }
  if (
    cp >= 0x1100 && (
      cp <= 0x115f ||
      cp === 0x2329 || cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f000 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
    )
  ) {
    return 2;
  }
  return 1;
}

/** Column budget for the inline status error in model details. */
const STATUS_ERROR_MAX_COLUMNS = 120;

/** True when a grapheme cluster renders two columns even though its base is narrow. */
function isWideCluster(grapheme: string): boolean {
  // Emoji presentation (VS16) and keycap sequences are two cells wide.
  return grapheme.includes("\ufe0f") || grapheme.includes("\u20e3");
}

/** Display columns of a string: wide CJK and emoji count as two, combining as zero. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const grapheme of graphemes(text)) {
    let cluster = 0;
    for (const ch of grapheme) {
      const cp = ch.codePointAt(0);
      if (cp !== undefined) cluster = Math.max(cluster, codePointColumns(cp));
    }
    if (isWideCluster(grapheme)) cluster = Math.max(cluster, 2);
    width += cluster;
  }
  return width;
}

/** Truncates to a column budget by grapheme clusters, appending an ellipsis. */
function truncateToWidth(text: string, maxColumns: number): string {
  if (maxColumns <= 0) return "";
  if (displayWidth(text) <= maxColumns) return text;
  if (maxColumns === 1) return "…";
  const budget = maxColumns - 1;
  let result = "";
  let used = 0;
  for (const grapheme of graphemes(text)) {
    const width = displayWidth(grapheme);
    if (used + width > budget) break;
    result += grapheme;
    used += width;
  }
  return `${result}…`;
}

function padEndColumns(text: string, columns: number): string {
  const width = displayWidth(text);
  return width >= columns ? text : text + " ".repeat(columns - width);
}

function padStartColumns(text: string, columns: number): string {
  const width = displayWidth(text);
  return width >= columns ? text : " ".repeat(columns - width) + text;
}

function widthOf(values: string[]): number {
  return values.reduce((max, value) => Math.max(max, displayWidth(value)), 0);
}

// Reads the GPU memory reserve from canonical /v1/status (applied or pending)
// with fallback to /metrics engine.vram.reserveMib.
function readReserveMib(
  metrics: BasaltMetricsResponse | undefined,
  status: BasaltStatus | undefined,
): number | undefined {
  const candidates = [
    status?.vram?.appliedReserveMib,
    status?.vram?.pendingReserveMib,
    metrics?.engine?.vram?.reserveMib,
  ];
  for (const candidate of candidates) {
    const value = finiteNumber(candidate);
    if (value !== undefined) return value;
  }
  return undefined;
}

interface GpuReading {
  usedMib?: number;
  totalMib?: number;
  tempC?: number;
  utilPct?: number;
}

function bytesToMib(value: unknown): number | undefined {
  const bytes = finiteNumber(value);
  return bytes === undefined ? undefined : bytes / (1024 * 1024);
}

/**
 * Reads GPU usage preferring canonical `/v1/status` `machine.gpu` (MiB and
 * percent) and falling back to `/metrics` `hardware.gpus[0]` (bytes and
 * percent). Missing fields fall back to the other shape when available.
 */
function readGpuReading(
  metrics: BasaltMetricsResponse | undefined,
  status: BasaltStatus | undefined,
): GpuReading {
  const machineGpu = status?.machine?.gpu;
  const hwGpus = metrics?.hardware?.gpus;
  const hwGpu = Array.isArray(hwGpus) && typeof hwGpus[0] === "object" && hwGpus[0] !== null
    ? hwGpus[0]
    : undefined;
  return {
    usedMib: finiteNumber(machineGpu?.usedMib) ?? bytesToMib(hwGpu?.memoryUsedBytes),
    totalMib: finiteNumber(machineGpu?.totalMib) ?? bytesToMib(hwGpu?.memoryTotalBytes),
    tempC: finiteNumber(machineGpu?.temperatureCelsius) ?? finiteNumber(hwGpu?.temperatureCelsius),
    utilPct: finiteNumber(machineGpu?.utilizationPercent) ?? finiteNumber(hwGpu?.utilizationPercent),
  };
}

const VRAM_BAR_WIDTH = 10;

/** Progressive usage color: green under 60%, yellow under 85%, red above. */
function vramUsageColor(pct: number): string {
  if (pct < 60) return COLOR_GREEN;
  if (pct < 85) return COLOR_YELLOW;
  return COLOR_RED;
}

/**
 * Bar cells are rounded to the nearest cell (25% draws 3 of 10). The color
 * comes from the unrounded percentage so 59.6% stays green while it prints 60%.
 */
function formatVramBar(pct: number, colors: boolean): string {
  const clamped = Math.min(100, Math.max(0, pct));
  const filled = Math.min(
    VRAM_BAR_WIDTH,
    Math.max(0, Math.round((clamped / 100) * VRAM_BAR_WIDTH)),
  );
  const full = "█".repeat(filled);
  const empty = "░".repeat(VRAM_BAR_WIDTH - filled);
  if (!colors) return `[${full}${empty}]`;
  const fullPart = filled > 0 ? paint(full, vramUsageColor(clamped), true) : "";
  const emptyPart = filled < VRAM_BAR_WIDTH ? paint(empty, COLOR_DIM, true) : "";
  return `[${fullPart}${emptyPart}]`;
}

/**
 * Compact host RAM usage line from the console hardware snapshot (bytes).
 * Returns `undefined` when the figures are absent or invalid.
 */
function formatRamLine(
  extras: ServerStatusExtras,
  colors = false,
  width?: number,
): string | undefined {
  if (extras.metrics === undefined) return undefined;
  try {
    const hw = extras.metrics.hardware;
    const used = finiteNumber(hw?.ramUsedBytes);
    const total = finiteNumber(hw?.ramTotalBytes);
    if (used === undefined || used < 0 || total === undefined || total <= 0) {
      return undefined;
    }
    const shownPct = Math.max(0, Math.round((used / total) * 100));
    const line = clampPlain(
      `  RAM  ${formatBytesGib(used)}/${formatBytesGib(total)} GiB (${shownPct}%)`,
      width,
    );
    return paint(line, COLOR_DIM, colors);
  } catch {
    return undefined;
  }
}

/**
 * Builds the optional VRAM detail line for a server header from metrics.
 * Returns `undefined` when nothing can be shown; never throws on bad data.
 * Out-of-range values are treated as absent: reserve must be >= 0, temp must
 * lie within -100..200 °C and util within 0..100 %. When `width` cannot hold
 * the line, the plain text is truncated with an ellipsis.
 */
function formatVramLine(
  extras: ServerStatusExtras,
  colors = false,
  width?: number,
): string | undefined {
  const error = extras.metricsError;
  if (extras.metrics === undefined && extras.status === undefined) {
    if (typeof error === "string" && error.trim() !== "") {
      return clampPlain(`  VRAM unavailable (${sanitizeText(error)})`, width);
    }
    return undefined;
  }

  try {
    const plainParts: string[] = [];
    const coloredParts: string[] = [];
    const gpu = readGpuReading(extras.metrics, extras.status);
    const used = gpu.usedMib;
    const total = gpu.totalMib;
    if (used !== undefined && used >= 0 && total !== undefined && total > 0) {
      // The bar clamps to 0..100%, but the printed percentage and the color
      // stay truthful for 0% and for over-subscribed figures (> 100%).
      const rawPct = (used / total) * 100;
      const shownPct = Math.max(0, Math.round(rawPct));
      const suffix = ` ${shownPct}%`;
      plainParts.push(`${formatVramBar(rawPct, false)}${suffix}`);
      coloredParts.push(`${formatVramBar(rawPct, colors)}${suffix}`);
      const gib = `${formatGiB(used)}/${formatGiB(total)} GiB`;
      plainParts.push(gib);
      coloredParts.push(gib);
    }
    const reserve = readReserveMib(extras.metrics, extras.status);
    if (reserve !== undefined && reserve >= 0) {
      const text = `reserve ${reserve} MiB`;
      plainParts.push(text);
      coloredParts.push(text);
    }
    const temp = gpu.tempC;
    if (temp !== undefined && temp >= -100 && temp <= 200) {
      const text = `${temp}°C`;
      plainParts.push(text);
      coloredParts.push(text);
    }
    const util = gpu.utilPct;
    if (util !== undefined && util >= 0 && util <= 100) {
      const text = `${util}% util`;
      plainParts.push(text);
      coloredParts.push(text);
    }
    if (plainParts.length === 0) return undefined;
    const plainLine = `  VRAM ${plainParts.join(" · ")}`;
    if (width !== undefined && displayWidth(plainLine) > width) {
      return truncateToWidth(plainLine, width);
    }
    return `  VRAM ${coloredParts.join(" · ")}`;
  } catch {
    return undefined;
  }
}

export interface FormatServerListOptions {
  /** Emit ANSI colors for statuses and details (default: plain). */
  colors?: boolean;
  /**
   * Available columns for the rendered message. Lines longer than it are
   * shortened (id truncation, two-line rows, ellipsis) so nothing wraps.
   */
  width?: number;
  /** Currently selected model; its row gets the `▸ ` marker. */
  current?: CurrentModelRef;
}

/** Visible columns of the notification prefix `⬢ Basalt: `. */
const BRAND_PREFIX_COLUMNS = 10;

/** Below this many usable columns the layout falls back to terminal wrapping. */
const MIN_LAYOUT_COLUMNS = 20;

/**
 * Usable columns for the list layout: the terminal width minus the Basalt
 * notification prefix and a small frame margin, or `undefined` when stdout is
 * not a TTY, TERM is dumb, or the terminal is too narrow to lay out.
 */
export function terminalColumns(
  env: NodeJS.ProcessEnv = process.env,
  stream: { columns?: number; isTTY?: boolean } = process.stdout,
): number | undefined {
  if (env.TERM === "dumb") return undefined;
  if (stream.isTTY !== true) return undefined;
  const cols = stream.columns;
  if (typeof cols !== "number" || !Number.isFinite(cols)) return undefined;
  const available = Math.floor(cols) - BRAND_PREFIX_COLUMNS - 2;
  return available >= MIN_LAYOUT_COLUMNS ? available : undefined;
}

/** Validates a caller-supplied width: finite, positive, integer columns. */
function normalizeWidth(width: unknown): number | undefined {
  return typeof width === "number" && Number.isFinite(width) && width > 0
    ? Math.floor(width)
    : undefined;
}

/** ANSI SGR codes used by the aligned server list. */
const COLOR_BOLD = "1";
const COLOR_DIM = "2";
const COLOR_RED = "31";
const COLOR_GREEN = "32";
const COLOR_YELLOW = "33";
const COLOR_CYAN = "36";
const COLOR_GRAY = "90";

function paint(text: string, code: string | undefined, colors: boolean): string {
  if (!colors || !code) return text;
  return `\x1b[${code}m${text}\x1b[0m`;
}

/** ANSI color for a model state: loaded green, unloaded gray, loading yellow, asleep cyan. */
function modelStateColor(model: MappedBasaltModel): string {
  if (model.asleep) return COLOR_CYAN;
  switch (model.status) {
    case "loaded":
      return COLOR_GREEN;
    case "loading":
    case "starting":
      return COLOR_YELLOW;
    case "failed":
      return COLOR_RED;
    case "unloaded":
      return COLOR_GRAY;
    default:
      return COLOR_DIM;
  }
}

export function resolveUiMode(ctx: PiCommandContext): string | undefined {
  return ctx.mode ?? ctx.ui?.mode;
}

export function isTui(ctx: PiCommandContext): boolean {
  return ctx.hasUI !== false && resolveUiMode(ctx) === "tui";
}

export function isNonTui(ctx: PiCommandContext): boolean {
  const mode = resolveUiMode(ctx);
  return ctx.hasUI === false || (mode !== undefined && mode !== "tui");
}

/**
 * True when the current command context can render ANSI colors: the TUI on a
 * terminal with at least 16 colors and no NO_COLOR/dumb terminal request.
 */
export function formatColorsEnabled(
  ctx: PiCommandContext,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.NO_COLOR || env.TERM === "dumb") return false;
  return isTui(ctx) && process.stdout.isTTY
    ? (process.stdout.getColorDepth?.() ?? 0) >= 16
    : false;
}

const EFFORT_TOKENS: Record<string, string> = {
  max: "max",
  xhigh: "xh",
  high: "h",
  medium: "m",
  low: "l",
  minimal: "min",
  none: "off",
};

/**
 * Compact reasoning efforts for the aligned server list, e.g.
 * `efforts=[xh·h·l·off]`, so the column stays narrow. Details keep full names.
 */
export function formatEffortsCompact(model: MappedBasaltModel): string {
  if (!model.config.reasoning) return "no-reasoning";
  if (model.supportedEfforts.length === 0) return "reasoning";
  const tokens = model.supportedEfforts.map((effort) => {
    const key = effort.trim().toLowerCase();
    return EFFORT_TOKENS[key] ?? key;
  });
  return `efforts=[${tokens.join("·")}]`;
}

/** Modality tags for the aligned list: same tags as formatModalities, short off note. */
function formatListModalities(model: MappedBasaltModel): string {
  const tags = ["text"];
  if (model.hasImage) tags.push("img");
  if (model.hasVideo) tags.push("vid");
  const base = tags.join(",");
  if (model.hasVideo && !model.config.input.includes("video")) {
    return `${base} (off)`;
  }
  return base;
}

interface ListCell {
  text: string;
  /** Optional per-segment coloring; concatenated text must equal `text`. */
  segments?: Array<{ text: string; color?: string }>;
  padTo?: number;
  color?: string;
}

interface ListRow {
  model: MappedBasaltModel;
  icon: string;
  id: string;
  size: string;
  status: string;
  modalities: string;
  reasoning: string;
  extras: string[];
}

interface ColumnWidths {
  id: number;
  size: number;
  status: number;
  modalities: number;
  reasoning: number;
}

function renderCells(cells: ListCell[], colors: boolean, prefix = "  "): string {
  const rendered = cells.map((cell) => {
    const padding = cell.padTo !== undefined
      ? " ".repeat(Math.max(0, cell.padTo - displayWidth(cell.text)))
      : "";
    if (colors && cell.segments) {
      const painted = cell.segments
        .map((segment) => paint(segment.text, segment.color, true))
        .join("");
      return `${painted}${padding}`;
    }
    return `${paint(cell.text, cell.color, colors)}${padding}`;
  });
  return (prefix + rendered.join("  ")).replace(/\s+$/, "");
}

/** True for sleeping or unloaded models that should recede visually. */
function isInactiveModel(model: MappedBasaltModel): boolean {
  return model.asleep || model.status === "asleep" || model.status === "unloaded";
}

/** Dim color for an inactive row's text, or undefined for active states. */
function rowDimColor(model: MappedBasaltModel): string | undefined {
  if (!isInactiveModel(model)) return undefined;
  return model.asleep || model.status === "asleep" ? COLOR_DIM : COLOR_GRAY;
}

/** Icon color: the asleep crescent stays distinct even on a dimmed row. */
function rowIconColor(model: MappedBasaltModel): string {
  if (model.asleep || model.status === "asleep") return COLOR_CYAN;
  return modelStateColor(model);
}

/**
 * Icon + id cell: active rows color only the status icon and keep the model
 * id neutral; asleep rows keep the cyan icon over dimmed id text; unloaded
 * rows stay gray. Plain `text` always matches the segments' concatenation.
 */
function buildIconIdCell(row: ListRow, idText: string, padTo: number): ListCell {
  const text = idText.length > 0 ? `${row.icon} ${idText}` : row.icon;
  const dim = rowDimColor(row.model);
  if (dim === COLOR_DIM) {
    const segments = idText.length > 0
      ? [
          { text: row.icon, color: rowIconColor(row.model) },
          { text: ` ${idText}`, color: dim },
        ]
      : [{ text: row.icon, color: rowIconColor(row.model) }];
    return { text, padTo, segments };
  }
  if (dim === COLOR_GRAY) {
    return { text, padTo, color: dim };
  }
  const segments = idText.length > 0
    ? [
        { text: row.icon, color: rowIconColor(row.model) },
        { text: ` ${idText}` },
      ]
    : [{ text: row.icon, color: rowIconColor(row.model) }];
  return { text, padTo, segments };
}

function modelExtras(model: MappedBasaltModel): string[] {
  const extras: string[] = [];
  if (model.parent) {
    extras.push(`parent=${model.parent}`);
  }
  if (
    typeof model.raw.running === "number" ||
    typeof model.raw.queued === "number"
  ) {
    extras.push(`run=${model.raw.running ?? 0} queue=${model.raw.queued ?? 0}`);
  }
  const parkedMib = finiteNumber(model.raw.parkedMib);
  // Zero parked memory is not worth reporting.
  if (parkedMib !== undefined && parkedMib > 0) {
    extras.push(`parked=${parkedMib}MiB`);
  }
  return extras;
}

function toListRow(model: MappedBasaltModel): ListRow {
  return {
    model,
    icon: formatStatusIcon(model),
    id: sanitizeText(model.config.id),
    size: `${formatContextLabel(model.config.contextWindow)}/${formatContextLabel(model.config.maxTokens)}`,
    status: sanitizeText(formatModelStatusLabel(model)),
    modalities: formatListModalities(model),
    reasoning: sanitizeText(formatEffortsCompact(model)),
    extras: modelExtras(model).map((extra) => sanitizeText(extra)),
  };
}

/** Clamps a plain (uncolored) line to the width budget, appending an ellipsis. */
function clampPlain(line: string, width?: number): string {
  return width !== undefined && displayWidth(line) > width
    ? truncateToWidth(line, width)
    : line;
}

function buildModelCells(row: ListRow, widths: ColumnWidths): ListCell[] {
  const stateColor = modelStateColor(row.model);
  const dim = rowDimColor(row.model);
  const idText = truncateToWidth(row.id, widths.id);
  const cells: ListCell[] = [
    // Trim the separator when the id is empty so no space hides inside the
    // colored cell and the trailing-space trim still applies.
    buildIconIdCell(row, idText, widths.id + 2),
    { text: row.size, padTo: widths.size, color: dim },
    { text: row.status, padTo: widths.status, color: dim ?? stateColor },
    { text: row.modalities, padTo: widths.modalities, color: dim },
    { text: row.reasoning, padTo: widths.reasoning, color: dim },
  ];
  if (row.extras.length > 0) {
    cells.push({ text: row.extras.join("  "), color: dim ?? COLOR_DIM });
  }
  return cells;
}

type InlineColumn = "size" | "status" | "modalities";

interface TwoLinePlan {
  idWidth: number;
  inline: InlineColumn[];
}

/**
 * Picks how many core columns still fit beside the id on the first line of a
 * two-line row, degrading from modalities down to the id alone.
 */
function planTwoLine(width: number, widths: ColumnWidths): TwoLinePlan {
  const candidates: InlineColumn[][] = [
    ["size", "status", "modalities"],
    ["size", "status"],
    ["size"],
    [],
  ];
  for (const inline of candidates) {
    // "  " + icon + " " + id + per inline column ("  " + value).
    const fixed = 4 + inline.reduce((sum, key) => sum + 2 + widths[key], 0);
    const allowed = width - fixed;
    if (inline.length === 0) {
      return { idWidth: Math.max(1, Math.min(widths.id, allowed)), inline };
    }
    if (allowed >= 4) {
      return { idWidth: Math.min(widths.id, allowed), inline };
    }
  }
  return { idWidth: 1, inline: [] };
}

/**
 * Two-line row for narrow terminals: core columns stay aligned on the first
 * line with a truncated id, everything else moves to an indented continuation
 * line. Both lines are clamped so neither wraps.
 */
function renderTwoLineRow(
  row: ListRow,
  plan: TwoLinePlan,
  widths: ColumnWidths,
  colors: boolean,
  active = false,
  width?: number,
): string[] {
  const stateColor = modelStateColor(row.model);
  const dim = rowDimColor(row.model);
  const prefix = active ? ACTIVE_MARKER : "  ";
  const idText = truncateToWidth(row.id, plan.idWidth);
  const cells: ListCell[] = [
    buildIconIdCell(row, idText, plan.idWidth + 2),
  ];
  for (const key of plan.inline) {
    if (key === "size") {
      cells.push({ text: row.size, padTo: widths.size, color: dim });
    } else if (key === "status") {
      cells.push({ text: row.status, padTo: widths.status, color: dim ?? stateColor });
    } else {
      cells.push({ text: row.modalities, padTo: widths.modalities, color: dim });
    }
  }
  const plainLine1 = renderCells(cells, false, prefix);
  const out = [
    displayWidth(plainLine1) > (width ?? Infinity)
      ? truncateToWidth(plainLine1, width ?? 0)
      : renderCells(cells, colors, prefix),
  ];

  const leftover = (["size", "status", "modalities"] as InlineColumn[])
    .filter((key) => !plan.inline.includes(key));
  const valueOf = (key: InlineColumn): string =>
    key === "size" ? row.size : key === "status" ? row.status : row.modalities;
  const plainParts = leftover.map(valueOf);
  if (row.reasoning !== "no-reasoning") {
    plainParts.push(row.reasoning);
  }
  const extrasText = row.extras.join("  ");
  if (extrasText.length > 0) {
    plainParts.push(extrasText);
  }
  if (plainParts.length > 0) {
    const plainLine2 = `    ${plainParts.join("  ")}`.replace(/\s+$/, "");
    if (width !== undefined && displayWidth(plainLine2) > width) {
      out.push(truncateToWidth(plainLine2, width));
    } else {
      const coloredParts = leftover.map((key) =>
        key === "status"
          ? paint(row.status, dim ?? stateColor, colors)
          : paint(valueOf(key), dim, colors)
      );
      if (row.reasoning !== "no-reasoning") {
        coloredParts.push(paint(row.reasoning, dim, colors));
      }
      if (extrasText.length > 0) {
        coloredParts.push(paint(extrasText, dim ?? COLOR_DIM, colors));
      }
      out.push(`    ${coloredParts.join("  ")}`.replace(/\s+$/, ""));
    }
  }
  return out;
}

export function formatServerList(
  state: BasaltRuntimeState,
  statusExtras?: Map<string, ServerStatusExtras>,
  options?: FormatServerListOptions,
): string {
  const colors = options?.colors === true;
  const width = normalizeWidth(options?.width);
  const current = options?.current;
  if (state.results.size === 0) {
    return clampPlain(
      "No Basalt servers configured. Run /basalt add or set BASALT_URL to get started.",
      width,
    );
  }

  const sections: string[] = [];

  for (const result of state.results.values()) {
    const serverName = sanitizeText(result.server.name);
    const providerId = sanitizeText(formatProviderId(serverName));
    const idLabel =
      serverName !== providerId
        ? `[${providerId}] (${serverName})`
        : `[${providerId}]`;
    const statusText = result.ok
      ? "ok"
      : `error: ${formatSyncProblem(result)}`;
    const api = sanitizeText(result.server.api ?? DEFAULT_API_PROTOCOL) || DEFAULT_API_PROTOCOL;
    const safeUrl = formatSafeBaseUrl(result.server.baseUrl);
    // Defensive: suppress credentialed/invalid URLs and handle missing ones.
    const baseUrl = safeUrl ||
      (typeof result.server.baseUrl === "string" && result.server.baseUrl.trim().length > 0
        ? "(invalid URL)"
        : "(missing URL)");

    const headerPlain = `${idLabel} ${baseUrl} — ${statusText} (${result.latencyMs}ms, api=${api})`;
    const lines = [
      width !== undefined && displayWidth(headerPlain) > width
        ? truncateToWidth(headerPlain, width)
        : `${paint(idLabel, COLOR_BOLD, colors)} ${baseUrl} — ${paint(statusText, result.ok ? COLOR_GREEN : COLOR_RED, colors)} (${result.latencyMs}ms, api=${api})`,
    ];

    const serverExtras = statusExtras?.get(result.server.name);
    if (serverExtras !== undefined) {
      const vramLine = formatVramLine(serverExtras, colors, width);
      if (vramLine !== undefined) {
        lines.push(vramLine);
      }
      const ramLine = formatRamLine(serverExtras, colors, width);
      if (ramLine !== undefined) {
        lines.push(ramLine);
      }
    }

    // Precompute aligned column widths from plain display widths so ANSI
    // colors and wide characters never affect padding. State ordering matches
    // Pi's /model selector while preserving server order within a state.
    const rows = [...result.models].sort(compareModelsByState).map(toListRow);
    const widths: ColumnWidths = {
      id: widthOf(rows.map((row) => row.id)),
      size: widthOf(rows.map((row) => row.size)),
      status: widthOf(rows.map((row) => row.status)),
      modalities: widthOf(rows.map((row) => row.modalities)),
      reasoning: widthOf(rows.map((row) => row.reasoning)),
    };

    // Wide terminals keep one aligned line per model. Narrower ones cap the
    // id column so base columns fit, still trying one line per row; a row
    // whose own extras do not fit falls back to the two-line layout alone.
    // Only when even a short id cannot fit beside the base columns does the
    // whole block switch to the two-line plan.
    const singleWidths: ColumnWidths = { ...widths };
    let blockPlan: TwoLinePlan | undefined;
    if (width !== undefined) {
      const singleBase = width - (
        widths.size + widths.status + widths.modalities + widths.reasoning + 12
      );
      if (singleBase >= 12) {
        singleWidths.id = Math.min(widths.id, singleBase);
      } else {
        blockPlan = planTwoLine(width, widths);
      }
    }

    for (const row of rows) {
      const active = isActiveModel(result.server.name, row.model, current);
      if (blockPlan !== undefined) {
        lines.push(...renderTwoLineRow(row, blockPlan, widths, colors, active, width));
        continue;
      }
      const cells = buildModelCells(row, singleWidths);
      const prefix = active ? ACTIVE_MARKER : "  ";
      const plain = renderCells(cells, false, prefix);
      if (width !== undefined && displayWidth(plain) > width) {
        const plan = planTwoLine(width, widths);
        lines.push(...renderTwoLineRow(row, plan, widths, colors, active, width));
      } else {
        lines.push(renderCells(cells, colors, prefix));
      }
    }

    if (result.skippedFailed.length > 0) {
      lines.push(clampPlain("  skipped (failed):", width));
      for (const row of result.skippedFailed) {
        const skippedId = sanitizeText(row.id);
        const error = row.stateError ? ` (${sanitizeText(row.stateError)})` : "";
        const plainLine = `  ✕ ${skippedId}${error}`;
        if (width !== undefined && displayWidth(plainLine) > width) {
          lines.push(truncateToWidth(plainLine, width));
        } else {
          lines.push(`  ${paint("✕", COLOR_RED, colors)} ${skippedId}${error}`);
        }
      }
    }

    if (result.hasStarting) {
      const plainHint = "  hint: model(s) starting; run /basalt refresh when ready.";
      lines.push(
        width !== undefined && displayWidth(plainHint) > width
          ? truncateToWidth(plainHint, width)
          : paint(plainHint, COLOR_YELLOW, colors),
      );
    }

    sections.push(lines.join("\n"));
  }

  return sections.join("\n\n");
}

export interface FormatCatalogOptions {
  /** Emit ANSI colors for the status icons and server label (default: plain). */
  colors?: boolean;
  /** Available columns; long ids are truncated so rows never wrap. */
  width?: number;
  /** Currently selected model; its row gets the `▸ ` marker. */
  current?: CurrentModelRef;
}

/** Modality tags for the compact catalog: text, img, vid without off notes. */
function formatCatalogModalities(model: MappedBasaltModel): string {
  const tags = ["text"];
  if (model.hasImage) tags.push("img");
  if (model.hasVideo) tags.push("vid");
  return tags.join(",");
}

/**
 * Compact model catalog for `/basalt list`: one header per server with its
 * model count, then aligned rows of icon, id, context/output and modalities.
 * No network calls, no latency, reasoning or extras.
 */
export function formatModelCatalog(
  state: BasaltRuntimeState,
  options?: FormatCatalogOptions,
): string {
  const colors = options?.colors === true;
  const width = normalizeWidth(options?.width);
  const current = options?.current;
  if (state.results.size === 0) {
    return clampPlain(
      "No Basalt servers configured. Run /basalt add or set BASALT_URL to get started.",
      width,
    );
  }

  const sections: string[] = [];

  for (const result of state.results.values()) {
    const serverName = sanitizeText(result.server.name);
    const providerId = sanitizeText(formatProviderId(serverName));
    const idLabel =
      serverName !== providerId
        ? `[${providerId}] (${serverName})`
        : `[${providerId}]`;
    const count = result.models.length;
    const summary = result.ok
      ? `${count} ${count === 1 ? "model" : "models"}`
      : `error: ${formatSyncProblem(result)}`;
    const headerPlain = `${idLabel} · ${summary}`;
    const lines = [
      width !== undefined && displayWidth(headerPlain) > width
        ? truncateToWidth(headerPlain, width)
        : `${paint(idLabel, COLOR_BOLD, colors)} · ${paint(summary, result.ok ? undefined : COLOR_RED, colors)}`,
    ];

    const rows = [...result.models].sort(compareModelsByState).map((model) => ({
      model,
      icon: formatStatusIcon(model),
      id: sanitizeText(model.config.id),
      size: `${formatContextLabel(model.config.contextWindow)}/${formatContextLabel(model.config.maxTokens)}`,
      modalities: formatCatalogModalities(model),
    }));
    const sizeWidth = widthOf(rows.map((row) => row.size));
    const modalitiesWidth = widthOf(rows.map((row) => row.modalities));
    let idWidth = widthOf(rows.map((row) => row.id));
    if (width !== undefined) {
      // "  " + icon + " " + id + "  " + size + "  " + modalities.
      const allowed = width - (8 + sizeWidth + modalitiesWidth);
      if (allowed < idWidth) {
        idWidth = Math.max(1, allowed);
      }
    }

    for (const row of rows) {
      const active = isActiveModel(result.server.name, row.model, current);
      const prefix = active ? ACTIVE_MARKER : "  ";
      const id = padEndColumns(truncateToWidth(row.id, idWidth), idWidth);
      const size = padStartColumns(row.size, sizeWidth);
      const plainLine = `${prefix}${row.icon} ${id}  ${size}  ${row.modalities}`.replace(/\s+$/, "");
      if (width !== undefined && displayWidth(plainLine) > width) {
        lines.push(truncateToWidth(plainLine, width));
      } else {
        const icon = paint(row.icon, rowIconColor(row.model), colors);
        const dim = rowDimColor(row.model);
        if (dim !== undefined && colors) {
          lines.push(
            `${prefix}${icon} ${paint(id, dim, colors)}  ${paint(size, dim, colors)}  ${paint(row.modalities, dim, colors)}`.replace(/\s+$/, ""),
          );
        } else {
          lines.push(`${prefix}${icon} ${id}  ${size}  ${row.modalities}`.replace(/\s+$/, ""));
        }
      }
    }

    sections.push(lines.join("\n"));
  }

  return sections.join("\n\n");
}

export function notificationMarker(env: NodeJS.ProcessEnv, colors: number): string {
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG;
  if (env.TERM === "dumb" || (locale && !/utf-?8/i.test(locale))) return "*";
  if (env.NO_COLOR || colors < 16) return "⬢";
  const orange = colors >= 256 ? "38;5;208" : "33";
  return `\x1b[${orange}m⬢\x1b[39m`;
}

function brand(ctx: PiCommandContext): string {
  const depth = process.stdout.getColorDepth?.();
  const colors = isTui(ctx) && process.stdout.isTTY && typeof depth === "number"
    ? 2 ** depth
    : 0;
  return `${notificationMarker(process.env, colors)} Basalt`;
}

export function menuTitle(ctx: PiCommandContext, state: BasaltRuntimeState): string {
  const servers = [...state.results.values()];
  const title = brand(ctx);
  if (!servers.length) return `${title} · No servers configured`;
  const online = servers.filter((result) => result.ok);
  const scope = servers.length === 1
    ? sanitizeText(servers[0].server.name)
    : `${online.length}/${servers.length} servers online`;
  if (!online.length) {
    return servers.length === 1 ? `${title} · ${scope} · ${formatSyncProblem(servers[0])}` : `${title} · ${scope}`;
  }
  const models = online.flatMap((result) => result.models);
  const ready = models.filter((model) => model.status === "loaded" && !model.asleep);
  const summary = models.length ? `${ready.length}/${models.length} models ready` : "No models";
  return `${title} · ${scope} · ${summary}`;
}

export function notify(
  ctx: PiCommandContext,
  message: string,
  level: "info" | "warning" | "error",
): void {
  ctx.ui.notify(`${brand(ctx)}: ${message}`, level);
}
