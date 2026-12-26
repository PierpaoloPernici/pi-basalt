import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  BasaltMetricsResponse,
  BasaltRuntimeState,
  BasaltServerConfig,
  MappedBasaltModel,
  ServerSyncResult,
} from "../src/types.ts";
import type { ModelEntry, ServerStatusExtras } from "../src/ui.ts";
import {
  formatEffortsCompact,
  formatModalities,
  notificationMarker,
  notify,
  formatModelDetails,
  formatModelPickerRow,
  formatModelStatusLabel,
  formatServerList,
  formatStatusIcon,
  sortModelsForAction,
} from "../src/ui.ts";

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
    raw: { id, ...overrides.raw },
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
      "text,img",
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
      "text,img,vid (video off in Pi)",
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
      "text,img,vid",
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
      raw: { id: "my-adapter", running: 2, queued: 5 },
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
        "Model: my-adapter",
        "Provider: work",
        "Server: work (http://127.0.0.1:8080)",
        "Status: ● loaded",
        "Context: 64K (65536) / Max output: 16K (16384)",
        "Modalities: text,img,vid (video off in Pi)",
        "Reasoning: efforts=[low,medium,high] (default: medium)",
        "Parent: base-model",
        "Queue: running=2 queued=5",
      ].join("\n"),
    );
  });

  it("omits parent and queue when absent and shows no-reasoning", () => {
    const details = formatModelDetails(makeServer(), makeModel());
    assert.equal(details.includes("Parent:"), false);
    assert.equal(details.includes("Queue:"), false);
    assert.equal(details.includes("Reasoning: no-reasoning"), true);
  });
});

describe("sortModelsForAction", () => {
  it("sorts appropriately for load, unload, and use without mutating input", () => {
    const entries: ModelEntry[] = [
      { server: makeServer({ name: "b" }), model: makeModel({ status: "loaded", raw: { id: "m-loaded" } }) },
      { server: makeServer({ name: "a" }), model: makeModel({ status: "mystery", raw: { id: "m-other" } }) },
      { server: makeServer({ name: "b" }), model: makeModel({ status: "unloaded", raw: { id: "m-unloaded" } }) },
      { server: makeServer({ name: "a" }), model: makeModel({ status: "loaded", asleep: true, raw: { id: "m-asleep" } }) },
      { server: makeServer({ name: "a" }), model: makeModel({ status: "starting", raw: { id: "m-starting" } }) },
      { server: makeServer({ name: "a" }), model: makeModel({ status: "loading", raw: { id: "m-loading" } }) },
      { server: makeServer({ name: "a" }), model: makeModel({ status: "loaded", raw: { id: "m-loaded-a" } }) },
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
          raw: { id: "lora-1", running: 1, queued: 3 },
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
          raw: { id: "sleepy" },
        }),
        makeModel({
          status: "unloaded",
          raw: { id: "cold" },
        }),
        makeModel({
          status: "starting",
          raw: { id: "booting" },
        }),
      ],
      skippedFailed: [
        { id: "broken-1", status: { value: "failed", error: "OOM" } },
        { id: "broken-2", status: { value: "failed" } },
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
      error: "connection refused",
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

    assert.equal(
      output,
      [
        "[gpu] http://gpu.local:8080 — ok (12ms, api=openai-responses)",
        "  ● lora-1   64K/16K            text,img,vid (off)  efforts=[l·h]  parent=base-qwen  run=1 queue=3",
        "  ☾ sleepy   32K/16K  asleep    text                no-reasoning",
        "  ○ cold     32K/16K  unloaded  text                no-reasoning",
        "  ◐ booting  32K/16K  starting  text                no-reasoning",
        "  skipped (failed):",
        "  ✕ broken-1 (OOM)",
        "  ✕ broken-2",
        "  hint: model(s) starting; run /basalt refresh when ready.",
        "",
        "[basalt] http://down.local:9000 — error: connection refused (42ms, api=openai-completions)",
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
            makeModel({ status: "unloaded", raw: { id: "a" } }),
            makeModel({ status: "loaded", raw: { id: "a-much-longer-model-id" } }),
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
});

describe("formatServerList colors", () => {
  function colorState(): BasaltRuntimeState {
    return makeState([
      {
        server: makeServer({ name: "gpu" }),
        ok: true,
        latencyMs: 3,
        models: [
          makeModel({ status: "loaded", raw: { id: "hot" } }),
          makeModel({ status: "unloaded", raw: { id: "cold" } }),
          makeModel({ status: "starting", raw: { id: "warm" } }),
          makeModel({ status: "loaded", asleep: true, raw: { id: "sleepy" } }),
        ],
        skippedFailed: [{ id: "broken", status: { value: "failed", error: "OOM" } }],
        hasStarting: true,
        registeredCount: 4,
        syncedAt: Date.now(),
      },
    ]);
  }

  it("emits distinct ANSI colors per state only when enabled", () => {
    const plain = formatServerList(colorState());
    assert.equal(plain.includes("\x1b["), false);

    const colored = formatServerList(colorState(), undefined, { colors: true });
    // loaded green, unloaded gray, starting yellow, asleep cyan, failed red.
    assert.match(colored, /\x1b\[32m● hot\x1b\[0m/);
    assert.match(colored, /\x1b\[90m○ cold\x1b\[0m/);
    assert.match(colored, /\x1b\[33m◐ warm\x1b\[0m/);
    assert.match(colored, /\x1b\[36m☾ sleepy\x1b\[0m/);
    assert.match(colored, /\x1b\[31m✕\x1b\[0m broken/);
  });

  it("aligns columns using visible width, not escape sequences", () => {
    const colored = formatServerList(colorState(), undefined, { colors: true });
    const stripped = colored.replace(/\x1b\[[0-9;]*m/g, "");
    assert.equal(stripped, formatServerList(colorState()));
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

  function extrasFor(metrics?: BasaltMetricsResponse, metricsError?: string): Map<string, ServerStatusExtras> {
    const map = new Map<string, ServerStatusExtras>();
    map.set("gpu", { metrics, metricsError });
    return map;
  }

  const header = "[gpu] http://gpu.local:8080 — ok (7ms, api=openai-completions)";

  it("keeps output identical when extras is absent or has no entry for the server", () => {
    const plain = formatServerList(singleState());
    assert.equal(plain.startsWith(header), true);

    const otherExtras = new Map<string, ServerStatusExtras>();
    otherExtras.set("elsewhere", { metrics: { machine: { gpu: { used_mib: 100, total_mib: 200 } } } });
    assert.equal(formatServerList(singleState(), otherExtras), plain);

    const emptyMetricsExtras = new Map<string, ServerStatusExtras>();
    emptyMetricsExtras.set("gpu", {});
    assert.equal(formatServerList(singleState(), emptyMetricsExtras), plain);
  });

  it("renders the full VRAM line with all fields present", () => {
    const output = formatServerList(
      singleState(),
      extrasFor({
        vram: { reserve_mib: 512 },
        machine: { gpu: { used_mib: 18636.8, total_mib: 24576, util_pct: 12, temp_c: 43 } },
      }),
    );
    const lines = output.split("\n");
    assert.equal(lines[0], header);
    assert.equal(lines[1], "  VRAM 18.2/24.0 GiB · reserve 512 MiB · 43°C · 12% util");
  });

  it("reads GPU readings from the console hardware snapshot in bytes", () => {
    // Shape returned by the live server's /metrics: hardware.gpus[] with
    // byte counts and percent readings, no machine.gpu or vram block.
    const output = formatServerList(
      singleState(),
      extrasFor({
        hardware: {
          gpus: [{
            index: 0,
            util: 0,
            mem_used: 27486650368,
            mem_total: 34190917632,
            temp: 27,
            power: 9.734,
          }],
        },
        hardware_static: { gpus: [{ index: 0, name: "NVIDIA GeForce RTX 5090" }] },
        engine: { vram_free_mib: 6450, vram_elastic: true },
      }),
    );
    const lines = output.split("\n");
    assert.equal(lines[0], header);
    assert.equal(lines[1], "  VRAM 25.6/31.8 GiB · 27°C · 0% util");
  });

  it("prefers machine.gpu fields and falls back to hardware.gpus for the rest", () => {
    const output = formatServerList(
      singleState(),
      extrasFor({
        machine: { gpu: { used_mib: 1024, total_mib: 2048 } },
        hardware: { gpus: [{ mem_used: 1, mem_total: 2, temp: 40, util: 33 }] },
      }),
    );
    assert.equal(
      output.split("\n")[1],
      "  VRAM 1.0/2.0 GiB · 40°C · 33% util",
    );
  });

  it("omits missing, zero, or invalid used/total and temp/util parts", () => {
    // No gpu object at all: only reserve shows.
    const noGpu = formatServerList(singleState(), extrasFor({ vram: { reserve: 256 } }));
    assert.equal(noGpu.split("\n")[1], "  VRAM reserve 256 MiB");

    // Zero/invalid used or total: used/total part omitted, rest kept.
    const junk = formatServerList(
      singleState(),
      extrasFor({
        machine: { gpu: { used_mib: 0, total_mib: Number.NaN, temp_c: 55, util_pct: 80 } },
      }),
    );
    assert.equal(junk.split("\n")[1], "  VRAM 55°C · 80% util");

    // Everything missing/invalid: no VRAM line at all.
    const nothing = formatServerList(
      singleState(),
      extrasFor({ machine: { gpu: { used_mib: null, total_mib: null, temp_c: null, util_pct: null } } }),
    );
    assert.equal(nothing, header);

    // Completely empty metrics: no VRAM line.
    assert.equal(formatServerList(singleState(), extrasFor({})), header);
  });

  it("validates metric ranges and drops out-of-range values", () => {
    // util outside 0..100 and temp outside -100..200 are dropped.
    const outOfRange = formatServerList(
      singleState(),
      extrasFor({ machine: { gpu: { used_mib: 1000, total_mib: 2000, temp_c: 250, util_pct: 140 } } }),
    );
    assert.equal(outOfRange.split("\n")[1], "  VRAM 1.0/2.0 GiB");

    // Negative temp below -100 is dropped entirely.
    const coldJunk = formatServerList(singleState(), extrasFor({ machine: { gpu: { temp_c: -150 } } }));
    assert.equal(coldJunk, header);

    // Boundaries are inclusive.
    const boundaries = formatServerList(
      singleState(),
      extrasFor({ vram: { reserve_mib: 0 }, machine: { gpu: { temp_c: -100, util_pct: 100 } } }),
    );
    assert.equal(boundaries.split("\n")[1], "  VRAM reserve 0 MiB · -100°C · 100% util");

    // A negative reserve is dropped.
    const negativeReserve = formatServerList(singleState(), extrasFor({ vram: { reserve_mib: -5 } }));
    assert.equal(negativeReserve, header);

    // util exactly 0 is still valid.
    const zeroUtil = formatServerList(singleState(), extrasFor({ machine: { gpu: { util_pct: 0 } } }));
    assert.equal(zeroUtil.split("\n")[1], "  VRAM 0% util");
  });

  it("reads reserve from tolerant vram shapes", () => {
    const applied = formatServerList(
      singleState(),
      extrasFor({ vram: { applied: { reserve_mib: 1024 } } }),
    );
    assert.equal(applied.split("\n")[1], "  VRAM reserve 1024 MiB");

    const bad = formatServerList(
      singleState(),
      extrasFor({ vram: { reserve_mib: "lots", applied: "nonsense" } }),
    );
    assert.equal(bad, header);
  });

  it("shows the error placeholder instead of VRAM data and never throws", () => {
    const output = formatServerList(
      singleState(),
      extrasFor({ machine: { gpu: { used_mib: 100, total_mib: 200 } } }, "timeout"),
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
        models: [makeModel({ raw: { id: "m1" } })],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 1,
        syncedAt: Date.now(),
      },
    ]);
    const output = formatServerList(
      state,
      extrasFor({ machine: { gpu: { name: secret, used_mib: 1024, total_mib: 2048 } } }),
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
          makeModel({ status: "unloaded", raw: { id: "cold-model", parked_mib: 2048 } }),
          makeModel({ raw: { id: "hot-model", running: 1, queued: 0 } }),
          makeModel({ raw: { id: "plain-model" } }),
        ],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 3,
        syncedAt: Date.now(),
      },
    ]);
    const output = formatServerList(state);
    const lines = output.split("\n");
    assert.equal(lines[1], "  ○ cold-model   32K/16K  unloaded  text  no-reasoning  parked=2048MiB");
    assert.equal(lines[2], "  ● hot-model    32K/16K            text  no-reasoning  run=1 queue=0");
    assert.equal(lines[3], "  ● plain-model  32K/16K            text  no-reasoning");
  });

  it("omits parked=0MiB from model extras", () => {
    const state = makeState([
      {
        server: makeServer({ name: "gpu", baseUrl: "http://gpu.local:8080" }),
        ok: true,
        latencyMs: 7,
        models: [
          makeModel({ raw: { id: "zero-parked", parked_mib: 0 } }),
          makeModel({ raw: { id: "parked", parked_mib: 512 } }),
        ],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 2,
        syncedAt: Date.now(),
      },
    ]);
    const output = formatServerList(state);
    const lines = output.split("\n");
    assert.equal(lines[1], "  ● zero-parked  32K/16K  text  no-reasoning");
    assert.equal(lines[2], "  ● parked       32K/16K  text  no-reasoning  parked=512MiB");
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
