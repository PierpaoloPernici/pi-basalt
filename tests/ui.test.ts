import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  BasaltMetricsResponse,
  BasaltRuntimeState,
  BasaltServerConfig,
  BasaltStatus,
  MappedBasaltModel,
  PiCommandContext,
  ServerSyncResult,
} from "../src/types.ts";
import type { ModelEntry, ServerStatusExtras } from "../src/ui.ts";
import {
  displayWidth,
  formatEffortsCompact,
  formatModalities,
  formatModelCatalog,
  formatSyncFailure,
  isNonTui,
  isTui,
  menuTitle,
  notificationMarker,
  notify,
  formatModelDetails,
  formatModelPickerRow,
  formatModelStatusLabel,
  formatServerList,
  formatStatusIcon,
  sortModelsForAction,
  terminalColumns,
} from "../src/ui.ts";
import { makeBasaltModel } from "./helpers/basalt-model.ts";

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeServer(overrides: Partial<BasaltServerConfig> = {}): BasaltServerConfig {
  return {
    name: "gpu",
    baseUrl: "http://127.0.0.1:8080",
    apiKey: "super-secret-api-key-12345",
    ...overrides,
  };
}

function makeModel(overrides: Partial<MappedBasaltModel> = {}): MappedBasaltModel {
  const id = overrides.config?.id ?? overrides.raw?.id ?? "qwen-7b";
  return {
    raw: overrides.raw ?? makeBasaltModel({ id }),
    config: {
      id,
      name: "Basalt · 32K",
      type: "chat",
      api: "openai-completions",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32768,
      maxTokens: 16384,
      ...overrides.config,
    },
    hasVideo: overrides.hasVideo ?? false,
    hasImage: overrides.hasImage ?? false,
    supportedEfforts: overrides.supportedEfforts ?? [],
    defaultEffort: overrides.defaultEffort ?? null,
    status: overrides.status ?? "loaded",
    statusError: overrides.statusError,
    asleep: overrides.asleep ?? false,
    parent: overrides.parent,
  };
}

function makeState(results: ServerSyncResult[]): BasaltRuntimeState {
  const map = new Map<string, ServerSyncResult>();
  for (const r of results) {
    map.set(r.server.name, r);
  }
  return {
    results: map,
    registeredProviders: new Set(),
  };
}

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends readonly (infer U)[]
    ? readonly DeepPartial<U>[]
    : T[K] extends object | null
      ? DeepPartial<Exclude<T[K], null>> | null
      : T[K];
};

function makeMetrics(overrides: DeepPartial<BasaltMetricsResponse> = {}): BasaltMetricsResponse {
  const live = overrides.live;
  const hw = overrides.hardware;
  const hwStatic = overrides.hardwareStatic;
  const engine = overrides.engine;
  return {
    observedAt: overrides.observedAt ?? "2027-01-01T00:00:00.000Z",
    engine: engine
      ? {
          model: engine.model ?? null,
          maxContext: engine.maxContext ?? null,
          version: engine.version ?? null,
          commit: engine.commit ?? null,
          kv: engine.kv ?? null,
          gpus: engine.gpus ?? null,
          expertSlots: engine.expertSlots ?? null,
          expertTotal: engine.expertTotal ?? null,
          spill: engine.spill
            ? {
                experts: engine.spill.experts ?? null,
                total: engine.spill.total ?? null,
                bytes: engine.spill.bytes ?? null,
              }
            : null,
          ramExpertsMib: engine.ramExpertsMib ?? null,
          residentBudgetRequestedBytes: engine.residentBudgetRequestedBytes ?? null,
          vramFreeMib: engine.vramFreeMib ?? null,
          vramElastic: engine.vramElastic ?? null,
          vram: engine.vram
            ? {
                reserveMib: engine.vram.reserveMib ?? null,
                freeMib: engine.vram.freeMib ?? null,
                expertSlots: engine.vram.expertSlots ?? null,
                expertCacheMib: engine.vram.expertCacheMib ?? null,
                expertCacheFullMib: engine.vram.expertCacheFullMib ?? null,
              }
            : null,
        }
      : null,
    live: live
      ? {
          state: live.state ?? null,
          promptTokens: live.promptTokens ?? null,
          generated: live.generated ?? null,
          elapsedSeconds: live.elapsedSeconds ?? null,
          tokensPerSecond: live.tokensPerSecond ?? null,
          phase: live.phase ?? null,
          prefillTokensPerSecondMean: live.prefillTokensPerSecondMean ?? null,
          load: live.load
            ? {
                kind: live.load.kind ?? null,
                percent: live.load.percent ?? null,
                gib: live.load.gib ?? null,
              }
            : null,
          queued: live.queued ?? null,
          slots: live.slots
            ? {
                total: live.slots.total ?? null,
                active: live.slots.active ?? null,
                queueDepth: live.slots.queueDepth ?? null,
              }
            : null,
          kv: live.kv
            ? {
                usedTokens: live.kv.usedTokens ?? null,
                capacityTokens: live.kv.capacityTokens ?? null,
              }
            : null,
          preempted: live.preempted ?? null,
        }
      : null,
    totals: null,
    conversation: null,
    hardware: hw
      ? {
          gpus: (hw.gpus ?? []).map((gpu) => ({
            index: gpu.index ?? null,
            name: gpu.name ?? null,
            bus: gpu.bus ?? null,
            memoryUsedBytes: gpu.memoryUsedBytes ?? null,
            memoryTotalBytes: gpu.memoryTotalBytes ?? null,
            utilizationPercent: gpu.utilizationPercent ?? null,
            temperatureCelsius: gpu.temperatureCelsius ?? null,
            powerWatts: gpu.powerWatts ?? null,
            expertSlots: gpu.expertSlots ?? null,
            pcieGen: gpu.pcieGen ?? null,
            pcieWidth: gpu.pcieWidth ?? null,
            vramPartsBytes: gpu.vramPartsBytes
              ? {
                  experts: gpu.vramPartsBytes.experts ?? null,
                  kv: gpu.vramPartsBytes.kv ?? null,
                  other: gpu.vramPartsBytes.other ?? null,
                }
              : null,
          })),
          cpuPercent: hw.cpuPercent ?? null,
          ramUsedBytes: hw.ramUsedBytes ?? null,
          ramTotalBytes: hw.ramTotalBytes ?? null,
          ramPartsBytes: hw.ramPartsBytes
            ? {
                experts: hw.ramPartsBytes.experts ?? null,
                pageCache: hw.ramPartsBytes.pageCache ?? null,
                other: hw.ramPartsBytes.other ?? null,
              }
            : null,
          diskReadMb: hw.diskReadMb ?? null,
        }
      : null,
    hardwareStatic: hwStatic
      ? {
          cpuName: hwStatic.cpuName ?? null,
          cores: hwStatic.cores ?? null,
          threads: hwStatic.threads ?? null,
          driver: hwStatic.driver ?? null,
          cuda: hwStatic.cuda ?? null,
          gpus: (hwStatic.gpus ?? []).map((gpu) => ({
            index: gpu.index ?? null,
            name: gpu.name ?? null,
            bus: gpu.bus ?? null,
          })),
        }
      : null,
    models: null,
    modelIssues: [],
    swap: null,
    startup: null,
    build: null,
    started: overrides.started ?? null,
    loadedModels: null,
    queueLimits: null,
    paused: overrides.paused ?? false,
  };
}

function makeStatus(overrides: DeepPartial<BasaltStatus> = {}): BasaltStatus {
  const vram = overrides.vram;
  const machine = overrides.machine;
  const gpu = machine?.gpu;
  const ram = machine?.ram;
  return {
    observedAt: overrides.observedAt ?? "2027-01-01T00:00:00.000Z",
    service: "basalt",
    model: overrides.model ?? null,
    loaded: overrides.loaded ?? null,
    loading: overrides.loading ?? null,
    load: null,
    asleep: overrides.asleep ?? null,
    autoLoad: overrides.autoLoad ?? null,
    externalSleep: overrides.externalSleep ?? null,
    started: overrides.started ?? null,
    uptimeSeconds: overrides.uptimeSeconds ?? null,
    cacheMaxTokens: overrides.cacheMaxTokens ?? null,
    context: null,
    concurrency: null,
    dialects: null,
    vision: null,
    structuredOutput: null,
    activity: null,
    engine: overrides.engine ?? null,
    models: null,
    modelIssues: [],
    swap: null,
    startup: null,
    vram: vram
      ? {
          elastic: vram.elastic ?? null,
          pendingReserveMib: vram.pendingReserveMib ?? null,
          appliedReserveMib: vram.appliedReserveMib ?? null,
          appliedAt: vram.appliedAt ?? null,
        }
      : null,
    machine: machine
      ? {
          at: machine.at ?? null,
          gpu: gpu
            ? {
                name: gpu.name ?? null,
                usedMib: gpu.usedMib ?? null,
                totalMib: gpu.totalMib ?? null,
                utilizationPercent: gpu.utilizationPercent ?? null,
                temperatureCelsius: gpu.temperatureCelsius ?? null,
                powerWatts: gpu.powerWatts ?? null,
              }
            : null,
          ram: ram
            ? {
                usedGib: ram.usedGib ?? null,
                totalGib: ram.totalGib ?? null,
              }
            : null,
        }
      : null,
    loadedModels: null,
    queueLimits: null,
    paused: overrides.paused ?? false,
  };
}

describe("formatStatusIcon", () => {
  it("returns expected icons for all statuses and asleep override", () => {
    assert.equal(formatStatusIcon(makeModel({ status: "loaded", asleep: true })), "☾");
    assert.equal(formatStatusIcon(makeModel({ status: "unloaded", asleep: true })), "☾");
    assert.equal(formatStatusIcon(makeModel({ status: "loaded" })), "●");
    assert.equal(formatStatusIcon(makeModel({ status: "loading" })), "◐");
    assert.equal(formatStatusIcon(makeModel({ status: "starting" })), "◐");
    assert.equal(formatStatusIcon(makeModel({ status: "unloaded" })), "○");
    assert.equal(formatStatusIcon(makeModel({ status: "failed" })), "✕");
    assert.equal(formatStatusIcon(makeModel({ status: "mystery" })), "?");
  });
});

describe("formatModelStatusLabel", () => {
  it("formats asleep, combined asleep, normal, and empty statuses", () => {
    assert.equal(formatModelStatusLabel(makeModel({ status: "loaded", asleep: true })), "asleep");
    assert.equal(formatModelStatusLabel(makeModel({ status: "asleep", asleep: true })), "asleep");
    assert.equal(formatModelStatusLabel(makeModel({ status: "", asleep: true })), "asleep");
    assert.equal(
      formatModelStatusLabel(makeModel({ status: "loading", asleep: true })),
      "loading,asleep",
    );
    assert.equal(formatModelStatusLabel(makeModel({ status: "loaded" })), "loaded");
    assert.equal(formatModelStatusLabel(makeModel({ status: "unloaded" })), "unloaded");
    assert.equal(formatModelStatusLabel(makeModel({ status: "" })), "unknown");
  });
});

describe("formatModalities", () => {
  it("formats text, image, and video tags including video off note", () => {
    assert.equal(formatModalities(makeModel()), "text");
    assert.equal(
      formatModalities(
        makeModel({
          hasImage: true,
          config: {
            id: "vl",
            name: "VL",
            reasoning: false,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 32768,
            maxTokens: 16384,
          },
        }),
      ),
      "text, img",
    );
    assert.equal(
      formatModalities(
        makeModel({
          hasImage: true,
          hasVideo: true,
          config: {
            id: "vlm",
            name: "VLM",
            reasoning: false,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 32768,
            maxTokens: 16384,
          },
        }),
      ),
      "text, img, vid (video off in Pi)",
    );
    assert.equal(
      formatModalities(
        makeModel({
          hasImage: true,
          hasVideo: true,
          config: {
            id: "vlm",
            name: "VLM",
            reasoning: false,
            input: ["text", "image", "video"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 32768,
            maxTokens: 16384,
          },
        }),
      ),
      "text, img, vid",
    );
  });
});

describe("formatModelPickerRow", () => {
  it("formats a compact single-line picker row", () => {
    const row = formatModelPickerRow(
      "gpu",
      makeModel({
        hasImage: true,
        hasVideo: true,
        status: "loaded",
        asleep: false,
        supportedEfforts: ["low", "high"],
        config: {
          id: "qwen-vl",
          name: "Basalt",
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 131072,
          maxTokens: 32768,
        },
      }),
    );
    assert.equal(row, "● qwen-vl  [gpu · 128K · img · vid · think]");

    const asleepRow = formatModelPickerRow(
      "basalt-main",
      makeModel({ status: "loaded", asleep: true }),
    );
    assert.equal(asleepRow, "☾ qwen-7b  [basalt-main · 32K · asleep]");

    const unloadedRow = formatModelPickerRow(
      "gpu",
      makeModel({ status: "unloaded" }),
    );
    assert.equal(unloadedRow, "○ qwen-7b  [gpu · 32K · unloaded]");

    const unknownRow = formatModelPickerRow("gpu", makeModel({ status: "" }));
    assert.equal(unknownRow, "? qwen-7b  [gpu · 32K · unknown]");
  });

  it("sanitizes server, id and status controls in picker rows", () => {
    const row = formatModelPickerRow(
      "gp\u009bu",
      makeModel({ raw: makeBasaltModel({ id: "m\u009bn" }), status: "we\u001bird" }),
    );
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(row), false);
    assert.match(row, /m n/);
    assert.match(row, /we ird/);
  });
});

describe("formatModelDetails", () => {
  it("formats multi-line model details with optional fields and never leaks apiKey", () => {
    const secret = "sk-top-secret-never-leak-xyz";
    const server = makeServer({ name: "work", apiKey: secret });
    const model = makeModel({
      status: "loaded",
      hasImage: true,
      hasVideo: true,
      supportedEfforts: ["low", "medium", "high"],
      defaultEffort: "medium",
      parent: "base-model",
      raw: makeBasaltModel({ id: "my-adapter", running: 2, queued: 5 }),
      config: {
        id: "my-adapter",
        name: "Adapter",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 65536,
        maxTokens: 16384,
      },
    });

    const details = formatModelDetails(server, model);
    assert.equal(details.includes(secret), false);
    assert.equal(details.includes("apiKey"), false);
    assert.equal(
      details,
      [
        "my-adapter",
        "  Provider    work · http://127.0.0.1:8080",
        "  Status      ● loaded",
        "  Context     64K (65536) · output 16K (16384)",
        "  Modalities  text, img, vid (video off in Pi)",
        "  Reasoning   low · medium · high (default: medium)",
        "  Parent      base-model",
        "  Queue       running=2 · queued=5",
      ].join("\n"),
    );
    // Alignment pin: the title line carries no label, every indented row puts
    // its value at the same column (2 indent + 10 label + 2 separator).
    const detailLines = details.split("\n");
    assert.equal(detailLines[0], "my-adapter");
    for (const line of detailLines.slice(1)) {
      assert.equal(line.slice(0, 2), "  ");
      assert.equal(line.slice(12, 14), "  ");
      assert.ok(line.slice(14).length > 0, `empty value in: ${line}`);
    }
    // Provider and Modalities values start at the same column.
    assert.equal(
      detailLines[1].indexOf("work"),
      detailLines[4].indexOf("text, img"),
    );
  });

  it("shows compact per-model metrics when provided and omits them on bad data", () => {
    const withMetrics = formatModelDetails(makeServer(), makeModel(), {
      metrics: makeMetrics({
        live: {
          tokensPerSecond: 42.14,
          prefillTokensPerSecondMean: 1234.5,
          slots: { total: 4.9, active: 1.9, queueDepth: 2 },
        },
        hardware: {
          ramUsedBytes: 4 * 1024 ** 3,
          ramTotalBytes: 16 * 1024 ** 3,
        },
        engine: { ramExpertsMib: 1024 },
      }),
    });
    assert.equal(
      withMetrics.split("\n").find((line) => line.startsWith("  Metrics")),
      "  Metrics     slots 1/4 (2 queued) · 42.1 tok/s · prefill 1234.5 tok/s",
    );
    assert.equal(
      withMetrics.split("\n").find((line) => line.startsWith("  Memory")),
      "  Memory      RAM 4.0/16.0 GiB · experts 1.0 GiB",
    );

    // Activity-only and memory-only payloads keep just their own row.
    const metricsOnly = formatModelDetails(makeServer(), makeModel(), {
      metrics: makeMetrics({ live: { tokensPerSecond: 7 } }),
    });
    assert.ok(metricsOnly.includes("  Metrics     7 tok/s"));
    assert.equal(metricsOnly.includes("Memory"), false);
    const memoryOnly = formatModelDetails(makeServer(), makeModel(), {
      metrics: makeMetrics({ hardware: { ramUsedBytes: 2 * 1024 ** 3, ramTotalBytes: 8 * 1024 ** 3 } }),
    });
    assert.ok(memoryOnly.includes("  Memory      RAM 2.0/8.0 GiB"));
    assert.equal(memoryOnly.includes("Metrics"), false);

    const badMetrics = formatModelDetails(makeServer(), makeModel(), {
      metrics: makeMetrics({
        live: {
          tokensPerSecond: Number.NaN,
          slots: { total: 0, active: 1, queueDepth: -2 },
        },
        hardware: { ramUsedBytes: -1, ramTotalBytes: 0 },
      }),
    });
    assert.equal(badMetrics.includes("Metrics"), false);
    assert.equal(badMetrics.includes("Memory"), false);
  });

  it("shows kv and basalt metadata rows when present, sanitized", () => {
    const details = formatModelDetails(makeServer(), makeModel({
      raw: makeBasaltModel({
        id: "meta-model",
        kv: { supported: ["fp8", "int8"], default: "fp8", experimental: [] },
        card: { gpus: 1, gpuIds: [0], kv: "int8", slots: 8, video: null },
      }),
    }));
    const lines = details.split("\n");
    assert.equal(
      lines.find((line) => line.startsWith("  KV")),
      "  KV          int8 (default: fp8) · supported fp8, int8",
    );
    assert.equal(
      lines.find((line) => line.startsWith("  Basalt")),
      "  Basalt      gpus=1 · gpu_ids=0 · slots=8",
    );

    // When Metrics already reports slots, the Basalt row omits the duplicate.
    const withMetrics = formatModelDetails(makeServer(), makeModel({
      raw: makeBasaltModel({
        id: "meta-model",
        kv: { supported: ["fp8", "int8"], default: "fp8", experimental: [] },
        card: { gpus: 1, gpuIds: [0], kv: "int8", slots: 8, video: null },
      }),
    }), {
      metrics: makeMetrics({ live: { slots: { total: 8, active: 0, queueDepth: 0 } } }),
    });
    assert.equal(
      withMetrics.split("\n").find((line) => line.startsWith("  Basalt")),
      "  Basalt      gpus=1 · gpu_ids=0",
    );
    assert.equal(
      withMetrics.split("\n").find((line) => line.startsWith("  KV")),
      "  KV          int8 (default: fp8) · supported fp8, int8",
    );
    assert.match(withMetrics, /Metrics\s+slots 0\/8/);

    // card.kv alone still reports the in-use type in the KV row.
    const activeOnly = formatModelDetails(makeServer(), makeModel({
      raw: makeBasaltModel({
        id: "active-kv",
        card: { gpus: 1, gpuIds: null, kv: "fp8", slots: null, video: null },
      }),
    }));
    assert.match(activeOnly, /  KV          fp8$/m);
    assert.equal(activeOnly.includes("kv=fp8"), false);

    const messy = formatModelDetails(makeServer(), makeModel({
      raw: makeBasaltModel({
        id: "meta-model",
        kv: {
          supported: ["fp8\u0000\nx", "42"],
          default: "int8\u001b[31m",
          experimental: ["k8v5\u009b"],
        },
        card: {
          gpus: 1,
          gpuIds: [0],
          kv: null,
          slots: null,
          video: true,
        },
      }),
    }));
    assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(messy), false);
    assert.match(
      messy,
      /KV\s+\(default: int8 \[31m\) · supported fp8 x, 42 · experimental k8v5/,
    );
    assert.match(
      messy,
      /Basalt\s+gpus=1 · gpu_ids=0 · video=yes/,
    );
  });

  it("omits parent and queue when absent and shows no-reasoning", () => {
    const details = formatModelDetails(makeServer(), makeModel());
    assert.equal(details.includes("Parent"), false);
    assert.equal(details.includes("Queue"), false);
    assert.match(details, /Reasoning\s+no-reasoning/);
  });

  it("appends a sanitized statusError to the Status line when present", () => {
    const failed = formatModelDetails(
      makeServer(),
      makeModel({ status: "failed", statusError: "OOM" }),
    );
    assert.equal(failed.split("\n")[2], "  Status      ✕ failed (OOM)");

    // Control characters and newlines never fake extra lines or ANSI.
    const messy = formatModelDetails(
      makeServer(),
      makeModel({ status: "failed", statusError: "boom\u001b[31m\nnext" }),
    );
    const statusLine = messy.split("\n").find((line) => line.startsWith("  Status"));
    assert.ok(statusLine);
    assert.equal(statusLine.includes("\u001b"), false);
    assert.equal(messy.split("\n").length, 6);
    assert.equal(statusLine, "  Status      ✕ failed (boom [31m next)");

    // A very long error is capped with an ellipsis.
    const long = formatModelDetails(
      makeServer(),
      makeModel({ status: "failed", statusError: "x".repeat(300) }),
    );
    const longStatus = long.split("\n")[2];
    assert.match(longStatus, /^  Status\s+✕ failed \(x+…\)$/);

    // Whitespace-only errors and absent errors leave the line unchanged.
    const blank = formatModelDetails(
      makeServer(),
      makeModel({ status: "failed", statusError: "   " }),
    );
    assert.equal(blank.split("\n")[2], "  Status      ✕ failed");
    assert.equal(
      formatModelDetails(makeServer(), makeModel()).split("\n")[2],
      "  Status      ● loaded",
    );
  });

  it("sanitizes status label, efforts, default effort and parent against controls", () => {
    const messy = formatModelDetails(
      makeServer(),
      makeModel({
        config: {
          id: "qwen-7b",
          name: "Basalt · 32K",
          type: "chat",
          api: "openai-completions",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32768,
          maxTokens: 16384,
        },
        status: "load\u001b[31m\ned",
        supportedEfforts: ["low\u0000", "me\u009fdium"],
        defaultEffort: "med\u0000ium\nx",
        parent: "base\u0000\nparent",
      }),
    );
    // No control character survives anywhere in the output (newlines are
    // the legitimate line separators).
    assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(messy), false);
    // ...and no extra lines appear: the default 6 lines plus Parent.
    const lines = messy.split("\n");
    assert.equal(lines.length, 7);
    // The title line is the sanitized id alone; normal fields are still shown,
    // collapsed to single lines.
    assert.equal(lines[0], "qwen-7b");
    assert.match(messy, /  Status\s+\? load \[31m ed/);
    assert.match(messy, /  Reasoning\s+low · me dium \(default: med ium x\)/);
    assert.match(messy, /  Parent\s+base parent/);
  });

  it("uses a placeholder title when the model id sanitizes to empty", () => {
    const details = formatModelDetails(
      makeServer(),
      makeModel({ raw: makeBasaltModel({ id: "\u009b\u001b" }) }),
    );
    assert.equal(details.split("\n")[0], "(unknown model)");
    assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(details), false);
  });

  it("filters control-only efforts and omits the default suffix when none remain", () => {
    const noEfforts = formatModelDetails(
      makeServer(),
      makeModel({
        config: {
          id: "qwen-7b", name: "Basalt · 32K", type: "chat", api: "openai-completions",
          reasoning: true, input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32768, maxTokens: 16384,
        },
        supportedEfforts: ["\u0000\u0001", "\u009b"],
        defaultEffort: "medium",
      }),
    );
    assert.match(noEfforts, /  Reasoning\s+enabled$/m);
    assert.equal(noEfforts.includes("(default:"), false);
    assert.equal(noEfforts.includes("·"), true, "row separator still comes from Provider");
    assert.equal(
      noEfforts.split("\n").find((l) => l.startsWith("  Reasoning")),
      "  Reasoning   enabled",
    );

    const mixed = formatModelDetails(
      makeServer(),
      makeModel({
        config: {
          id: "qwen-7b", name: "Basalt · 32K", type: "chat", api: "openai-completions",
          reasoning: true, input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32768, maxTokens: 16384,
        },
        supportedEfforts: ["\u0000", "low"],
        defaultEffort: "low",
      }),
    );
    assert.equal(
      mixed.split("\n").find((l) => l.startsWith("  Reasoning")),
      "  Reasoning   low (default: low)",
    );
  });

  it("drops the Parent line when the parent sanitizes to nothing", () => {
    const details = formatModelDetails(
      makeServer(),
      makeModel({ parent: "\u0000\u009b\n" }),
    );
    assert.equal(details.includes("Parent"), false);
    assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(details), false);
    // Normal parents are unchanged.
    assert.match(
      formatModelDetails(makeServer(), makeModel({ parent: "base-model" })),
      /Parent\s+base-model/,
    );
  });
});

describe("sortModelsForAction", () => {
  it("sorts appropriately for load, unload, and use without mutating input", () => {
    const entries: ModelEntry[] = [
      { server: makeServer({ name: "b" }), model: makeModel({ status: "loaded", raw: makeBasaltModel({ id: "m-loaded" }) }) },
      { server: makeServer({ name: "a" }), model: makeModel({ status: "mystery", raw: makeBasaltModel({ id: "m-other" }) }) },
      { server: makeServer({ name: "b" }), model: makeModel({ status: "unloaded", raw: makeBasaltModel({ id: "m-unloaded" }) }) },
      { server: makeServer({ name: "a" }), model: makeModel({ status: "loaded", asleep: true, raw: makeBasaltModel({ id: "m-asleep" }) }) },
      { server: makeServer({ name: "a" }), model: makeModel({ status: "starting", raw: makeBasaltModel({ id: "m-starting" }) }) },
      { server: makeServer({ name: "a" }), model: makeModel({ status: "loading", raw: makeBasaltModel({ id: "m-loading" }) }) },
      { server: makeServer({ name: "a" }), model: makeModel({ status: "loaded", raw: makeBasaltModel({ id: "m-loaded-a" }) }) },
    ];
    const snapshot = entries.map((e) => `${e.server.name}/${e.model.config.id}`);

    const forLoad = sortModelsForAction(entries, "load").map(
      (e) => `${e.server.name}/${e.model.config.id}`,
    );
    assert.deepEqual(forLoad, [
      "a/m-asleep",
      "b/m-unloaded",
      "a/m-loading",
      "a/m-starting",
      "a/m-loaded-a",
      "b/m-loaded",
      "a/m-other",
    ]);

    const forUnload = sortModelsForAction(entries, "unload").map(
      (e) => `${e.server.name}/${e.model.config.id}`,
    );
    assert.deepEqual(forUnload, [
      "a/m-loaded-a",
      "b/m-loaded",
      "a/m-asleep",
      "a/m-loading",
      "a/m-starting",
      "b/m-unloaded",
      "a/m-other",
    ]);

    const forUse = sortModelsForAction(entries, "use").map(
      (e) => `${e.server.name}/${e.model.config.id}`,
    );
    assert.deepEqual(forUse, forUnload);

    const forSleep = sortModelsForAction(entries, "sleep").map(
      (e) => `${e.server.name}/${e.model.config.id}`,
    );
    assert.deepEqual(forSleep, [
      "a/m-loaded-a",
      "b/m-loaded",
      "a/m-loading",
      "a/m-starting",
      "a/m-asleep",
      "b/m-unloaded",
      "a/m-other",
    ]);

    const forWake = sortModelsForAction(entries, "wake").map(
      (e) => `${e.server.name}/${e.model.config.id}`,
    );
    assert.deepEqual(forWake, [
      "a/m-asleep",
      "a/m-loading",
      "a/m-starting",
      "a/m-loaded-a",
      "b/m-loaded",
      "b/m-unloaded",
      "a/m-other",
    ]);

    // Original array is untouched
    assert.deepEqual(
      entries.map((e) => `${e.server.name}/${e.model.config.id}`),
      snapshot,
    );
  });
});

describe("formatServerList", () => {
  it("returns empty-state message when no servers exist", () => {
    const output = formatServerList(makeState([]));
    assert.equal(
      output,
      "No Basalt servers configured. Run /basalt add or set BASALT_URL to get started.",
    );
  });

  it("renders servers, statuses, modalities, reasoning, adapter, queue, failed, hint, and never leaks apiKey", () => {
    const secretA = "secret-alpha-do-not-print";
    const secretB = "secret-beta-do-not-print";

    const okResult: ServerSyncResult = {
      server: makeServer({
        name: "gpu",
        baseUrl: "http://gpu.local:8080",
        apiKey: secretA,
        api: "openai-responses",
      }),
      ok: true,
      latencyMs: 12,
      models: [
        makeModel({
          status: "loaded",
          supportedEfforts: ["low", "high"],
          hasImage: true,
          hasVideo: true,
          parent: "base-qwen",
          raw: makeBasaltModel({ id: "lora-1", running: 1, queued: 3 }),
          config: {
            id: "lora-1",
            name: "LoRA",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 65536,
            maxTokens: 16384,
          },
        }),
        makeModel({
          status: "loaded",
          asleep: true,
          raw: makeBasaltModel({ id: "sleepy" }),
        }),
        makeModel({
          status: "unloaded",
          raw: makeBasaltModel({ id: "cold" }),
        }),
        makeModel({
          status: "starting",
          raw: makeBasaltModel({ id: "booting" }),
        }),
      ],
      skippedFailed: [
        makeBasaltModel({ id: "broken-1", state: "failed", stateRaw: "failed", stateError: "OOM" }),
        makeBasaltModel({ id: "broken-2", state: "failed", stateRaw: "failed" }),
      ],
      hasStarting: true,
      registeredCount: 4,
      syncedAt: Date.now(),
    };

    const errResult: ServerSyncResult = {
      server: makeServer({
        name: "basalt",
        baseUrl: "http://down.local:9000",
        apiKey: secretB,
      }),
      ok: false,
      error: "secret-ish-raw-message-should-not-echo",
      latencyMs: 42,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    };

    const output = formatServerList(makeState([okResult, errResult]));
    assert.equal(output.includes(secretA), false);
    assert.equal(output.includes(secretB), false);
    assert.equal(output.includes("secret-ish-raw-message-should-not-echo"), false);

    assert.equal(
      output,
      [
        "[gpu] http://gpu.local:8080 — ok (12ms, api=openai-responses)",
        "  ● lora-1   64K/16K  loaded    text,img,vid (off)  efforts=[l·h]  parent=base-qwen  run=1 queue=3",
        "  ◐ booting  32K/16K  starting  text                no-reasoning",
        "  ☾ sleepy   32K/16K  asleep    text                no-reasoning",
        "  ○ cold     32K/16K  unloaded  text                no-reasoning",
        "  skipped (failed):",
        "  ✕ broken-1 (OOM)",
        "  ✕ broken-2",
        "  hint: model(s) starting; run /basalt refresh when ready.",
        "",
        "[basalt] http://down.local:9000 — error: unknown error (42ms, api=openai-completions)",
      ].join("\n"),
    );
  });

  it("aligns model columns across rows", () => {
    const output = formatServerList(
      makeState([
        {
          server: makeServer({ name: "gpu" }),
          ok: true,
          latencyMs: 3,
          models: [
            makeModel({ status: "unloaded", raw: makeBasaltModel({ id: "a" }) }),
            makeModel({ status: "loaded", raw: makeBasaltModel({ id: "a-much-longer-model-id" }) }),
          ],
          skippedFailed: [],
          hasStarting: false,
          registeredCount: 2,
          syncedAt: Date.now(),
        },
      ]),
    );
    const rows = output.split("\n").slice(1);
    assert.equal(rows.length, 2);
    // Each row has the same column layout: the size, modalities and reasoning
    // tokens start at the same visible index on both rows.
    const indexOfAfterId = (row: string) => row.indexOf("32K/16K");
    assert.ok(indexOfAfterId(rows[0]) > 0);
    assert.equal(indexOfAfterId(rows[0]), indexOfAfterId(rows[1]));
    const textIndex = rows.map((row) => row.indexOf("text"));
    const reasoningIndex = rows.map((row) => row.indexOf("no-reasoning"));
    assert.equal(textIndex[0], textIndex[1]);
    assert.equal(reasoningIndex[0], reasoningIndex[1]);
  });

  it("orders rows by state while preserving server order within a state", () => {
    const state = makeState([{
      server: makeServer({ name: "gpu" }),
      ok: true,
      latencyMs: 3,
      models: [
        makeModel({ status: "unloaded", raw: makeBasaltModel({ id: "cold-1" }) }),
        makeModel({ status: "loaded", asleep: true, raw: makeBasaltModel({ id: "nap" }) }),
        makeModel({ status: "starting", raw: makeBasaltModel({ id: "start" }) }),
        makeModel({ status: "loaded", raw: makeBasaltModel({ id: "hot-1" }) }),
        makeModel({ status: "loading", raw: makeBasaltModel({ id: "load" }) }),
        makeModel({ status: "loaded", raw: makeBasaltModel({ id: "hot-2" }) }),
        makeModel({ status: "unloaded", raw: makeBasaltModel({ id: "cold-2" }) }),
      ],
      skippedFailed: [],
      hasStarting: true,
      registeredCount: 7,
      syncedAt: Date.now(),
    }]);
    const rows = formatServerList(state)
      .split("\n")
      .filter((row) => /^  [●○◐☾?] /.test(row));
    const ids = rows.map((row) => row.match(/^\s*[●○◐☾?]\s+(\S+)/)?.[1]);
    assert.deepEqual(ids, [
      "hot-1", "hot-2", "start", "load", "nap", "cold-1", "cold-2",
    ]);
  });
});

describe("formatServerList colors", () => {
  function colorState(): BasaltRuntimeState {
    return makeState([
      {
        server: makeServer({ name: "gpu" }),
        ok: true,
        latencyMs: 3,
        models: [
          makeModel({ status: "loaded", raw: makeBasaltModel({ id: "hot" }) }),
          makeModel({ status: "unloaded", raw: makeBasaltModel({ id: "cold" }) }),
          makeModel({ status: "starting", raw: makeBasaltModel({ id: "warm" }) }),
          makeModel({ status: "loaded", asleep: true, raw: makeBasaltModel({ id: "sleepy" }) }),
        ],
        skippedFailed: [makeBasaltModel({ id: "broken", state: "failed", stateRaw: "failed", stateError: "OOM" })],
        hasStarting: true,
        registeredCount: 4,
        syncedAt: Date.now(),
      },
    ]);
  }

  it("emits distinct ANSI colors only when enabled and dims inactive rows", () => {
    const plain = formatServerList(colorState());
    assert.equal(plain.includes("\x1b["), false);

    const colored = formatServerList(colorState(), undefined, { colors: true });
    // Active rows color only the status icon; inactive rows dim/gray the row.
    assert.match(colored, /\x1b\[32m●\x1b\[0m hot/);
    assert.equal(colored.includes("\x1b[32m● hot"), false, "model id stays neutral on active rows");
    assert.match(colored, /\x1b\[32mloaded\x1b\[0m/);
    assert.match(colored, /\x1b\[90m○ cold\x1b\[0m/);
    assert.match(colored, /\x1b\[90m32K\/16K\x1b\[0m/);
    assert.match(colored, /\x1b\[90munloaded\x1b\[0m/);
    assert.match(colored, /\x1b\[90mtext\x1b\[0m/);
    assert.match(colored, /\x1b\[33m◐\x1b\[0m warm/);
    assert.match(colored, /\x1b\[33mstarting\x1b\[0m/);
    assert.match(colored, /\x1b\[36m☾\x1b\[0m\x1b\[2m sleepy\x1b\[0m/);
    assert.match(colored, /\x1b\[2m32K\/16K\x1b\[0m/);
    assert.match(colored, /\x1b\[2masleep\x1b\[0m/);
    assert.match(colored, /\x1b\[31m✕\x1b\[0m broken/);
    // Stripping ANSI sequences restores the exact plain output.
    assert.equal(colored.replace(/\x1b\[[0-9;]*m/g, ""), plain);
  });

  it("aligns columns using visible width, not escape sequences", () => {
    const colored = formatServerList(colorState(), undefined, { colors: true });
    const stripped = colored.replace(/\x1b\[[0-9;]*m/g, "");
    assert.equal(stripped, formatServerList(colorState()));
  });
});

describe("VRAM usage bar", () => {
  function metricsFor(usedMib: number, totalMib: number): Map<string, ServerStatusExtras> {
    const map = new Map<string, ServerStatusExtras>();
    map.set("gpu", { status: makeStatus({ machine: { gpu: { usedMib, totalMib } } }) });
    return map;
  }
  function stateWithNoModels(): BasaltRuntimeState {
    return makeState([
      {
        server: makeServer({ name: "gpu", baseUrl: "http://gpu.local:8080" }),
        ok: true,
        latencyMs: 7,
        models: [],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 0,
        syncedAt: Date.now(),
      },
    ]);
  }

  it("renders a 10-cell usage bar with the used percentage", () => {
    const output = formatServerList(stateWithNoModels(), metricsFor(307.2, 1024));
    assert.equal(output.split("\n")[1], "  VRAM [███░░░░░░░] 30% · 0.3/1.0 GiB");
  });

  it("colors the bar progressively: green, yellow, red", () => {
    const low = formatServerList(stateWithNoModels(), metricsFor(307.2, 1024), { colors: true });
    assert.match(low.split("\n")[1], /\x1b\[32m███\x1b\[0m\x1b\[2m░{7}\x1b\[0m\] 30%/);

    const mid = formatServerList(stateWithNoModels(), metricsFor(614.4, 1024), { colors: true });
    assert.match(mid.split("\n")[1], /\x1b\[33m██████\x1b\[0m/);

    const high = formatServerList(stateWithNoModels(), metricsFor(921.6, 1024), { colors: true });
    assert.match(high.split("\n")[1], /\x1b\[31m█████████\x1b\[0m/);

    // Threshold boundaries: 60% is yellow, 85% is red.
    const sixty = formatServerList(stateWithNoModels(), metricsFor(600, 1000), { colors: true });
    assert.match(sixty.split("\n")[1], /\x1b\[33m/);
    const eightyFive = formatServerList(stateWithNoModels(), metricsFor(850, 1000), { colors: true });
    assert.match(eightyFive.split("\n")[1], /\x1b\[31m/);

    // Plain output carries no escape sequences.
    const plain = formatServerList(stateWithNoModels(), metricsFor(921.6, 1024));
    assert.equal(plain.includes("\x1b["), false);
  });

  it("handles 0%, 100% and over-subscribed GPU memory truthfully", () => {
    const zero = formatServerList(stateWithNoModels(), metricsFor(0, 24576));
    assert.equal(zero.split("\n")[1], "  VRAM [░░░░░░░░░░] 0% · 0.0/24.0 GiB");

    const full = formatServerList(stateWithNoModels(), metricsFor(1024, 1024));
    assert.equal(full.split("\n")[1], "  VRAM [██████████] 100% · 1.0/1.0 GiB");

    const over = formatServerList(stateWithNoModels(), metricsFor(2048, 1024));
    assert.equal(over.split("\n")[1], "  VRAM [██████████] 200% · 2.0/1.0 GiB");
    const overColored = formatServerList(
      stateWithNoModels(),
      metricsFor(2048, 1024),
      { colors: true },
    );
    assert.match(overColored.split("\n")[1], /\x1b\[31m/);
  });

  it("shows an aligned RAM line with percentage, dim color and width clamping", () => {
    const extras = new Map<string, ServerStatusExtras>();
    extras.set("gpu", {
      metrics: makeMetrics({
        hardware: {
          ramUsedBytes: 4 * 1024 ** 3,
          ramTotalBytes: 16 * 1024 ** 3,
        },
      }),
    });
    const output = formatServerList(stateWithNoModels(), extras);
    const lines = output.split("\n");
    assert.equal(lines[1], "  RAM  4.0/16.0 GiB (25%)");
    assert.equal(formatServerList(stateWithNoModels()).split("\n").length, 1);

    const colored = formatServerList(stateWithNoModels(), extras, { colors: true });
    assert.equal(colored.replace(/\x1b\[[0-9;]*m/g, ""), output);
    assert.equal(colored.split("\n")[1], "\x1b[2m  RAM  4.0/16.0 GiB (25%)\x1b[0m");

    const narrow = formatServerList(stateWithNoModels(), extras, { width: 18 });
    assert.equal(narrow.split("\n")[1], "  RAM  4.0/16.0 G…");
    assert.ok(displayWidth(narrow.split("\n")[1]) <= 18);
  });

  it("picks the color from the unrounded percentage at the 60% boundary", () => {
    const under = formatServerList(stateWithNoModels(), metricsFor(594, 1000), { colors: true });
    // 59.4% prints 59% and stays green.
    assert.match(under.split("\n")[1], /\x1b\[32m/);
    const over = formatServerList(stateWithNoModels(), metricsFor(596, 1000), { colors: true });
    // 59.6% prints 60% but the unrounded figure is still green.
    assert.match(over.split("\n")[1], / 60%/);
    assert.match(over.split("\n")[1], /\x1b\[32m/);
    const above = formatServerList(stateWithNoModels(), metricsFor(600, 1000), { colors: true });
    assert.match(above.split("\n")[1], /\x1b\[33m/);
  });
});

describe("narrow terminal layout", () => {
  function wideState(): BasaltRuntimeState {
    return makeState([
      {
        server: makeServer({ name: "HOLODECK", baseUrl: "http://127.0.0.1:8080" }),
        ok: true,
        latencyMs: 21,
        models: [
          makeModel({
            status: "unloaded",
            hasImage: true,
            supportedEfforts: ["max", "high", "medium", "low", "minimal", "none"],
            raw: makeBasaltModel({ id: "Inkling 2 Mini" }),
            config: {
              id: "Inkling 2 Mini", name: "Inkling", reasoning: true,
              input: ["text", "image"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 1048576, maxTokens: 32768,
            },
          }),
          makeModel({
            status: "loaded",
            hasImage: true,
            hasVideo: true,
            supportedEfforts: ["xhigh", "high", "low", "none"],
            parent: "Qwen4",
            raw: makeBasaltModel({ id: "Qwen4-pi" }),
            config: {
              id: "Qwen4-pi", name: "Qwen4-pi", reasoning: true,
              input: ["text", "image"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 1048576, maxTokens: 32768,
            },
          }),
          makeModel({
            status: "unloaded",
            hasImage: true,
            supportedEfforts: ["xhigh", "high", "medium", "low"],
            raw: makeBasaltModel({ id: "Muse Glimmer 1.5 30B Uncensored NVFP4" }),
            config: {
              id: "Muse Glimmer 1.5 30B Uncensored NVFP4", name: "Muse", reasoning: true,
              input: ["text", "image"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 1048576, maxTokens: 32768,
            },
          }),
        ],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 3,
        syncedAt: Date.now(),
      },
    ]);
  }

  it("keeps the single-line layout when the width is large enough", () => {
    const plain = formatServerList(wideState());
    assert.equal(formatServerList(wideState(), undefined, { width: 140 }), plain);
  });

  it("keeps one line per model when it fits and only wraps rows with long extras", () => {
    const output = formatServerList(wideState(), undefined, { width: 118 });
    const lines = output.split("\n");
    for (const line of lines) {
      assert.ok(displayWidth(line) <= 118, `line exceeds 118: ${displayWidth(line)} cols: ${line}`);
    }
    // Header, Inkling, Qwen4-pi (two lines: extras do not fit), Muse.
    assert.equal(lines.length, 5);
    const museLine = lines.find((line) => line.includes("Muse Glimmer"));
    assert.ok(museLine);
    // The long id fits at 118 columns without truncation.
    assert.match(museLine, /Muse Glimmer 1\.5 30B Uncensored NVFP4/);
    assert.match(museLine, /efforts=\[xh·h·m·l\]/);
    // Only the row with a long parent extra moved reasoning and extras down.
    assert.match(output, /\n    efforts=\[xh·h·l·off\]  parent=Qwen4/);
  });

  it("switches to two-line rows with truncated ids at 80 columns", () => {
    const narrow = formatServerList(wideState(), undefined, { width: 78 });
    const lines = narrow.split("\n");
    for (const line of lines) {
      assert.ok(displayWidth(line) <= 78, `line exceeds 78: ${displayWidth(line)} cols: ${line}`);
    }
    // Long id truncated with an ellipsis, core columns stay aligned.
    const inklingLine = lines.find((line) => line.includes("Inkling"));
    assert.ok(inklingLine);
    assert.match(inklingLine, /Inkling 2 Mini/);
    const museLine = lines.find((line) => line.includes("Muse Glimmer"));
    assert.ok(museLine);
    assert.match(museLine, /…/);
    // Reasoning and extras move to indented continuation lines.
    assert.match(narrow, /\n    efforts=\[xh·h·l·off\]  parent=Qwen4/);
    // Every model row still appears exactly once.
    assert.equal(lines.filter((line) => /[●○◐☾] /.test(line)).length, 3);
  });

  it("never exceeds the width at tiny budgets, including continuation lines", () => {
    for (const width of [20, 30, 40]) {
      const output = formatServerList(wideState(), undefined, { width });
      for (const line of output.split("\n")) {
        assert.ok(
          displayWidth(line) <= width,
          `line exceeds ${width}: ${displayWidth(line)} cols: ${line}`,
        );
      }
    }
  });

  it("keeps colored narrow rows aligned and dimmed for inactive models", () => {
    const state = wideState();
    for (const width of [20, 40, 78]) {
      const plain = formatServerList(state, undefined, { width });
      const colored = formatServerList(state, undefined, { width, colors: true });
      assert.equal(colored.replace(/\x1b\[[0-9;]*m/g, ""), plain);
      for (const line of colored.split("\n")) {
        const stripped = line.replace(/\x1b\[[0-9;]*m/g, "");
        assert.ok(displayWidth(stripped) <= width, `line exceeds ${width}: ${stripped}`);
      }
      assert.match(colored, /\x1b\[90m○ Inkling/);
    }
  });

  it("measures wide CJK and emoji ids by display columns without splitting code points", () => {
    const state = makeState([
      {
        server: makeServer({ name: "gpu" }),
        ok: true,
        latencyMs: 3,
        models: [
          makeModel({ raw: makeBasaltModel({ id: "模型模型模型模型" }) }),
          makeModel({ raw: makeBasaltModel({ id: "🤖🤖🤖🤖🤖" }) }),
          makeModel({ raw: makeBasaltModel({ id: "ascii-id" }) }),
        ],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 3,
        syncedAt: Date.now(),
      },
    ]);
    // Full layout: columns align by display width, not UTF-16 length.
    const full = formatServerList(state);
    const rows = full.split("\n").slice(1);
    assert.equal(
      new Set(rows.map((row) => displayWidth(row.slice(0, row.indexOf("32K/16K"))))).size,
      1,
    );
    assert.equal(
      new Set(rows.map((row) => displayWidth(row.slice(0, row.indexOf("no-reasoning"))))).size,
      1,
    );
    // Narrow layout: truncation keeps valid strings and respects columns.
    const narrow = formatServerList(state, undefined, { width: 30 });
    for (const line of narrow.split("\n")) {
      assert.ok(displayWidth(line) <= 30, `line exceeds 30: ${line}`);
      assert.equal(hasLoneSurrogate(line), false, `broken surrogate in: ${line}`);
    }
  });
});

describe("terminalColumns", () => {
  it("subtracts the notification prefix and frame margin from the terminal width", () => {
    assert.equal(terminalColumns({}, { isTTY: true, columns: 100 }), 88);
    assert.equal(terminalColumns({ TERM: "xterm-256color" }, { isTTY: true, columns: 80 }), 68);
  });

  it("returns undefined when not a TTY, dumb terminal, or too narrow", () => {
    assert.equal(terminalColumns({}, { isTTY: false, columns: 120 }), undefined);
    assert.equal(terminalColumns({ TERM: "dumb" }, { isTTY: true, columns: 120 }), undefined);
    assert.equal(terminalColumns({}, { isTTY: true }), undefined);
    // 30 columns leaves 18 usable: below the 20-column layout minimum.
    assert.equal(terminalColumns({}, { isTTY: true, columns: 30 }), undefined);
    // Boundary: 32 raw columns -> exactly 20 usable; 31 -> 19 (undefined).
    assert.equal(terminalColumns({}, { isTTY: true, columns: 32 }), 20);
    assert.equal(terminalColumns({}, { isTTY: true, columns: 31 }), undefined);
  });
});

describe("displayWidth", () => {
  it("counts wide characters, emoji and combining marks in terminal columns", () => {
    assert.equal(displayWidth("abc"), 3);
    assert.equal(displayWidth("模型"), 4);
    assert.equal(displayWidth("🤖"), 2);
    assert.equal(displayWidth("e\u0301"), 1);
    assert.equal(displayWidth("a🤖模"), 5);
    // ZWJ family, flag, skin tone, keycap and VS16 emoji are two columns wide.
    assert.equal(displayWidth("👨‍👩‍👧"), 2);
    assert.equal(displayWidth("🇮🇹"), 2);
    assert.equal(displayWidth("👍🏽"), 2);
    assert.equal(displayWidth("1️⃣"), 2);
    assert.equal(displayWidth("❤️"), 2);
    // Control characters carry no printable width.
    assert.equal(displayWidth("\u001b"), 0);
    assert.equal(displayWidth("a\u001b"), 1);
  });
});

describe("formatEffortsCompact", () => {
  it("abbreviates efforts and keeps unknown values", () => {
    const model = makeModel({
      supportedEfforts: ["max", "xhigh", "high", "medium", "low", "minimal", "none", "weird"],
      config: {
        id: "m",
        name: "Basalt",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32768,
        maxTokens: 16384,
      },
    });
    assert.equal(formatEffortsCompact(model), "efforts=[max·xh·h·m·l·min·off·weird]");
    assert.equal(
      formatEffortsCompact(makeModel({ supportedEfforts: ["low", "high"] })),
      "no-reasoning",
    );
    assert.equal(
      formatEffortsCompact(makeModel({
        config: {
          id: "m",
          name: "Basalt · 32K",
          type: "chat",
          api: "openai-completions",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32768,
          maxTokens: 16384,
        },
      })),
      "reasoning",
    );
  });
});

describe("formatServerList with metrics extras", () => {
  function singleState(): BasaltRuntimeState {
    return makeState([
      {
        server: makeServer({ name: "gpu", baseUrl: "http://gpu.local:8080" }),
        ok: true,
        latencyMs: 7,
        models: [],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 0,
        syncedAt: Date.now(),
      },
    ]);
  }

  function extrasFor(
    metrics?: BasaltMetricsResponse,
    metricsError?: string,
    status?: BasaltStatus,
  ): Map<string, ServerStatusExtras> {
    const map = new Map<string, ServerStatusExtras>();
    map.set("gpu", { metrics, metricsError, status });
    return map;
  }

  const header = "[gpu] http://gpu.local:8080 — ok (7ms, api=openai-completions)";

  it("keeps output identical when extras is absent or has no entry for the server", () => {
    const plain = formatServerList(singleState());
    assert.equal(plain.startsWith(header), true);

    const otherExtras = new Map<string, ServerStatusExtras>();
    otherExtras.set("elsewhere", { status: makeStatus({ machine: { gpu: { usedMib: 100, totalMib: 200 } } }) });
    assert.equal(formatServerList(singleState(), otherExtras), plain);

    const emptyMetricsExtras = new Map<string, ServerStatusExtras>();
    emptyMetricsExtras.set("gpu", {});
    assert.equal(formatServerList(singleState(), emptyMetricsExtras), plain);
  });

  it("renders the full VRAM line with all fields present", () => {
    const output = formatServerList(
      singleState(),
      extrasFor(undefined, undefined, makeStatus({
        vram: { appliedReserveMib: 512 },
        machine: { gpu: { usedMib: 18636.8, totalMib: 24576, utilizationPercent: 12, temperatureCelsius: 43 } },
      })),
    );
    const lines = output.split("\n");
    assert.equal(lines[0], header);
    assert.equal(lines[1], "  VRAM [████████░░] 76% · 18.2/24.0 GiB · reserve 512 MiB · 43°C · 12% util");
  });

  it("reads GPU readings from the console hardware snapshot in bytes", () => {
    // Shape returned by the live server's /metrics: hardware.gpus[] with
    // byte counts and percent readings, no machine.gpu or vram block.
    const output = formatServerList(
      singleState(),
      extrasFor(makeMetrics({
        hardware: {
          gpus: [{
            index: 0,
            utilizationPercent: 0,
            memoryUsedBytes: 27486650368,
            memoryTotalBytes: 34190917632,
            temperatureCelsius: 27,
            powerWatts: 9.734,
          }],
        },
        hardwareStatic: { gpus: [{ index: 0, name: "NVIDIA GeForce RTX 5090" }] },
        engine: { vramFreeMib: 6450, vramElastic: true },
      })),
    );
    const lines = output.split("\n");
    assert.equal(lines[0], header);
    assert.equal(lines[1], "  VRAM [████████░░] 80% · 25.6/31.8 GiB · 27°C · 0% util");
  });

  it("prefers machine.gpu fields and falls back to hardware.gpus for the rest", () => {
    const output = formatServerList(
      singleState(),
      extrasFor(
        makeMetrics({
          hardware: { gpus: [{ memoryUsedBytes: 1, memoryTotalBytes: 2, temperatureCelsius: 40, utilizationPercent: 33 }] },
        }),
        undefined,
        makeStatus({
          machine: { gpu: { usedMib: 1024, totalMib: 2048 } },
        }),
      ),
    );
    assert.equal(
      output.split("\n")[1],
      "  VRAM [█████░░░░░] 50% · 1.0/2.0 GiB · 40°C · 33% util",
    );
  });

  it("omits missing, zero, or invalid used/total and temp/util parts", () => {
    // No gpu object at all: only reserve shows.
    const noGpu = formatServerList(singleState(), extrasFor(undefined, undefined, makeStatus({ vram: { pendingReserveMib: 256 } })));
    assert.equal(noGpu.split("\n")[1], "  VRAM reserve 256 MiB");

    // Zero/invalid used or total: used/total part omitted, rest kept.
    const junk = formatServerList(
      singleState(),
      extrasFor(undefined, undefined, makeStatus({
        machine: { gpu: { usedMib: 0, totalMib: Number.NaN, temperatureCelsius: 55, utilizationPercent: 80 } },
      })),
    );
    assert.equal(junk.split("\n")[1], "  VRAM 55°C · 80% util");

    // Everything missing/invalid: no VRAM line at all.
    const nothing = formatServerList(
      singleState(),
      extrasFor(undefined, undefined, makeStatus({ machine: { gpu: { usedMib: null, totalMib: null, temperatureCelsius: null, utilizationPercent: null } } })),
    );
    assert.equal(nothing, header);

    // Completely empty metrics: no VRAM line.
    assert.equal(formatServerList(singleState(), extrasFor(makeMetrics())), header);
  });

  it("validates metric ranges and drops out-of-range values", () => {
    // util outside 0..100 and temp outside -100..200 are dropped.
    const outOfRange = formatServerList(
      singleState(),
      extrasFor(undefined, undefined, makeStatus({ machine: { gpu: { usedMib: 1000, totalMib: 2000, temperatureCelsius: 250, utilizationPercent: 140 } } })),
    );
    assert.equal(outOfRange.split("\n")[1], "  VRAM [█████░░░░░] 50% · 1.0/2.0 GiB");

    // Negative temp below -100 is dropped entirely.
    const coldJunk = formatServerList(singleState(), extrasFor(undefined, undefined, makeStatus({ machine: { gpu: { temperatureCelsius: -150 } } })));
    assert.equal(coldJunk, header);

    // Boundaries are inclusive.
    const boundaries = formatServerList(
      singleState(),
      extrasFor(undefined, undefined, makeStatus({ vram: { appliedReserveMib: 0 }, machine: { gpu: { temperatureCelsius: -100, utilizationPercent: 100 } } })),
    );
    assert.equal(boundaries.split("\n")[1], "  VRAM reserve 0 MiB · -100°C · 100% util");

    // A negative reserve is dropped.
    const negativeReserve = formatServerList(singleState(), extrasFor(undefined, undefined, makeStatus({ vram: { appliedReserveMib: -5 } })));
    assert.equal(negativeReserve, header);

    // util exactly 0 is still valid.
    const zeroUtil = formatServerList(singleState(), extrasFor(undefined, undefined, makeStatus({ machine: { gpu: { utilizationPercent: 0 } } })));
    assert.equal(zeroUtil.split("\n")[1], "  VRAM 0% util");
  });

  it("reads reserve from status applied/pending and metrics engine.vram fallback", () => {
    const applied = formatServerList(
      singleState(),
      extrasFor(undefined, undefined, makeStatus({ vram: { appliedReserveMib: 1024 } })),
    );
    assert.equal(applied.split("\n")[1], "  VRAM reserve 1024 MiB");

    const fallback = formatServerList(
      singleState(),
      extrasFor(makeMetrics({ engine: { vram: { reserveMib: 768 } } })),
    );
    assert.equal(fallback.split("\n")[1], "  VRAM reserve 768 MiB");

    const bad = formatServerList(
      singleState(),
      extrasFor(makeMetrics({ engine: { vram: { reserveMib: Number.NaN } } })),
    );
    assert.equal(bad, header);
  });

  it("shows the error placeholder when metrics and status are absent and never throws", () => {
    const output = formatServerList(
      singleState(),
      extrasFor(undefined, "timeout"),
    );
    assert.equal(output.split("\n")[1], "  VRAM unavailable (timeout)");

    // Whitespace-only error counts as absent, metrics still render.
    const blank = formatServerList(singleState(), extrasFor(undefined, "   "));
    assert.equal(blank, header);
  });

  it("never leaks apiKey or header values through metrics extras", () => {
    const secret = "sk-never-print-me";
    const state = makeState([
      {
        server: makeServer({ name: "gpu", baseUrl: "http://gpu.local:8080", apiKey: secret }),
        ok: true,
        latencyMs: 7,
        models: [makeModel({ raw: makeBasaltModel({ id: "m1" }) })],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 1,
        syncedAt: Date.now(),
      },
    ]);
    const output = formatServerList(
      state,
      extrasFor(undefined, undefined, makeStatus({ machine: { gpu: { name: secret, usedMib: 1024, totalMib: 2048 } } })),
    );
    assert.equal(output.includes(secret), false);
    assert.equal(output.includes("apiKey"), false);
  });

  it("shows parked=MiB in model extras alongside run/queue", () => {
    const state = makeState([
      {
        server: makeServer({ name: "gpu", baseUrl: "http://gpu.local:8080" }),
        ok: true,
        latencyMs: 7,
        models: [
          makeModel({ status: "unloaded", raw: makeBasaltModel({ id: "cold-model", parkedMib: 2048 }) }),
          makeModel({ raw: makeBasaltModel({ id: "hot-model", running: 1, queued: 0 }) }),
          makeModel({ raw: makeBasaltModel({ id: "plain-model" }) }),
        ],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 3,
        syncedAt: Date.now(),
      },
    ]);
    const output = formatServerList(state);
    const lines = output.split("\n");
    assert.equal(lines[1], "  ● hot-model    32K/16K  loaded    text  no-reasoning  run=1 queue=0");
    assert.equal(lines[2], "  ● plain-model  32K/16K  loaded    text  no-reasoning");
    assert.equal(lines[3], "  ○ cold-model   32K/16K  unloaded  text  no-reasoning  parked=2048MiB");
  });

  it("omits parked=0MiB from model extras", () => {
    const state = makeState([
      {
        server: makeServer({ name: "gpu", baseUrl: "http://gpu.local:8080" }),
        ok: true,
        latencyMs: 7,
        models: [
          makeModel({ raw: makeBasaltModel({ id: "zero-parked", parkedMib: 0 }) }),
          makeModel({ raw: makeBasaltModel({ id: "parked", parkedMib: 512 }) }),
        ],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 2,
        syncedAt: Date.now(),
      },
    ]);
    const output = formatServerList(state);
    const lines = output.split("\n");
    assert.equal(lines[1], "  ● zero-parked  32K/16K  loaded  text  no-reasoning");
    assert.equal(lines[2], "  ● parked       32K/16K  loaded  text  no-reasoning  parked=512MiB");
  });
});

describe("formatModelCatalog", () => {
  function catalogState(ok = true): BasaltRuntimeState {
    return makeState([
      {
        server: makeServer({ name: "gpu", baseUrl: "http://gpu.local:8080", apiKey: "sk-secret" }),
        ok,
        latencyMs: 12,
        models: [
          makeModel({
            status: "loaded",
            hasImage: true,
            hasVideo: true,
            raw: makeBasaltModel({ id: "Qwen4" }),
            config: {
              id: "Qwen4", name: "Qwen4", reasoning: false, input: ["text", "image"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 1048576, maxTokens: 32768,
            },
          }),
          makeModel({
            status: "unloaded",
            hasImage: true,
            supportedEfforts: ["max", "high"],
            parent: "Qwen4",
            raw: makeBasaltModel({ id: "Inkling 2 Mini", running: 1, parkedMib: 512 }),
            config: {
              id: "Inkling 2 Mini", name: "Inkling", reasoning: true, input: ["text", "image"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 1048576, maxTokens: 32768,
            },
          }),
          makeModel({ status: "unloaded", raw: makeBasaltModel({ id: "cold" }) }),
        ],
        skippedFailed: [makeBasaltModel({ id: "broken", state: "failed", stateRaw: "failed", stateError: "OOM" })],
        hasStarting: true,
        registeredCount: 3,
        syncedAt: Date.now(),
      },
    ]);
  }

  it("renders a compact catalog: server and count, then aligned icon, id, size, modalities", () => {
    const output = formatModelCatalog(catalogState());
    assert.equal(
      output,
      [
        "[gpu] · 3 models",
        "  ● Qwen4            1M/32K  text,img,vid",
        "  ○ Inkling 2 Mini   1M/32K  text,img",
        "  ○ cold            32K/16K  text",
      ].join("\n"),
    );
  });

  it("orders catalog rows by state while preserving server order within a state", () => {
    const state = makeState([{
      server: makeServer({ name: "gpu" }),
      ok: true,
      latencyMs: 3,
      models: [
        makeModel({ status: "unloaded", raw: makeBasaltModel({ id: "cold-1" }) }),
        makeModel({ status: "loaded", asleep: true, raw: makeBasaltModel({ id: "nap" }) }),
        makeModel({ status: "starting", raw: makeBasaltModel({ id: "start" }) }),
        makeModel({ status: "loaded", raw: makeBasaltModel({ id: "hot-1" }) }),
        makeModel({ status: "loading", raw: makeBasaltModel({ id: "load" }) }),
        makeModel({ status: "loaded", raw: makeBasaltModel({ id: "hot-2" }) }),
        makeModel({ status: "unloaded", raw: makeBasaltModel({ id: "cold-2" }) }),
      ],
      skippedFailed: [],
      hasStarting: true,
      registeredCount: 7,
      syncedAt: Date.now(),
    }]);
    const ids = formatModelCatalog(state)
      .split("\n")
      .slice(1)
      .map((row) => row.match(/^\s*[●○◐☾?]\s+(\S+)/)?.[1]);
    assert.deepEqual(ids, [
      "hot-1", "hot-2", "start", "load", "nap", "cold-1", "cold-2",
    ]);
  });

  it("omits latency, URL, protocol, status labels, reasoning, extras and skipped models", () => {
    const output = formatModelCatalog(catalogState());
    for (const absent of [
      "http://gpu.local:8080",
      "12ms",
      "openai-completions",
      "loaded",
      "unloaded",
      "efforts=",
      "no-reasoning",
      "parent=",
      "run=",
      "parked=",
      "broken",
      "OOM",
      "sk-secret",
    ]) {
      assert.equal(output.includes(absent), false, `catalog should not include ${absent}`);
    }
  });

  it("shows the server error instead of a model count when the sync failed", () => {
    const output = formatModelCatalog(catalogState(false));
    assert.match(output, /^\[gpu\] · error: /);
  });

  it("uses singular model wording for one model", () => {
    const state = makeState([
      {
        server: makeServer({ name: "gpu" }),
        ok: true,
        latencyMs: 3,
        models: [makeModel({ raw: makeBasaltModel({ id: "solo" }) })],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 1,
        syncedAt: Date.now(),
      },
    ]);
    assert.equal(formatModelCatalog(state).split("\n")[0], "[gpu] · 1 model");
  });

  it("colors the server label/icons and dims inactive catalog rows, keeping plain alignment", () => {
    const plain = formatModelCatalog(catalogState());
    const colored = formatModelCatalog(catalogState(), { colors: true });
    assert.equal(colored.replace(/\x1b\[[0-9;]*m/g, ""), plain);
    assert.match(colored, /^\x1b\[1m\[gpu\]\x1b\[0m · 3 models/);
    assert.match(colored, /\n  \x1b\[32m●\x1b\[0m Qwen4/);
    assert.match(colored, /\n  \x1b\[90m○\x1b\[0m \x1b\[90mInkling 2 Mini/);
    assert.match(colored, /\x1b\[90mtext,img\x1b\[0m/);
  });

  it("keeps the asleep icon cyan while dimming the rest of the catalog row", () => {
    const state = makeState([{
      server: makeServer({ name: "gpu" }),
      ok: true,
      latencyMs: 3,
      models: [makeModel({ status: "loaded", asleep: true, raw: makeBasaltModel({ id: "sleepy" }) })],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    }]);
    const plain = formatModelCatalog(state);
    const colored = formatModelCatalog(state, { colors: true });
    assert.equal(colored.replace(/\x1b\[[0-9;]*m/g, ""), plain);
    assert.match(colored, /\x1b\[36m☾\x1b\[0m \x1b\[2msleepy\x1b\[0m/);
    assert.match(colored, /\x1b\[2m32K\/16K\x1b\[0m/);
    assert.match(colored, /\x1b\[2mtext\x1b\[0m/);
  });

  it("truncates long ids so rows never exceed the available width", () => {
    for (const width of [20, 30, 40]) {
      const output = formatModelCatalog(catalogState(), { width });
      for (const line of output.split("\n")) {
        assert.ok(
          displayWidth(line) <= width,
          `line exceeds ${width}: ${displayWidth(line)} cols: ${line}`,
        );
      }
    }
    const output = formatModelCatalog(catalogState(), { width: 40 });
    assert.match(output, /Inkling 2 Mi…/);
    assert.match(output, /text,img,vid/);
  });

  it("keeps plain alignment when colors and width are combined", () => {
    for (const width of [40, 80]) {
      const plain = formatModelCatalog(catalogState(), { width });
      const colored = formatModelCatalog(catalogState(), { width, colors: true });
      assert.equal(colored.replace(/\x1b\[[0-9;]*m/g, ""), plain);
    }
  });

  it("measures CJK and emoji ids by display width and truncates safely", () => {
    const state = makeState([
      {
        server: makeServer({ name: "gpu" }),
        ok: true,
        latencyMs: 3,
        models: [
          makeModel({ raw: makeBasaltModel({ id: "模型模型模型" }) }),
          makeModel({ raw: makeBasaltModel({ id: "🤖🤖🤖🤖🤖" }) }),
        ],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 2,
        syncedAt: Date.now(),
      },
    ]);
    const full = formatModelCatalog(state);
    const rows = full.split("\n").slice(1);
    // Modalities start at the same display column in both rows.
    assert.equal(new Set(rows.map((row) => displayWidth(row.slice(0, row.indexOf("text"))))).size, 1);
    const narrow = formatModelCatalog(state, { width: 24 });
    for (const line of narrow.split("\n")) {
      assert.ok(displayWidth(line) <= 24, `line exceeds 24: ${line}`);
      assert.equal(hasLoneSurrogate(line), false, `broken surrogate in: ${line}`);
    }
  });

  it("renders multiple servers as separate sections", () => {
    const state = makeState([
      {
        server: makeServer({ name: "gpu" }),
        ok: true,
        latencyMs: 3,
        models: [makeModel({ raw: makeBasaltModel({ id: "a" }) })],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 1,
        syncedAt: Date.now(),
      },
      {
        server: makeServer({ name: "cpu", baseUrl: "http://cpu.local:8080" }),
        ok: true,
        latencyMs: 4,
        models: [],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 0,
        syncedAt: Date.now(),
      },
    ]);
    assert.equal(formatModelCatalog(state), "[gpu] · 1 model\n  ● a  32K/16K  text\n\n[cpu] · 0 models");
  });
});

describe("width and sanitization robustness", () => {
  function stateWith(models: MappedBasaltModel[], overrides: Partial<ServerSyncResult> = {}): BasaltRuntimeState {
    return makeState([
      {
        server: makeServer({ name: "gpu", baseUrl: "http://gpu.local:8080" }),
        ok: true,
        latencyMs: 3,
        models,
        skippedFailed: [],
        hasStarting: false,
        registeredCount: models.length,
        syncedAt: Date.now(),
        ...overrides,
      },
    ]);
  }

  it("clamps the empty state, skipped header and hint below 20 columns", () => {
    const empty = formatServerList(makeState([]), undefined, { width: 12 });
    assert.ok(displayWidth(empty) <= 12);
    assert.match(empty, /…$/);
    const emptyCatalog = formatModelCatalog(makeState([]), { width: 12 });
    assert.ok(displayWidth(emptyCatalog) <= 12);
    assert.match(emptyCatalog, /…$/);

    const state = stateWith([makeModel({ status: "starting", raw: makeBasaltModel({ id: "m" }) })], {
      skippedFailed: [makeBasaltModel({ id: "broken", state: "failed", stateRaw: "failed", stateError: "OOM" })],
      hasStarting: true,
    });
    for (const width of [10, 16, 19]) {
      const output = formatServerList(state, undefined, { width });
      for (const line of output.split("\n")) {
        assert.ok(displayWidth(line) <= width, `width ${width}: ${displayWidth(line)} cols: ${line}`);
      }
    }
  });

  it("collapses C1 controls in rendered ids, status errors and skipped reasons", () => {
    const state = stateWith(
      [makeModel({ raw: makeBasaltModel({ id: "bad\u009bid" }), statusError: "x\u009by" })],
      { skippedFailed: [makeBasaltModel({ id: "f\u009b", state: "failed", stateRaw: "failed", stateError: "oops\u009b" })] },
    );
    const output = formatServerList(state);
    assert.equal(/[\u0080-\u009f]/.test(output), false);
    const details = formatModelDetails(
      makeServer(),
      makeModel({ raw: makeBasaltModel({ id: "bad\u009bid" }), status: "failed", statusError: "x\u009by" }),
    );
    assert.equal(/[\u0080-\u009f]/.test(details), false);
    assert.match(details, /failed \(x y\)/);
  });

  it("ignores non-finite or non-positive widths and floors fractional ones", () => {
    const state = stateWith([makeModel({ raw: makeBasaltModel({ id: "model-with-a-fairly-long-name" }) })]);
    const plain = formatServerList(state);
    assert.equal(formatServerList(state, undefined, { width: Number.NaN }), plain);
    assert.equal(formatServerList(state, undefined, { width: 0 }), plain);
    assert.equal(formatServerList(state, undefined, { width: Number.POSITIVE_INFINITY }), plain);
    const fractional = formatServerList(state, undefined, { width: 40.9 });
    for (const line of fractional.split("\n")) {
      assert.ok(displayWidth(line) <= 40, `line exceeds 40: ${line}`);
    }
    assert.equal(formatModelCatalog(state, { width: Number.NaN }), formatModelCatalog(state));
  });

  it("keeps colored output identical to plain at narrow widths, even with empty ids", () => {
    const state = stateWith([
      makeModel({ raw: makeBasaltModel({ id: "" }) }),
      makeModel({ raw: makeBasaltModel({ id: "🤖🤖🤖🤖" }) }),
      makeModel({ raw: makeBasaltModel({ id: "a-very-long-id-for-narrow-rows" }), parent: "base-parent-with-long-name" }),
    ]);
    for (const width of [12, 20, 40, 78]) {
      const plain = formatServerList(state, undefined, { width });
      const colored = formatServerList(state, undefined, { width, colors: true });
      assert.equal(colored.replace(/\x1b\[[0-9;]*m/g, ""), plain, `width ${width}`);
      for (const line of colored.split("\n")) {
        assert.ok(displayWidth(line.replace(/\x1b\[[0-9;]*m/g, "")) <= width, `width ${width}: ${line}`);
      }
    }
  });

  it("colors the status on a continuation line like the inline status", () => {
    const state = stateWith([
      makeModel({ status: "unloaded", raw: makeBasaltModel({ id: "m" }) }),
    ]);
    // At width 22 the size stays inline and the status moves to line two.
    const output = formatServerList(state, undefined, { width: 22, colors: true });
    const continuation = output.split("\n").find((line) => line.includes("unloaded"));
    assert.ok(continuation);
    assert.match(continuation, /\x1b\[90munloaded\x1b\[0m/);
  });

  it("chooses the degradation steps of the two-line layout", () => {
    const sizedModel = makeModel({
      status: "unloaded",
      hasImage: true,
      raw: makeBasaltModel({ id: "mlong-id" }),
      config: {
        id: "mlong-id", name: "m", reasoning: false, input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 131072, maxTokens: 32768,
      },
    });
    const state = stateWith([sizedModel]);

    // Width 22: only the size column still fits beside the id.
    const sizeOnly = formatServerList(state, undefined, { width: 22 });
    const sizeLines = sizeOnly.split("\n");
    assert.match(sizeLines[1], /128K\/32K/);
    assert.doesNotMatch(sizeLines[1], /unloaded/);
    assert.match(sizeLines[2], /^    unloaded  text,img/);

    // Width 16: only the id fits on the first line and the continuation line
    // is truncated to the budget.
    const idOnly = formatServerList(state, undefined, { width: 16 });
    const idLines = idOnly.split("\n");
    assert.doesNotMatch(idLines[1], /128K\/32K/);
    assert.match(idLines[1], /mlong-id/);
    assert.match(idLines[2], /^    128K\/32K/);
    assert.match(idLines[2], /…$/);
    assert.ok(displayWidth(idLines[2]) <= 16);
  });

  it("truncates the VRAM line at narrow widths and omits negative usage", () => {
    const state = stateWith([]);
    const extras = new Map<string, ServerStatusExtras>([[
      "gpu",
      { status: makeStatus({ machine: { gpu: { usedMib: 1024, totalMib: 2048, temperatureCelsius: 40, utilizationPercent: 50 } } }) },
    ]]);
    const out = formatServerList(state, extras, { width: 20 });
    const vramLine = out.split("\n").find((line) => line.startsWith("  VRAM"));
    assert.ok(vramLine);
    assert.ok(displayWidth(vramLine) <= 20);
    assert.match(vramLine, /…$/);
    assert.equal(vramLine.includes("\x1b["), false);

    const negative = new Map<string, ServerStatusExtras>([[
      "gpu",
      { status: makeStatus({ machine: { gpu: { usedMib: -1, totalMib: 1024, temperatureCelsius: 40 } } }) },
    ]]);
    const negativeOut = formatServerList(state, negative);
    const negativeLine = negativeOut.split("\n").find((line) => line.startsWith("  VRAM"));
    assert.equal(negativeLine, "  VRAM 40°C");
  });

  it("sanitizes control characters and newlines from server-controlled text", () => {
    const state = makeState([
      {
        server: makeServer({ name: "gp\u001b[31mu\nfake", baseUrl: "http://gpu.local:8080" }),
        ok: true,
        latencyMs: 3,
        models: [
          makeModel({ raw: makeBasaltModel({ id: "evil\u001b[31mRED\nFAKE LINE" }), parent: "base\nparent" }),
        ],
        skippedFailed: [
          makeBasaltModel({ id: "bad\nid", state: "failed", stateRaw: "failed", stateError: "boom\u001b[0m\nnext" }),
        ],
        hasStarting: false,
        registeredCount: 1,
        syncedAt: Date.now(),
      },
    ]);
    const out = formatServerList(state);
    assert.equal(out.includes("\u001b"), false);
    // header, model row, skipped header, skipped row: newlines never add rows.
    assert.equal(out.split("\n").length, 4);
    assert.match(out, /evil \[31mRED FAKE LINE/);
    assert.match(out, /bad id \(boom \[0m next\)/);
    assert.match(out, /parent=base parent/);

    const catalog = formatModelCatalog(state);
    assert.equal(catalog.includes("\u001b"), false);
    assert.equal(catalog.split("\n").length, 2);
    assert.match(catalog, /evil \[31mRED FAKE LINE/);
  });

  it("renders a server with a missing baseUrl without throwing", () => {
    const state = makeState([
      {
        server: { name: "gpu" } as BasaltServerConfig,
        ok: true,
        latencyMs: 3,
        models: [makeModel({ raw: makeBasaltModel({ id: "m" }) })],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 1,
        syncedAt: Date.now(),
      },
    ]);
    const out = formatServerList(state);
    assert.match(out, /\[gpu\] \(missing URL\) — ok/);
    const catalog = formatModelCatalog(state);
    assert.match(catalog, /\[gpu\] · 1 model/);
  });

  it("suppresses credentialed and invalid URLs in formatServerList and formatModelDetails", () => {
    const credUrl = "https://user:pass@host:8080/v1";
    const badServer = makeServer({ name: "gpu", baseUrl: credUrl });
    const state = makeState([
      {
        server: badServer,
        ok: true,
        latencyMs: 5,
        models: [makeModel({ raw: makeBasaltModel({ id: "m" }) })],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 1,
        syncedAt: Date.now(),
      },
    ]);

    const list = formatServerList(state);
    assert.match(list, /\[gpu\] \(invalid URL\) — ok/);
    assert.equal(list.includes("user"), false);
    assert.equal(list.includes("pass"), false);

    const details = formatModelDetails(badServer, makeModel({ raw: makeBasaltModel({ id: "m" }) }));
    assert.match(details, /Provider\s+gpu · \(invalid URL\)/);
    assert.equal(details.includes("user"), false);
    assert.equal(details.includes("pass"), false);

    const missingDetails = formatModelDetails(
      { name: "gpu" } as BasaltServerConfig,
      makeModel({ raw: makeBasaltModel({ id: "m" }) }),
    );
    assert.match(missingDetails, /Provider\s+gpu · \(missing URL\)/);

    const queryServer = makeServer({ name: "gpu", baseUrl: "http://host:8080?token=secret" });
    const queryDetails = formatModelDetails(queryServer, makeModel({ raw: makeBasaltModel({ id: "m" }) }));
    assert.match(queryDetails, /Provider\s+gpu · \(invalid URL\)/);
    assert.equal(queryDetails.includes("secret"), false);
  });

  it("sanitizes control characters and newlines in server api in formatServerList", () => {
    const state = makeState([
      {
        server: makeServer({
          name: "gpu",
          api: "openai-completions\u001b[31m\nfake" as BasaltServerConfig["api"],
        }),
        ok: true,
        latencyMs: 3,
        models: [],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 0,
        syncedAt: Date.now(),
      },
    ]);
    const out = formatServerList(state);
    assert.equal(out.includes("\u001b"), false);
    assert.equal(out.split("\n").length, 1);
    assert.match(out, /api=openai-completions \[31m fake\)/);
  });

  it("sanitizes server.name in menuTitle", () => {
    const ctx = {
      mode: "rpc",
      ui: {
        notify() {},
        async select() { return undefined; },
        async input() { return undefined; },
        async confirm() { return false; },
      },
    };
    const onlineState = makeState([
      {
        server: makeServer({ name: "gp\u001b[31mu\nfake" }),
        ok: true,
        latencyMs: 3,
        models: [makeModel({ status: "loaded", raw: makeBasaltModel({ id: "m" }) })],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 1,
        syncedAt: Date.now(),
      },
    ]);
    const onlineTitle = menuTitle(ctx, onlineState);
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(onlineTitle), false);
    assert.match(onlineTitle, /gp \[31mu fake · 1\/1 models ready/);

    const offlineState = makeState([
      {
        server: makeServer({ name: "gp\u009bu\nline" }),
        ok: false,
        errorCode: "network",
        latencyMs: 3,
        models: [],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 0,
        syncedAt: Date.now(),
      },
    ]);
    const offlineTitle = menuTitle(ctx, offlineState);
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(offlineTitle), false);
    assert.match(offlineTitle, /gp u line · unreachable/);
  });

  it("sanitizes server.name and suppresses invalid/credentialed URLs in formatSyncFailure", () => {
    const credResult: ServerSyncResult = {
      server: makeServer({
        name: "gp\u001b[31mu\nfake",
        baseUrl: "https://user:pass@secret.host:8080/v1",
      }),
      ok: false,
      errorCode: "network",
      latencyMs: 10,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    };
    const credMsg = formatSyncFailure(credResult);
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(credMsg), false);
    assert.equal(credMsg.includes("user"), false);
    assert.equal(credMsg.includes("pass"), false);
    assert.equal(credMsg.includes("secret.host"), false);
    assert.match(credMsg, /^gp \[31mu fake is unreachable\. Run \/basalt refresh/);

    const validResult: ServerSyncResult = {
      server: makeServer({
        name: "gp\u009bu",
        baseUrl: "http://gpu.local:8080/",
      }),
      ok: false,
      errorCode: "auth",
      latencyMs: 10,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    };
    const validMsg = formatSyncFailure(validResult);
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(validMsg), false);
    assert.match(validMsg, /^gp u \(gpu\.local:8080\): authentication failed\./);
  });

  it("classifies http and invalid_response sync failures safely", () => {
    const failing = (errorCode: ServerSyncResult["errorCode"], error?: string) =>
      stateWith([], { ok: false, error, errorCode, models: [] });

    const canned = formatServerList(failing("http", "Basalt server returned HTTP 503"));
    assert.match(canned, /error: Basalt server returned HTTP 503/);

    const odd = formatServerList(failing("http", "leaked key sk-123"));
    assert.match(odd, /error: server error/);
    assert.equal(odd.includes("sk-123"), false);

    const invalid = formatServerList(failing("invalid_response", "raw text"));
    assert.match(invalid, /error: invalid response/);
    assert.equal(invalid.includes("raw text"), false);
  });
});

describe("active model marker", () => {
  function markerState(): BasaltRuntimeState {
    return makeState([
      {
        server: makeServer({ name: "gpu" }),
        ok: true,
        latencyMs: 3,
        models: [
          makeModel({ status: "loaded", raw: makeBasaltModel({ id: "hot" }) }),
          makeModel({ status: "unloaded", raw: makeBasaltModel({ id: "cold" }) }),
        ],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 2,
        syncedAt: Date.now(),
      },
      {
        server: makeServer({ name: "other", baseUrl: "http://other.local:8080" }),
        ok: true,
        latencyMs: 4,
        models: [makeModel({ status: "loaded", raw: makeBasaltModel({ id: "hot" }) })],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 1,
        syncedAt: Date.now(),
      },
    ]);
  }

  const current = { provider: "gpu", id: "hot" };

  it("marks only the matching provider+id row in formatServerList", () => {
    const plain = formatServerList(markerState());
    assert.equal(plain.includes("▸"), false);
    const marked = formatServerList(markerState(), undefined, { current });
    const markedLines = marked.split("\n");
    // Exactly one row carries the marker: gpu/hot, not other/hot.
    const active = markedLines.filter((line) => line.startsWith("▸ "));
    assert.equal(active.length, 1);
    assert.match(active[0], /▸ ● hot/);
    // Other servers keep the two-space prefix even for the same model id.
    const otherSection = marked.split("\n\n")[1];
    assert.ok(otherSection.includes("\n  ● hot"));
    assert.equal(otherSection.includes("▸"), false);
    // The marker replaces two spaces: total prefix width stays 2 columns.
    assert.equal(displayWidth("▸"), 1);
    assert.equal(active[0].indexOf("●"), 2);
  });

  it("leaves formatServerList output identical when current is absent or unmatched", () => {
    const plain = formatServerList(markerState());
    assert.equal(formatServerList(markerState(), undefined, { colors: false }), plain);
    assert.equal(
      formatServerList(markerState(), undefined, { current: { provider: "cpu", id: "x" } }),
      plain,
    );
    assert.equal(
      formatServerList(markerState(), undefined, { current: { provider: "gpu", id: "nope" } }),
      plain,
    );
  });

  it("keeps colored server-list marker output equal to plain after stripping ANSI", () => {
    const plain = formatServerList(markerState(), undefined, { current });
    const colored = formatServerList(markerState(), undefined, { colors: true, current });
    assert.equal(colored.replace(/\x1b\[[0-9;]*m/g, ""), plain);
  });

  it("marks the first line of two-line rows and keeps continuations at four spaces", () => {
    // A long parent extra forces the two-line layout at narrow widths.
    const state = makeState([
      {
        server: makeServer({ name: "gpu" }),
        ok: true,
        latencyMs: 3,
        models: [
          makeModel({
            status: "loaded",
            raw: makeBasaltModel({ id: "a-very-long-active-model-id", running: 1 }),
            parent: "base-parent-with-long-name",
          }),
        ],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 1,
        syncedAt: Date.now(),
      },
    ]);
    const output = formatServerList(
      state,
      undefined,
      { width: 40, current: { provider: "gpu", id: "a-very-long-active-model-id" } },
    );
    const lines = output.split("\n");
    assert.equal(lines[1].startsWith("▸ ●"), true);
    // The continuation line keeps the plain four-space indent.
    const continuation = lines.find((line) => line.startsWith("    "));
    assert.ok(continuation);
    assert.equal(continuation.startsWith("▸"), false);
    for (const line of lines) {
      assert.ok(displayWidth(line) <= 40);
    }
  });

  it("stays within narrow width budgets with the marker", () => {
    for (const width of [12, 20, 30, 40]) {
      const output = formatServerList(markerState(), undefined, { width, current });
      for (const line of output.split("\n")) {
        assert.ok(
          displayWidth(line) <= width,
          `line exceeds ${width}: ${displayWidth(line)} cols: ${line}`,
        );
      }
    }
  });

  it("marks the active catalog row only for the matching provider+id", () => {
    const state = makeState([
      {
        server: makeServer({ name: "gpu", baseUrl: "http://gpu.local:8080" }),
        ok: true,
        latencyMs: 3,
        models: [
          makeModel({ status: "loaded", raw: makeBasaltModel({ id: "Qwen4" }) }),
          makeModel({ status: "unloaded", raw: makeBasaltModel({ id: "cold" }) }),
        ],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 2,
        syncedAt: Date.now(),
      },
      {
        server: makeServer({ name: "other", baseUrl: "http://other.local:8080" }),
        ok: true,
        latencyMs: 4,
        models: [makeModel({ status: "loaded", raw: makeBasaltModel({ id: "cold" }) })],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 1,
        syncedAt: Date.now(),
      },
    ]);

    const plain = formatModelCatalog(state);
    assert.equal(plain.includes("▸"), false);

    const marked = formatModelCatalog(state, { current: { provider: "gpu", id: "cold" } });
    const markedLines = marked.split("\n");
    const active = markedLines.filter((line) => line.startsWith("▸ "));
    assert.equal(active.length, 1);
    assert.match(active[0], /▸ ○ cold/);
    // other/cold keeps the plain prefix.
    const otherSection = marked.split("\n\n")[1];
    assert.ok(otherSection.includes("\n  ● cold"));
    assert.equal(otherSection.includes("▸"), false);

    // Absent or unmatched current leaves the output byte-identical.
    assert.equal(formatModelCatalog(state, {}), plain);
    assert.equal(
      formatModelCatalog(state, { current: { provider: "cpu", id: "cold" } }),
      plain,
    );
    assert.equal(
      formatModelCatalog(state, { current: { provider: "gpu", id: "nope" } }),
      plain,
    );

    // Colored stripping matches plain with the marker present.
    const colored = formatModelCatalog(state, {
      colors: true,
      current: { provider: "gpu", id: "Qwen4" },
    });
    assert.equal(colored.replace(/\x1b\[[0-9;]*m/g, ""), formatModelCatalog(state, {
      current: { provider: "gpu", id: "Qwen4" },
    }));

    // Narrow widths stay within budget with the marker.
    for (const width of [20, 30, 40]) {
      const narrow = formatModelCatalog(state, {
        width,
        current: { provider: "gpu", id: "cold" },
      });
      for (const line of narrow.split("\n")) {
        assert.ok(
          displayWidth(line) <= width,
          `line exceeds ${width}: ${displayWidth(line)} cols: ${line}`,
        );
      }
    }
  });
});

describe("Basalt notification marker", () => {
  it("uses orange on a 256-color terminal and supports plain output", () => {
    const env = { TERM: "xterm-256color", LANG: "it_IT.UTF-8" };
    assert.equal(notificationMarker(env, 256), "\x1b[38;5;208m⬢\x1b[39m");
    assert.equal(notificationMarker({ ...env, NO_COLOR: "1" }, 256), "⬢");
    assert.equal(notificationMarker(env, 0), "⬢");
    assert.equal(notificationMarker({ ...env, TERM: "dumb" }, 256), "*");
    assert.equal(notificationMarker({ ...env, LC_ALL: "C" }, 256), "*");
  });
});

it("prefixes all Basalt notifications and preserves severity", () => {
  for (const severity of ["info", "warning", "error"] as const) {
    const messages: string[] = [];
    notify({
      mode: "rpc",
      ui: {
        notify(message, level) {
          assert.equal(level, severity);
          messages.push(message);
        },
        async select() { return undefined; },
        async input() { return undefined; },
        async confirm() { return false; },
      },
    }, "Example", severity);
    assert.deepEqual(messages, [`${notificationMarker(process.env, 0)} Basalt: Example`]);
  }
});

describe("isTui / isNonTui", () => {
  function ctx(overrides: { mode?: string; hasUI?: boolean; uiMode?: string } = {}): PiCommandContext {
    return {
      ...(overrides.mode !== undefined ? { mode: overrides.mode } : {}),
      ...(overrides.hasUI !== undefined ? { hasUI: overrides.hasUI } : {}),
      ui: {
        ...(overrides.uiMode !== undefined ? { mode: overrides.uiMode } : {}),
        notify() {},
        async select() { return undefined; },
        async input() { return undefined; },
        async confirm() { return false; },
      },
    };
  }

  it("handles ctx.mode, ctx.ui.mode fallback, hasUI === false, rpc, and undefined", () => {
    const tui = ctx({ mode: "tui" });
    assert.equal(isTui(tui), true);
    assert.equal(isNonTui(tui), false);

    const uiFallback = ctx({ uiMode: "tui" });
    assert.equal(isTui(uiFallback), true);
    assert.equal(isNonTui(uiFallback), false);

    const disabledUi = ctx({ mode: "tui", hasUI: false });
    assert.equal(isTui(disabledUi), false);
    assert.equal(isNonTui(disabledUi), true);

    const rpc = ctx({ mode: "rpc" });
    assert.equal(isTui(rpc), false);
    assert.equal(isNonTui(rpc), true);

    const unknown = ctx();
    assert.equal(isTui(unknown), false);
    assert.equal(isNonTui(unknown), false);
  });
});
