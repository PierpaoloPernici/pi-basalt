import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_API_PROTOCOL,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS_CAP,
  buildProviderConfig,
  buildThinkingLevelMap,
  computeMaxTokens,
  formatContextLabel,
  formatModelDisplayName,
  formatProviderId,
  mapBasaltModel,
  mapBasaltModels,
} from "../src/mapper.ts";
import type { BasaltServerConfig } from "../src/types.ts";
import { makeBasaltModel } from "./helpers/basalt-model.ts";

const baseServer: BasaltServerConfig = {
  name: "basalt-local",
  baseUrl: "http://127.0.0.1:8080",
};

describe("computeMaxTokens", () => {
  it("returns contextWindow for small contexts <= 1024", () => {
    assert.equal(computeMaxTokens(512), 512);
    assert.equal(computeMaxTokens(1024), 1024);
  });

  it("computes half context floored to at least 1024 and capped by default cap", () => {
    assert.equal(computeMaxTokens(1500), 1024);
    assert.equal(computeMaxTokens(16384), 8192);
    assert.equal(computeMaxTokens(131072), DEFAULT_MAX_TOKENS_CAP);
  });

  it("respects custom maxTokensCap", () => {
    assert.equal(computeMaxTokens(65536, 4096), 4096);
    assert.equal(computeMaxTokens(4096, 8192), 2048);
  });

  it("applies positive finite override clamped to contextWindow", () => {
    assert.equal(computeMaxTokens(8192, 4096, 2048), 2048);
    assert.equal(computeMaxTokens(8192, 4096, 12000), 8192);
    assert.equal(computeMaxTokens(8192, 4096, 0), 4096);
    assert.equal(computeMaxTokens(8192, 4096, Number.NaN), 4096);
  });
});

describe("buildThinkingLevelMap", () => {
  it("returns undefined for empty or none-only efforts", () => {
    assert.equal(buildThinkingLevelMap([]), undefined);
    assert.equal(buildThinkingLevelMap(["none"]), undefined);
    assert.equal(buildThinkingLevelMap(["  NONE  ", ""]), undefined);
  });

  it("preserves max and hides unsupported levels for Mistral", () => {
    assert.deepEqual(buildThinkingLevelMap([" Max ", "high", "low", "low"]), {
      off: null,
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: "max",
    });
  });

  it("maps off to none and hides unsupported levels for Qwen", () => {
    assert.deepEqual(buildThinkingLevelMap(["xhigh", "medium", "low", "none"]), {
      off: "none",
      minimal: null,
      low: "low",
      medium: "medium",
      high: null,
      xhigh: "xhigh",
      max: null,
    });
  });

  it("maps a literal off and minimal effort when advertised", () => {
    assert.equal(buildThinkingLevelMap(["off"]), undefined);
    assert.deepEqual(buildThinkingLevelMap(["off", "minimal"]), {
      off: "off",
      minimal: "minimal",
      low: null,
      medium: null,
      high: null,
      xhigh: null,
      max: null,
    });
  });

  it("exposes the first custom effort as high when no standard level matches", () => {
    assert.deepEqual(buildThinkingLevelMap(["none", "Deep", "Turbo"]), {
      off: "none",
      minimal: null,
      low: null,
      medium: null,
      high: "deep",
      xhigh: null,
      max: null,
    });
  });
});

describe("format helpers", () => {
  it("formatProviderId returns trimmed server name without adding a prefix", () => {
    assert.equal(formatProviderId("basalt"), "basalt");
    assert.equal(formatProviderId("basalt-gpu"), "basalt-gpu");
    assert.equal(formatProviderId("Basalt_local"), "Basalt_local");
    assert.equal(formatProviderId("HOLODECK"), "HOLODECK");
    assert.equal(formatProviderId("  gpu  "), "gpu");
  });

  it("formatContextLabel formats K, M, and raw token counts cleanly", () => {
    assert.equal(formatContextLabel(512), "512");
    assert.equal(formatContextLabel(32768), "32K");
    assert.equal(formatContextLabel(262144), "256K");
    assert.equal(formatContextLabel(1048576), "1M");
    assert.equal(formatContextLabel(1_000_000), "1M");
    assert.equal(formatContextLabel(1_500_000), "1.5M");
    assert.equal(formatContextLabel(20000), "20K");
  });

  it("formatModelDisplayName puts the state icon and label first", () => {
    assert.equal(
      formatModelDisplayName({
        contextWindow: 32768,
        hasImage: false,
        hasVideo: false,
        reasoning: false,
        status: "loaded",
        asleep: false,
      }),
      "● Basalt · 32K",
    );
    assert.equal(
      formatModelDisplayName({
        contextWindow: 1048576,
        hasImage: true,
        hasVideo: false,
        reasoning: true,
        status: "loaded",
        asleep: false,
      }),
      "● Basalt · 1M · img · think",
    );
    assert.equal(
      formatModelDisplayName({
        contextWindow: 262144,
        hasImage: true,
        hasVideo: true,
        reasoning: true,
        status: "loaded",
        asleep: false,
      }),
      "● Basalt · 256K · img · vid · think",
    );
    assert.equal(
      formatModelDisplayName({
        contextWindow: 65536,
        hasImage: false,
        hasVideo: false,
        reasoning: false,
        status: "unloaded",
        asleep: false,
      }),
      "○ unloaded · Basalt · 64K",
    );
    assert.equal(
      formatModelDisplayName({
        contextWindow: 262144,
        hasImage: true,
        hasVideo: false,
        reasoning: true,
        status: "loaded",
        asleep: true,
      }),
      "☾ asleep · Basalt · 256K · img · think",
    );
    assert.equal(
      formatModelDisplayName({
        contextWindow: 32768,
        hasImage: false,
        hasVideo: false,
        reasoning: false,
        status: "starting",
        asleep: false,
      }),
      "◐ starting · Basalt · 32K",
    );
    assert.equal(
      formatModelDisplayName({
        contextWindow: 32768,
        hasImage: false,
        hasVideo: false,
        reasoning: false,
        status: "asleep",
        asleep: false,
      }),
      "☾ asleep · Basalt · 32K",
    );
    const weird = formatModelDisplayName({
      contextWindow: 32768,
      hasImage: false,
      hasVideo: false,
      reasoning: false,
      status: "unloaded\u001b[31m",
      asleep: false,
    });
    assert.equal(weird.includes("\u001b"), false, "no ANSI escapes in the display name");
    assert.equal(weird, "? unloaded [31m · Basalt · 32K");
  });
});

describe("mapBasaltModel", () => {
  it("maps text-only model with defaults", () => {
    const model = makeBasaltModel({ id: "qwen-text" });
    const mapped = mapBasaltModel(model, baseServer);
    assert.ok(mapped);
    assert.equal(mapped.status, "loaded");
    assert.equal(mapped.hasImage, false);
    assert.equal(mapped.hasVideo, false);
    assert.equal(mapped.asleep, false);
    assert.equal(mapped.config.id, "qwen-text");
    assert.equal(mapped.config.name, "● Basalt · 32K");
    assert.equal(mapped.config.type, "chat");
    assert.equal(mapped.config.api, DEFAULT_API_PROTOCOL);
    assert.equal(mapped.config.reasoning, false);
    assert.equal(mapped.config.thinkingLevelMap, undefined);
    assert.deepEqual(mapped.config.input, ["text"]);
    assert.equal(mapped.config.contextWindow, DEFAULT_CONTEXT_WINDOW);
    assert.equal(mapped.config.maxTokens, computeMaxTokens(DEFAULT_CONTEXT_WINDOW));
    assert.deepEqual(mapped.config.cost, {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    assert.deepEqual(mapped.config.compat, {
      supportsStore: false,
      supportsDeveloperRole: true,
      sendSessionAffinityHeaders: true,
    });
  });

  it("handles vision + video with and without includeVideoModality", () => {
    const model = makeBasaltModel({
      id: "vl-model",
      inputModalities: ["TEXT", "Image", "Video"],
      contextLength: 16384,
    });

    const withoutVideo = mapBasaltModel(model, baseServer);
    assert.ok(withoutVideo);
    assert.equal(withoutVideo.hasImage, true);
    assert.equal(withoutVideo.hasVideo, true);
    assert.deepEqual(withoutVideo.config.input, ["text", "image"]);

    const withVideo = mapBasaltModel(model, {
      ...baseServer,
      includeVideoModality: true,
    });
    assert.ok(withVideo);
    assert.equal(withVideo.hasImage, true);
    assert.equal(withVideo.hasVideo, true);
    assert.deepEqual(withVideo.config.input, ["text", "image", "video"]);
  });

  it("handles reasoning multi-tier, none, and null defaultEffort", () => {
    const multiModel = makeBasaltModel({
      id: "reasoner",
      reasoning: {
        supportedEfforts: ["xhigh", "high", "medium", "low", "none"],
        defaultEffort: "medium",
      },
    });
    const multi = mapBasaltModel(multiModel, baseServer);
    assert.ok(multi);
    assert.equal(multi.config.reasoning, true);
    assert.equal(multi.defaultEffort, "medium");
    assert.deepEqual(multi.config.thinkingLevelMap, {
      off: "none",
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: null,
    });

    const noneModel = makeBasaltModel({
      id: "non-reasoner",
      reasoning: {
        supportedEfforts: ["none"],
        defaultEffort: null,
      },
    });
    const nonReasoner = mapBasaltModel(noneModel, baseServer);
    assert.ok(nonReasoner);
    assert.equal(nonReasoner.config.reasoning, false);
    assert.equal(nonReasoner.defaultEffort, null);
    assert.equal(nonReasoner.config.thinkingLevelMap, undefined);

    const nullModel = makeBasaltModel({ id: "no-reasoning" });
    const noReasoning = mapBasaltModel(nullModel, baseServer);
    assert.ok(noReasoning);
    assert.equal(noReasoning.config.reasoning, false);
    assert.equal(noReasoning.defaultEffort, null);
    assert.deepEqual(noReasoning.supportedEfforts, []);
  });

  it("skips failed models and toggles unloaded and asleep models", () => {
    const failedModel = makeBasaltModel({
      id: "broken",
      state: "failed",
      stateRaw: "failed",
      stateError: "OOM",
    });
    assert.equal(mapBasaltModel(failedModel, baseServer), null);

    const unloadedModel = makeBasaltModel({
      id: "parked",
      state: "unloaded",
      stateRaw: "unloaded",
    });
    const asleepLoadedModel = makeBasaltModel({
      id: "napping",
      state: "loaded",
      stateRaw: "loaded",
      asleep: true,
    });

    // Default (includeUnloaded unset) and includeUnloaded: true include both.
    assert.ok(mapBasaltModel(unloadedModel, baseServer));
    const includedAsleep = mapBasaltModel(asleepLoadedModel, baseServer);
    assert.ok(includedAsleep);
    assert.equal(includedAsleep.asleep, true);
    assert.ok(mapBasaltModel(unloadedModel, { ...baseServer, includeUnloaded: true }));
    assert.ok(mapBasaltModel(asleepLoadedModel, { ...baseServer, includeUnloaded: true }));

    // includeUnloaded: false filters both unloaded and asleep models.
    assert.equal(
      mapBasaltModel(unloadedModel, { ...baseServer, includeUnloaded: false }),
      null,
    );
    assert.equal(
      mapBasaltModel(asleepLoadedModel, { ...baseServer, includeUnloaded: false }),
      null,
    );
  });

  it("preserves kv and card metadata with secret redaction", () => {
    const mapped = mapBasaltModel(makeBasaltModel({
      id: "meta-model",
      kv: { supported: ["fp8", "int8"], default: "fp8", experimental: [] },
      card: { gpus: 1, gpuIds: [0], kv: "int8", slots: 8, video: false },
    }), baseServer);
    assert.ok(mapped);
    assert.deepEqual(mapped.raw.kv, {
      supported: ["fp8", "int8"],
      default: "fp8",
      experimental: [],
    });
    assert.deepEqual(mapped.raw.card, {
      gpus: 1,
      gpuIds: [0],
      kv: "int8",
      slots: 8,
      video: false,
    });

    const redacted = mapBasaltModel(makeBasaltModel({
      id: "secret-meta",
      kv: {
        supported: ["sk-secret", "fp8"],
        default: "sk-secret",
        experimental: ["exp-sk-secret"],
      },
      card: {
        gpus: 1,
        gpuIds: [0],
        kv: "sk-secret",
        slots: 8,
        video: true,
      },
    }), baseServer, ["sk-secret"]);
    assert.ok(redacted);
    assert.deepEqual(redacted.raw.kv, {
      supported: ["[REDACTED]", "fp8"],
      default: "[REDACTED]",
      experimental: ["exp-[REDACTED]"],
    });
    assert.deepEqual(redacted.raw.card, {
      gpus: 1,
      gpuIds: [0],
      kv: "[REDACTED]",
      slots: 8,
      video: true,
    });
    assert.equal(redacted.hasVideo, true);
    assert.equal(JSON.stringify(redacted).includes("sk-secret"), false);
  });

  it("preserves parent adapter and applies modelOverrides", () => {
    const model = makeBasaltModel({
      id: "lora-adapter",
      parent: "base-model",
      contextLength: 65536,
      reasoning: { supportedEfforts: ["high"], defaultEffort: null },
    });

    const mapped = mapBasaltModel(model, {
      ...baseServer,
      api: "openai-responses",
      modelOverrides: {
        "lora-adapter": {
          name: "Custom LoRA",
          contextWindow: 12000,
          maxTokens: 3000,
          reasoning: false,
        },
      },
    });
    assert.ok(mapped);
    assert.equal(mapped.parent, "base-model");
    assert.equal(mapped.config.name, "Custom LoRA");
    assert.equal(mapped.config.contextWindow, 12000);
    assert.equal(mapped.config.maxTokens, 3000);
    assert.equal(mapped.config.reasoning, false);
    assert.equal(mapped.config.thinkingLevelMap, undefined);
    assert.equal(mapped.config.compat, undefined);

    const fromContextLength = mapBasaltModel(model, baseServer);
    assert.ok(fromContextLength);
    assert.equal(fromContextLength.config.contextWindow, 65536);
  });
});

describe("mapBasaltModels", () => {
  it("separates failed models, filters unloaded and asleep models, and detects starting status", () => {
    const models = [
      makeBasaltModel({ id: "ready", state: "loaded", stateRaw: "loaded" }),
      makeBasaltModel({ id: "booting", state: "starting", stateRaw: "starting" }),
      makeBasaltModel({ id: "dead", state: "failed", stateRaw: "failed", stateError: "bad weights" }),
      makeBasaltModel({ id: "cold", state: "unloaded", stateRaw: "unloaded" }),
      makeBasaltModel({ id: "napping", state: "loaded", stateRaw: "loaded", asleep: true }),
    ];

    const res = mapBasaltModels(models, { ...baseServer, includeUnloaded: false });
    assert.deepEqual(
      res.mapped.map((m) => m.config.id),
      ["ready", "booting"],
    );
    assert.deepEqual(
      res.skippedFailed.map((m) => m.id),
      ["dead"],
    );
    assert.equal(res.hasStarting, true);

    const includedDefault = mapBasaltModels(models, baseServer);
    assert.deepEqual(
      includedDefault.mapped.map((m) => m.config.id),
      ["ready", "booting", "cold", "napping"],
    );
    const includedExplicit = mapBasaltModels(models, { ...baseServer, includeUnloaded: true });
    assert.deepEqual(
      includedExplicit.mapped.map((m) => m.config.id),
      ["ready", "booting", "cold", "napping"],
    );

    const noStart = mapBasaltModels([makeBasaltModel({ id: "ok" })], baseServer);
    assert.equal(noStart.hasStarting, false);
  });

  it("redacts configured and resolved secrets echoed in status errors", () => {
    const models = [
      makeBasaltModel({ id: "ready", state: "loaded", stateRaw: "loaded" }),
      makeBasaltModel({
        id: "dead",
        state: "failed",
        stateRaw: "failed",
        stateError: "auth failed for sk-literal-123 and hdr-secret-value",
      }),
      makeBasaltModel({
        id: "warned",
        state: "loaded",
        stateRaw: "loaded",
        stateError: "degraded with hdr-secret-value",
      }),
    ];

    // Without secrets the errors pass through untouched (existing callers).
    const plain = mapBasaltModels(models, baseServer);
    assert.equal(
      plain.skippedFailed[0]?.stateError,
      "auth failed for sk-literal-123 and hdr-secret-value",
    );

    const res = mapBasaltModels(models, baseServer, [
      "sk-literal-123",
      "hdr-secret-value",
    ]);
    // Failed rows keep their place but lose the echoed credentials.
    assert.deepEqual(
      res.skippedFailed.map((m) => m.id),
      ["dead"],
    );
    assert.equal(
      res.skippedFailed[0]?.stateError,
      "auth failed for [REDACTED] and [REDACTED]",
    );
    // Mapped rows carrying a status error are redacted too, raw included.
    const warned = res.mapped.find((m) => m.config.id === "warned");
    assert.ok(warned);
    assert.equal(warned.statusError, "degraded with [REDACTED]");
    assert.equal(warned.raw.stateError, "degraded with [REDACTED]");
    // The secret never survives anywhere in the mapped output.
    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes("sk-literal-123"), false);
    assert.equal(serialized.includes("hdr-secret-value"), false);
  });

  it("redacts secrets in single-row mapping via the optional argument", () => {
    const model = makeBasaltModel({
      id: "warned",
      state: "loaded",
      stateRaw: "loaded",
      stateError: "key sk-one leaked",
    });
    const mapped = mapBasaltModel(model, baseServer, ["sk-one"]);
    assert.ok(mapped);
    assert.equal(mapped.statusError, "key [REDACTED] leaked");
    // Without secrets the behavior is unchanged.
    const plain = mapBasaltModel(model, baseServer);
    assert.ok(plain);
    assert.equal(plain.statusError, "key sk-one leaked");
  });

  it("drops rows whose id or parent contains a secret, including failed rows", () => {
    const secrets = ["sk-secret-abc"];
    const secretId = makeBasaltModel({ id: "model-sk-secret-abc", state: "loaded", stateRaw: "loaded" });
    const secretParent = makeBasaltModel({ id: "adapter", parent: "base-sk-secret-abc", state: "loaded", stateRaw: "loaded" });
    const failedSecretId = makeBasaltModel({ id: "broken-sk-secret-abc", state: "failed", stateRaw: "failed", stateError: "boom" });
    const failedSecretParent = makeBasaltModel({ id: "broken-adapter", parent: "sk-secret-abc", state: "failed", stateRaw: "failed", stateError: "boom" });
    const clean = makeBasaltModel({ id: "clean", state: "loaded", stateRaw: "loaded" });
    const cleanFailed = makeBasaltModel({ id: "clean-failed", state: "failed", stateRaw: "failed", stateError: "OOM" });

    assert.equal(mapBasaltModel(secretId, baseServer, secrets), null);
    assert.equal(mapBasaltModel(secretParent, baseServer, secrets), null);
    assert.equal(mapBasaltModel(failedSecretId, baseServer, secrets), null);
    assert.equal(mapBasaltModel(failedSecretParent, baseServer, secrets), null);

    const res = mapBasaltModels(
      [secretId, secretParent, failedSecretId, failedSecretParent, clean, cleanFailed],
      baseServer,
      secrets,
    );
    assert.deepEqual(
      res.mapped.map((m) => m.config.id),
      ["clean"],
    );
    assert.deepEqual(
      res.skippedFailed.map((m) => m.id),
      ["clean-failed"],
    );
    assert.equal(JSON.stringify(res).includes("sk-secret-abc"), false);
  });

  it("redacts secrets in stateRaw, stateError, supportedEfforts, and defaultEffort", () => {
    const secrets = ["sk-secret-xyz"];
    const model = makeBasaltModel({
      id: "leaky-fields",
      state: "unknown",
      stateRaw: "weird-sk-secret-xyz",
      stateError: "failed sk-secret-xyz",
      reasoning: {
        supportedEfforts: ["high", "effort-sk-secret-xyz"],
        defaultEffort: "sk-secret-xyz",
      },
    });

    const single = mapBasaltModel(structuredClone(model), baseServer, secrets);
    assert.ok(single);
    assert.equal(single.status, "weird-[REDACTED]");
    assert.equal(single.statusError, "failed [REDACTED]");
    assert.deepEqual(single.supportedEfforts, ["high", "effort-[REDACTED]"]);
    assert.equal(single.defaultEffort, "[REDACTED]");
    assert.equal(single.raw.stateRaw, "weird-[REDACTED]");
    assert.equal(single.raw.stateError, "failed [REDACTED]");
    assert.deepEqual(single.raw.reasoning?.supportedEfforts, ["high", "effort-[REDACTED]"]);
    assert.equal(single.raw.reasoning?.defaultEffort, "[REDACTED]");
    assert.equal(JSON.stringify(single).includes("sk-secret-xyz"), false);

    const multi = mapBasaltModels([structuredClone(model)], baseServer, secrets);
    assert.equal(multi.mapped.length, 1);
    assert.equal(multi.mapped[0].status, "weird-[REDACTED]");
    assert.equal(multi.mapped[0].statusError, "failed [REDACTED]");
    assert.deepEqual(multi.mapped[0].supportedEfforts, ["high", "effort-[REDACTED]"]);
    assert.equal(multi.mapped[0].defaultEffort, "[REDACTED]");
    assert.equal(JSON.stringify(multi).includes("sk-secret-xyz"), false);
  });
});

describe("defensive model row mapping", () => {
  it("drops rows that are not plain objects or have no valid id", () => {
    assert.equal(mapBasaltModel(undefined, baseServer), null);
    assert.equal(mapBasaltModel(null, baseServer), null);
    assert.equal(mapBasaltModel("qwen", baseServer), null);
    assert.equal(mapBasaltModel(42, baseServer), null);
    assert.equal(mapBasaltModel([], baseServer), null);
    assert.equal(mapBasaltModel({}, baseServer), null);
    assert.equal(mapBasaltModel({ id: "" }, baseServer), null);
    assert.equal(mapBasaltModel({ id: "   " }, baseServer), null);
    assert.equal(mapBasaltModel({ id: 7 }, baseServer), null);
    assert.equal(mapBasaltModel({ id: { name: "qwen" } }, baseServer), null);
  });

  it("falls back to loaded when state is unknown with blank stateRaw", () => {
    const mapped = mapBasaltModel(
      makeBasaltModel({
        id: "odd-status",
        state: "unknown",
        stateRaw: "  ",
      }),
      baseServer,
    );
    assert.ok(mapped);
    assert.equal(mapped.status, "loaded");
    assert.equal(mapped.statusError, undefined);
    assert.deepEqual(mapped.supportedEfforts, []);
    assert.equal(mapped.defaultEffort, null);
  });

  it("keeps valid normalized values: running, queued, parkedMib, asleep, parent, modalities", () => {
    const mapped = mapBasaltModel(
      makeBasaltModel({
        id: "valid",
        parent: "base-model",
        asleep: true,
        contextLength: 8192,
        inputModalities: ["Text", "IMAGE"],
        reasoning: { supportedEfforts: ["none"], defaultEffort: "none" },
        running: 2,
        queued: 0,
        parkedMib: 1536,
      }),
      baseServer,
    );
    assert.ok(mapped);
    assert.equal(mapped.parent, "base-model");
    assert.equal(mapped.asleep, true);
    assert.equal(mapped.config.contextWindow, 8192);
    assert.equal(mapped.defaultEffort, "none");
    assert.equal(mapped.hasImage, true);
    assert.equal(mapped.hasVideo, false);
    assert.deepEqual(mapped.config.input, ["text", "image"]);
    assert.equal(mapped.raw.running, 2);
    assert.equal(mapped.raw.queued, 0);
    assert.equal(mapped.raw.parkedMib, 1536);
  });

  it("mapBasaltModels drops malformed rows and keeps skippedFailed to valid ids only", () => {
    const res = mapBasaltModels(
      [
        makeBasaltModel({ id: "ok" }),
        "garbage",
        null,
        42,
        makeBasaltModel({ id: "bad", state: "failed", stateRaw: "failed", stateError: "boom" }),
        { state: "failed" },
        { id: "", state: "failed" },
        makeBasaltModel({ id: "parked", state: "unloaded", stateRaw: "unloaded" }),
      ],
      { ...baseServer, includeUnloaded: false },
    );
    assert.deepEqual(
      res.mapped.map((m) => m.config.id),
      ["ok"],
    );
    assert.deepEqual(
      res.skippedFailed.map((m) => m.id),
      ["bad"],
    );
    assert.equal(res.hasStarting, false);
  });

  it("classifies canonical statuses even when secrets match status tokens", () => {
    const secrets = ["failed", "unloaded", "starting", "load", "sk-secret-123"];
    const server = { ...baseServer, includeUnloaded: false };

    assert.equal(
      mapBasaltModel(makeBasaltModel({ id: "m1", state: "failed", stateRaw: "failed" }), server, secrets),
      null,
    );
    assert.equal(
      mapBasaltModel(makeBasaltModel({ id: "m2", state: "unloaded", stateRaw: "unloaded" }), server, secrets),
      null,
    );
    const starting = mapBasaltModel(
      makeBasaltModel({ id: "m3", state: "starting", stateRaw: "starting" }),
      server,
      secrets,
    );
    assert.ok(starting);
    assert.equal(starting.status, "starting");

    const custom = mapBasaltModel(
      makeBasaltModel({ id: "m4", state: "unknown", stateRaw: "custom-sk-secret-123" }),
      server,
      secrets,
    );
    assert.ok(custom);
    assert.equal(custom.status, "custom-[REDACTED]");

    const batch = mapBasaltModels(
      [
        makeBasaltModel({ id: "m0", state: "loaded", stateRaw: "loaded" }),
        makeBasaltModel({ id: "m1", state: "failed", stateRaw: "failed", stateError: "oops sk-secret-123" }),
        makeBasaltModel({ id: "m2", state: "unloaded", stateRaw: "unloaded" }),
        makeBasaltModel({ id: "m3", state: "starting", stateRaw: "starting" }),
        makeBasaltModel({ id: "m4", state: "unknown", stateRaw: "custom-sk-secret-123" }),
      ],
      server,
      secrets,
    );
    assert.deepEqual(
      batch.mapped.map((m) => [m.config.id, m.status]),
      [
        ["m0", "loaded"],
        ["m3", "starting"],
        ["m4", "custom-[REDACTED]"],
      ],
    );
    assert.deepEqual(
      batch.skippedFailed.map((m) => [m.id, m.stateRaw, m.stateError]),
      [["m1", "failed", "oops [REDACTED]"]],
    );
    assert.equal(batch.hasStarting, true);
  });
});

describe("buildProviderConfig", () => {
  it("orders provider models by state while preserving server order within a state", () => {
    const mapped = mapBasaltModels([
      makeBasaltModel({ id: "cold", state: "unloaded", stateRaw: "unloaded" }),
      makeBasaltModel({ id: "sleeping", state: "loaded", stateRaw: "loaded", asleep: true }),
      makeBasaltModel({ id: "starting", state: "starting", stateRaw: "starting" }),
      makeBasaltModel({ id: "ready-a", state: "loaded", stateRaw: "loaded" }),
      makeBasaltModel({ id: "loading", state: "loading", stateRaw: "loading" }),
      makeBasaltModel({ id: "ready-b", state: "loaded", stateRaw: "loaded" }),
    ], baseServer).mapped;
    // Mapping itself keeps the server's order for pi-basalt views.
    assert.deepEqual(mapped.map((m) => m.config.id), [
      "cold", "sleeping", "starting", "ready-a", "loading", "ready-b",
    ]);
    const config = buildProviderConfig(baseServer, mapped);
    assert.deepEqual(config.models?.map((m) => m.id), [
      "ready-a", "ready-b", "starting", "loading", "sleeping", "cold",
    ]);
  });

  it("builds URLs for all 3 API protocols and sets authHeader correctly", () => {
    const mapped = mapBasaltModels([makeBasaltModel({ id: "m1" })], baseServer).mapped;

    const completions = buildProviderConfig(
      { name: "s1", baseUrl: "http://host:8080/v1/", api: "openai-completions" },
      mapped,
    );
    assert.equal(completions.name, "s1");
    assert.equal(completions.baseUrl, "http://host:8080/v1");
    assert.equal(completions.api, "openai-completions");
    assert.equal(completions.apiKey, "basalt");
    assert.equal(completions.authHeader, false);
    assert.equal(completions.models?.length, 1);
    assert.deepEqual(completions.headers, { "x-session-conversations": "1" });

    const responses = buildProviderConfig(
      {
        name: "s2",
        baseUrl: "http://host:8080/",
        api: "openai-responses",
        apiKey: "secret-key",
        headers: { "X-Custom": "1" },
      },
      mapped,
    );
    assert.equal(responses.baseUrl, "http://host:8080/v1");
    assert.equal(responses.api, "openai-responses");
    assert.equal(responses.apiKey, "secret-key");
    assert.equal(responses.authHeader, true);
    assert.deepEqual(responses.headers, {
      "X-Custom": "1",
      "x-session-conversations": "1",
    });

    const anthropic = buildProviderConfig(
      {
        name: "s3",
        baseUrl: "http://host:8080/v1",
        api: "anthropic-messages",
        apiKey: "   ",
      },
      mapped,
    );
    assert.equal(anthropic.baseUrl, "http://host:8080");
    assert.equal(anthropic.api, "anthropic-messages");
    assert.equal(anthropic.apiKey, "basalt");
    assert.equal(anthropic.authHeader, false);
    assert.deepEqual(anthropic.headers, { "x-session-conversations": "1" });
  });

  it("keeps an explicit x-session-conversations header override case-insensitively", () => {
    const mapped = mapBasaltModels([makeBasaltModel({ id: "m1" })], baseServer).mapped;
    const config = buildProviderConfig(
      {
        name: "s1",
        baseUrl: "http://host:8080",
        headers: { "X-Session-Conversations": "0", "X-Custom": "yes" },
      },
      mapped,
    );
    assert.deepEqual(config.headers, {
      "X-Session-Conversations": "0",
      "X-Custom": "yes",
    });
  });

  it("maps per-level reasoning budgets to samplingParamsByThinkingLevel for OpenAI-compatible APIs", () => {
    const model = makeBasaltModel({
      id: "m1",
      reasoning: { supportedEfforts: ["high", "low"], defaultEffort: null },
    });
    const byApi = (api?: BasaltServerConfig["api"]) =>
      mapBasaltModel(model, {
        ...baseServer,
        ...(api ? { api } : {}),
        modelOverrides: {
          m1: { reasoningBudget: { low: 512, high: 8192 } },
        },
      })?.config;

    const completions = byApi();
    assert.deepEqual(completions?.samplingParamsByThinkingLevel, {
      low: { reasoning_budget_tokens: 512 },
      high: { reasoning_budget_tokens: 8192 },
    });
    const responses = byApi("openai-responses");
    assert.deepEqual(responses?.samplingParamsByThinkingLevel, {
      low: { reasoning_budget_tokens: 512 },
      high: { reasoning_budget_tokens: 8192 },
    });
    // anthropic-messages already receives Pi's thinking.budget_tokens.
    assert.equal(byApi("anthropic-messages")?.samplingParamsByThinkingLevel, undefined);

    const nonReasoning = mapBasaltModel(model, {
      ...baseServer,
      modelOverrides: {
        m1: { reasoning: false, reasoningBudget: { low: 512, high: 8192 } },
      },
    })?.config;
    assert.equal(nonReasoning?.reasoning, false);
    assert.equal(nonReasoning?.samplingParamsByThinkingLevel, undefined);
  });

  it("ignores invalid reasoning budget entries defensively", () => {
    const mapped = mapBasaltModel(
      makeBasaltModel({
        id: "m1",
        reasoning: { supportedEfforts: ["high", "low"], defaultEffort: null },
      }),
      {
        ...baseServer,
        modelOverrides: {
          m1: {
            reasoningBudget: {
              low: 512,
              high: 0,
              medium: -1,
              xhigh: Number.NaN,
              // @ts-expect-error testing defensive handling of an invalid level
              off: 128,
            },
          },
        },
      },
    );
    assert.deepEqual(mapped?.config.samplingParamsByThinkingLevel, {
      low: { reasoning_budget_tokens: 512 },
    });
  });

  it("adds session affinity compat per API protocol", () => {
    const byApi = (api?: BasaltServerConfig["api"]) => {
      const server: BasaltServerConfig = {
        ...baseServer,
        name: "s",
        baseUrl: "http://host:8080",
        ...(api ? { api } : {}),
      };
      const mapped = mapBasaltModels([makeBasaltModel({ id: "m1" })], server).mapped;
      return buildProviderConfig(server, mapped).models?.[0]?.compat;
    };

    assert.deepEqual(byApi(), {
      supportsStore: false,
      supportsDeveloperRole: true,
      sendSessionAffinityHeaders: true,
    });
    assert.deepEqual(byApi("openai-completions"), {
      supportsStore: false,
      supportsDeveloperRole: true,
      sendSessionAffinityHeaders: true,
    });
    assert.deepEqual(byApi("anthropic-messages"), {
      sendSessionAffinityHeaders: true,
    });
    // openai-responses already sends the session-id header by default.
    assert.equal(byApi("openai-responses"), undefined);
  });
});
