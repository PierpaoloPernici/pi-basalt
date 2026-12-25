import {
  DEFAULT_API_PROTOCOL,
  formatContextLabel,
  formatProviderId,
} from "./mapper.ts";
import type {
  BasaltRuntimeState,
  BasaltServerConfig,
  MappedBasaltModel,
} from "./types.ts";

export interface ModelEntry {
  server: BasaltServerConfig;
  model: MappedBasaltModel;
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

export function formatServerList(state: BasaltRuntimeState): string {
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
      : `error: ${result.error ?? "unknown error"}`;
    const api = result.server.api ?? DEFAULT_API_PROTOCOL;

    const lines = [
      `${idLabel} ${result.server.baseUrl} — ${statusText} (${result.latencyMs}ms, api=${api})`,
    ];

    for (const model of result.models) {
      const icon = formatStatusIcon(model);
      const size = `${formatContextLabel(model.config.contextWindow)}/${formatContextLabel(model.config.maxTokens)}`;
      const statusPart =
        model.asleep || model.status !== "loaded"
          ? `  ${formatModelStatusLabel(model)}`
          : "";
      const reasoning = formatReasoningSummary(model);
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
      const extrasPart = extras.length > 0 ? `  ${extras.join("  ")}` : "";

      lines.push(
        `  ${icon} ${model.config.id}  ${size}${statusPart}  ${formatModalities(model)}  ${reasoning}${extrasPart}`,
      );
    }

    if (result.skippedFailed.length > 0) {
      lines.push("  skipped (failed):");
      for (const row of result.skippedFailed) {
        lines.push(
          `  ✕ ${row.id}${row.status?.error ? ` (${row.status.error})` : ""}`,
        );
      }
    }

    if (result.hasStarting) {
      lines.push("  hint: model(s) starting; run /basalt refresh when ready.");
    }

    sections.push(lines.join("\n"));
  }

  return sections.join("\n\n");
}
