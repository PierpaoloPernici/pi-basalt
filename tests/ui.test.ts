import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  BasaltRuntimeState,
  BasaltServerConfig,
  MappedBasaltModel,
  ServerSyncResult,
} from "../src/types.ts";
import type { ModelEntry } from "../src/ui.ts";
import {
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
        "  ● lora-1  64K/16K  text,img,vid (video off in Pi)  efforts=[low,high]  parent=base-qwen  run=1 queue=3",
        "  ☾ sleepy  32K/16K  asleep  text  no-reasoning",
        "  ○ cold  32K/16K  unloaded  text  no-reasoning",
        "  ◐ booting  32K/16K  starting  text  no-reasoning",
        "  skipped (failed):",
        "  ✕ broken-1 (OOM)",
        "  ✕ broken-2",
        "  hint: model(s) starting; run /basalt refresh when ready.",
        "",
        "[basalt] http://down.local:9000 — error: connection refused (42ms, api=openai-completions)",
      ].join("\n"),
    );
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
