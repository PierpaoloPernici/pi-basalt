import {
  DEFAULT_API_PROTOCOL,
  formatContextLabel,
  formatProviderId,
} from "./mapper.ts";
import type {
  BasaltMetricsResponse,
  BasaltRuntimeState,
  BasaltServerConfig,
  MappedBasaltModel,
  PiCommandContext,
  ServerSyncResult,
} from "./types.ts";

export interface ModelEntry {
  server: BasaltServerConfig;
  model: MappedBasaltModel;
}

export interface ServerStatusExtras {
  metrics?: BasaltMetricsResponse;
  metricsError?: string;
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
  const base = tags.join(",");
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
  const providerId = formatProviderId(serverName);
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
    meta.push(model.status || "unknown");
  }
  return `${icon} ${model.config.id}  [${meta.join(" · ")}]`;
}

function formatReasoningSummary(model: MappedBasaltModel): string {
  if (model.config.reasoning && model.supportedEfforts.length > 0) {
    return `efforts=[${model.supportedEfforts.join(",")}]`;
  }
  return "no-reasoning";
}

export function formatModelDetails(
  server: BasaltServerConfig,
  model: MappedBasaltModel,
): string {
  const reasoningBase = formatReasoningSummary(model);
  const reasoningLine =
    model.config.reasoning &&
    model.supportedEfforts.length > 0 &&
    model.defaultEffort
      ? `${reasoningBase} (default: ${model.defaultEffort})`
      : reasoningBase;

  const lines = [
    `Model: ${model.config.id}`,
    `Provider: ${formatProviderId(server.name)}`,
    `Server: ${server.name} (${server.baseUrl})`,
    `Status: ${formatStatusIcon(model)} ${formatModelStatusLabel(model)}`,
    `Context: ${formatContextLabel(model.config.contextWindow)} (${model.config.contextWindow}) / Max output: ${formatContextLabel(model.config.maxTokens)} (${model.config.maxTokens})`,
    `Modalities: ${formatModalities(model)}`,
    `Reasoning: ${reasoningLine}`,
  ];

  if (model.parent) {
    lines.push(`Parent: ${model.parent}`);
  }

  if (
    typeof model.raw.running === "number" ||
    typeof model.raw.queued === "number"
  ) {
    lines.push(
      `Queue: running=${model.raw.running ?? 0} queued=${model.raw.queued ?? 0}`,
    );
  }

  return lines.join("\n");
}

function getActionRank(
  model: MappedBasaltModel,
  action: "load" | "unload" | "use",
): number {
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
  action: "load" | "unload" | "use",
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

function syncProblem(result: ServerSyncResult): string {
  switch (result.errorCode) {
    case "network": return "unreachable";
    case "timeout": return `request timed out after ${result.server.timeoutMs ?? 5000} ms`;
    case "auth": return "authentication failed";
    default: return result.error ?? "unknown error";
  }
}

export function formatSyncFailure(result: ServerSyncResult): string {
  const { name, baseUrl } = result.server;
  const host = URL.canParse(baseUrl) ? ` (${new URL(baseUrl).host})` : "";
  if (result.errorCode === "network") {
    return `${name} is unreachable${host}. Run /basalt refresh when the server is back online.`;
  }
  const hint = result.errorCode === "auth"
    ? "Check the API key and permissions, then run /basalt refresh."
    : "Run /basalt refresh to retry.";
  return `${name}${host}: ${syncProblem(result)}. ${hint}`;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function formatGiB(mib: number): string {
  return (mib / 1024).toFixed(1);
}

// Reads the GPU memory reserve from tolerant metrics.vram shapes
// (reserve_mib / reserve at the top level, or applied.reserve_mib).
function readReserveMib(metrics: BasaltMetricsResponse): number | undefined {
  const vram = metrics.vram;
  if (typeof vram !== "object" || vram === null) return undefined;
  const vramRecord = vram as Record<string, unknown>;
  const applied =
    typeof vramRecord.applied === "object" && vramRecord.applied !== null
      ? (vramRecord.applied as Record<string, unknown>)
      : undefined;
  const candidates = [vramRecord.reserve_mib, vramRecord.reserve, applied?.reserve_mib];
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
 * Reads GPU usage from either metrics shape: the compact `machine.gpu` block
 * (MiB and percent) or the console `hardware.gpus[]` snapshot (bytes and
 * percent). Missing fields fall back to the other shape when available.
 */
function readGpuReading(metrics: BasaltMetricsResponse): GpuReading {
  const machineGpu = metrics.machine?.gpu;
  const hwGpus = metrics.hardware?.gpus;
  const hwGpu = Array.isArray(hwGpus) && typeof hwGpus[0] === "object" && hwGpus[0] !== null
    ? hwGpus[0]
    : undefined;
  return {
    usedMib: finiteNumber(machineGpu?.used_mib) ?? bytesToMib(hwGpu?.mem_used),
    totalMib: finiteNumber(machineGpu?.total_mib) ?? bytesToMib(hwGpu?.mem_total),
    tempC: finiteNumber(machineGpu?.temp_c) ?? finiteNumber(hwGpu?.temp),
    utilPct: finiteNumber(machineGpu?.util_pct) ?? finiteNumber(hwGpu?.util),
  };
}

/**
 * Builds the optional VRAM detail line for a server header from metrics.
 * Returns `undefined` when nothing can be shown; never throws on bad data.
 * Out-of-range values are treated as absent: reserve must be >= 0, temp must
 * lie within -100..200 °C and util within 0..100 %.
 */
function formatVramLine(extras: ServerStatusExtras): string | undefined {
  const error = extras.metricsError;
  if (typeof error === "string" && error.trim() !== "") {
    return `  VRAM unavailable (${error})`;
  }
  if (extras.metrics === undefined) return undefined;

  try {
    const parts: string[] = [];
    const gpu = readGpuReading(extras.metrics);
    const used = gpu.usedMib;
    const total = gpu.totalMib;
    if (used !== undefined && used > 0 && total !== undefined && total > 0) {
      parts.push(`${formatGiB(used)}/${formatGiB(total)} GiB`);
    }
    const reserve = readReserveMib(extras.metrics);
    if (reserve !== undefined && reserve >= 0) {
      parts.push(`reserve ${reserve} MiB`);
    }
    const temp = gpu.tempC;
    if (temp !== undefined && temp >= -100 && temp <= 200) {
      parts.push(`${temp}°C`);
    }
    const util = gpu.utilPct;
    if (util !== undefined && util >= 0 && util <= 100) {
      parts.push(`${util}% util`);
    }
    if (parts.length === 0) return undefined;
    return `  VRAM ${parts.join(" · ")}`;
  } catch {
    return undefined;
  }
}

export interface FormatServerListOptions {
  /** Emit ANSI colors for statuses and details (default: plain). */
  colors?: boolean;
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

/**
 * True when the current command context can render ANSI colors: the TUI on a
 * terminal with at least 16 colors and no NO_COLOR/dumb terminal request.
 */
export function formatColorsEnabled(
  ctx: PiCommandContext,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.NO_COLOR || env.TERM === "dumb") return false;
  return ctx.mode === "tui" && process.stdout.isTTY
    ? process.stdout.getColorDepth() >= 16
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
  if (model.config.reasoning && model.supportedEfforts.length > 0) {
    const tokens = model.supportedEfforts.map((effort) => {
      const key = effort.trim().toLowerCase();
      return EFFORT_TOKENS[key] ?? key;
    });
    return `efforts=[${tokens.join("·")}]`;
  }
  return "no-reasoning";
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
  padTo?: number;
  color?: string;
  plain?: boolean;
}

function renderCells(cells: ListCell[], colors: boolean): string {
  const rendered = cells.map((cell) => {
    const padding = cell.padTo !== undefined && cell.padTo > cell.text.length
      ? " ".repeat(cell.padTo - cell.text.length)
      : "";
    const text = cell.plain ? cell.text : paint(cell.text, cell.color, colors);
    return `${text}${padding}`;
  });
  return ("  " + rendered.join("  ")).replace(/\s+$/, "");
}

function buildModelCells(
  model: MappedBasaltModel,
  widths: { id: number; size: number; status: number; modalities: number; reasoning: number },
): ListCell[] {
  const icon = formatStatusIcon(model);
  const size = `${formatContextLabel(model.config.contextWindow)}/${formatContextLabel(model.config.maxTokens)}`;
  const statusLabel = model.asleep || model.status !== "loaded"
    ? formatModelStatusLabel(model)
    : "";
  const extras: string[] = [];
  if (model.parent) {
    extras.push(`parent=${model.parent}`);
  }
  if (
    typeof model.raw.running === "number" ||
    typeof model.raw.queued === "number"
  ) {
    extras.push(
      `run=${model.raw.running ?? 0} queue=${model.raw.queued ?? 0}`,
    );
  }
  const parkedMib = finiteNumber(model.raw.parked_mib);
  // Zero parked memory is not worth reporting.
  if (parkedMib !== undefined && parkedMib > 0) {
    extras.push(`parked=${parkedMib}MiB`);
  }
  const stateColor = modelStateColor(model);
  const cells: ListCell[] = [
    { text: `${icon} ${model.config.id}`, padTo: widths.id + 2, plain: false, color: stateColor },
    { text: size, padTo: widths.size },
  ];
  if (widths.status > 0) {
    cells.push({ text: statusLabel, padTo: widths.status, color: stateColor });
  }
  cells.push(
    { text: formatListModalities(model), padTo: widths.modalities },
    { text: formatEffortsCompact(model), padTo: widths.reasoning },
  );
  if (extras.length > 0) {
    cells.push({ text: extras.join("  "), color: COLOR_DIM });
  }
  return cells;
}

export function formatServerList(
  state: BasaltRuntimeState,
  statusExtras?: Map<string, ServerStatusExtras>,
  options?: FormatServerListOptions,
): string {
  const colors = options?.colors === true;
  if (state.results.size === 0) {
    return "No Basalt servers configured. Run /basalt add or set BASALT_URL to get started.";
  }

  const sections: string[] = [];

  for (const result of state.results.values()) {
    const providerId = formatProviderId(result.server.name);
    const idLabel =
      result.server.name !== providerId
        ? `[${providerId}] (${result.server.name})`
        : `[${providerId}]`;
    const statusText = result.ok
      ? "ok"
      : `error: ${syncProblem(result)}`;
    const api = result.server.api ?? DEFAULT_API_PROTOCOL;

    const lines = [
      `${paint(idLabel, COLOR_BOLD, colors)} ${result.server.baseUrl} — ${paint(statusText, result.ok ? COLOR_GREEN : COLOR_RED, colors)} (${result.latencyMs}ms, api=${api})`,
    ];

    const serverExtras = statusExtras?.get(result.server.name);
    if (serverExtras !== undefined) {
      const vramLine = formatVramLine(serverExtras);
      if (vramLine !== undefined) {
        lines.push(vramLine);
      }
    }

    // Precompute aligned column widths from the plain values so ANSI colors
    // never affect padding.
    const rows = result.models.map((model) => ({
      model,
      icon: formatStatusIcon(model),
      size: `${formatContextLabel(model.config.contextWindow)}/${formatContextLabel(model.config.maxTokens)}`,
      status: model.asleep || model.status !== "loaded"
        ? formatModelStatusLabel(model)
        : "",
      modalities: formatListModalities(model),
      reasoning: formatEffortsCompact(model),
    }));
    const widthOf = (values: string[]): number =>
      values.reduce((max, value) => Math.max(max, value.length), 0);
    const widths = {
      id: widthOf(rows.map((row) => row.model.config.id)),
      size: widthOf(rows.map((row) => row.size)),
      status: widthOf(rows.map((row) => row.status)),
      modalities: widthOf(rows.map((row) => row.modalities)),
      reasoning: widthOf(rows.map((row) => row.reasoning)),
    };

    for (const row of rows) {
      lines.push(renderCells(buildModelCells(row.model, widths), colors));
    }

    if (result.skippedFailed.length > 0) {
      lines.push("  skipped (failed):");
      for (const row of result.skippedFailed) {
        const error = row.status?.error ? ` (${row.status.error})` : "";
        lines.push(`  ${paint("✕", COLOR_RED, colors)} ${row.id}${error}`);
      }
    }

    if (result.hasStarting) {
      lines.push(
        paint(
          "  hint: model(s) starting; run /basalt refresh when ready.",
          COLOR_YELLOW,
          colors,
        ),
      );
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
  const colors = ctx.mode === "tui" && process.stdout.isTTY
    ? 2 ** process.stdout.getColorDepth()
    : 0;
  return `${notificationMarker(process.env, colors)} Basalt`;
}

export function menuTitle(ctx: PiCommandContext, state: BasaltRuntimeState): string {
  const servers = [...state.results.values()];
  const title = brand(ctx);
  if (!servers.length) return `${title} · No servers configured`;
  const online = servers.filter((result) => result.ok);
  const scope = servers.length === 1
    ? servers[0].server.name
    : `${online.length}/${servers.length} servers online`;
  if (!online.length) {
    return servers.length === 1 ? `${title} · ${scope} · ${syncProblem(servers[0])}` : `${title} · ${scope}`;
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
