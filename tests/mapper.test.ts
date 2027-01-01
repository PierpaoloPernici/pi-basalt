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
import type { BasaltModelRow, BasaltServerConfig } from "../src/types.ts";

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
    const row: BasaltModelRow = { id: "qwen-text" };
    const mapped = mapBasaltModel(row, baseServer);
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
    const row: BasaltModelRow = {
      id: "vl-model",
      architecture: { input_modalities: ["TEXT", "Image", "Video"] },
      context_length: 16384,
    };

    const withoutVideo = mapBasaltModel(row, baseServer);
    assert.ok(withoutVideo);
    assert.equal(withoutVideo.hasImage, true);
    assert.equal(withoutVideo.hasVideo, true);
    assert.deepEqual(withoutVideo.config.input, ["text", "image"]);

    const withVideo = mapBasaltModel(row, {
      ...baseServer,
      includeVideoModality: true,
    });
    assert.ok(withVideo);
    assert.equal(withVideo.hasImage, true);
    assert.equal(withVideo.hasVideo, true);
    assert.deepEqual(withVideo.config.input, ["text", "image", "video"]);
  });

  it("handles reasoning multi-tier, none, and null defaultEffort", () => {
    const multiRow: BasaltModelRow = {
      id: "reasoner",
      reasoning: {
        supported_efforts: ["xhigh", "high", "medium", "low", "none"],
        default_effort: "medium",
      },
    };
    const multi = mapBasaltModel(multiRow, baseServer);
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

    const noneRow: BasaltModelRow = {
      id: "non-reasoner",
      reasoning: {
        supported_efforts: ["none"],
        default_effort: null,
      },
    };
    const nonReasoner = mapBasaltModel(noneRow, baseServer);
    assert.ok(nonReasoner);
    assert.equal(nonReasoner.config.reasoning, false);
    assert.equal(nonReasoner.defaultEffort, null);
    assert.equal(nonReasoner.config.thinkingLevelMap, undefined);

    const nullRow: BasaltModelRow = { id: "no-reasoning" };
    const noReasoning = mapBasaltModel(nullRow, baseServer);
    assert.ok(noReasoning);
    assert.equal(noReasoning.config.reasoning, false);
    assert.equal(noReasoning.defaultEffort, null);
    assert.deepEqual(noReasoning.supportedEfforts, []);
  });

  it("skips failed models and toggles unloaded and asleep models", () => {
    const failedRow: BasaltModelRow = {
      id: "broken",
      status: { value: "failed", error: "OOM" },
    };
    assert.equal(mapBasaltModel(failedRow, baseServer), null);

    const unloadedRow: BasaltModelRow = {
      id: "parked",
      status: { value: "unloaded" },
    };
    const asleepLoadedRow: BasaltModelRow = {
      id: "napping",
      status: { value: "loaded" },
      asleep: true,
    };

    // Default (includeUnloaded unset) and includeUnloaded: true include both.
    assert.ok(mapBasaltModel(unloadedRow, baseServer));
    const includedAsleep = mapBasaltModel(asleepLoadedRow, baseServer);
    assert.ok(includedAsleep);
    assert.equal(includedAsleep.asleep, true);
    assert.ok(mapBasaltModel(unloadedRow, { ...baseServer, includeUnloaded: true }));
    assert.ok(mapBasaltModel(asleepLoadedRow, { ...baseServer, includeUnloaded: true }));

    // includeUnloaded: false filters both unloaded and asleep models.
    assert.equal(
      mapBasaltModel(unloadedRow, { ...baseServer, includeUnloaded: false }),
      null,
    );
    assert.equal(
      mapBasaltModel(asleepLoadedRow, { ...baseServer, includeUnloaded: false }),
      null,
    );
  });

  it("preserves kv and basalt metadata with defensive normalization and redaction", () => {
    const mapped = mapBasaltModel({
      id: "meta-model",
      kv: { supported: ["fp8", "int8"], default: "fp8", experimental: [] },
      basalt: { gpus: 1, gpu_ids: [0], kv: "int8", slots: 8 },
    }, baseServer);
    assert.ok(mapped);
    assert.deepEqual(mapped.raw.kv, {
      supported: ["fp8", "int8"],
      default: "fp8",
      experimental: [],
    });
    assert.deepEqual(mapped.raw.basalt, {
      gpus: 1,
      gpu_ids: [0],
      kv: "int8",
      slots: 8,
    });

    const redacted = mapBasaltModel({
      id: "secret-meta",
      kv: {
        supported: ["sk-secret", null, { nested: true }],
        default: "sk-secret",
      },
      basalt: {
        gpus: 1,
        gpu_ids: [0, "sk-secret", null],
        kv: "sk-secret",
        slots: 8,
        nested: { token: "sk-secret" },
      },
    }, baseServer, ["sk-secret"]);
    assert.ok(redacted);
    assert.deepEqual(redacted.raw.kv, {
      supported: ["[REDACTED]"],
      default: "[REDACTED]",
    });
    assert.deepEqual(redacted.raw.basalt, {
      gpus: 1,
      gpu_ids: [0, "[REDACTED]"],
      kv: "[REDACTED]",
      slots: 8,
      nested: { token: "[REDACTED]" },
    });
    assert.equal(JSON.stringify(redacted).includes("sk-secret"), false);

    const junk = mapBasaltModel({ id: "junk-meta", kv: "nope", basalt: [1, 2] }, baseServer);
    assert.ok(junk);
    assert.equal(junk.raw.kv, undefined);
    assert.equal(junk.raw.basalt, undefined);

    // Pathologically nested metadata is truncated at a bounded depth.
    let deep: Record<string, unknown> = { leaf: "end" };
    for (let i = 0; i < 50; i++) deep = { level: i, next: deep };
    const capped = mapBasaltModel({ id: "deep-meta", kv: { custom: deep } }, baseServer);
    assert.ok(capped);
    let node: unknown = capped.raw.kv;
    let depth = 0;
    while (node && typeof node === "object") {
      depth += 1;
      const record = node as Record<string, unknown>;
      node = record.next ?? record.custom;
    }
    assert.ok(depth <= 9, `expected bounded metadata depth, got ${depth}`);
  });

  it("preserves parent adapter and applies modelOverrides and meta.n_ctx fallback", () => {
    const row: BasaltModelRow = {
      id: "lora-adapter",
      parent: "base-model",
      meta: { n_ctx: 65536 },
      reasoning: { supported_efforts: ["high"] },
    };

    const mapped = mapBasaltModel(row, {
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

    const fromMeta = mapBasaltModel(row, baseServer);
    assert.ok(fromMeta);
    assert.equal(fromMeta.config.contextWindow, 65536);
  });
});

describe("mapBasaltModels", () => {
  it("separates failed models, filters unloaded and asleep models, and detects starting status", () => {
    const rows: BasaltModelRow[] = [
      { id: "ready", status: { value: "loaded" } },
      { id: "booting", status: { value: "starting" } },
      { id: "dead", status: { value: "failed", error: "bad weights" } },
      { id: "cold", status: { value: "unloaded" } },
      { id: "napping", status: { value: "loaded" }, asleep: true },
    ];

    const res = mapBasaltModels(rows, { ...baseServer, includeUnloaded: false });
    assert.deepEqual(
      res.mapped.map((m) => m.config.id),
      ["ready", "booting"],
    );
    assert.deepEqual(
      res.skippedFailed.map((m) => m.id),
      ["dead"],
    );
    assert.equal(res.hasStarting, true);

    const includedDefault = mapBasaltModels(rows, baseServer);
    assert.deepEqual(
      includedDefault.mapped.map((m) => m.config.id),
      ["ready", "booting", "cold", "napping"],
    );
    const includedExplicit = mapBasaltModels(rows, { ...baseServer, includeUnloaded: true });
    assert.deepEqual(
      includedExplicit.mapped.map((m) => m.config.id),
      ["ready", "booting", "cold", "napping"],
    );

    const noStart = mapBasaltModels([{ id: "ok" }], baseServer);
    assert.equal(noStart.hasStarting, false);
  });

  it("redacts configured and resolved secrets echoed in status errors", () => {
    const rows = [
      { id: "ready", status: { value: "loaded" } },
      {
        id: "dead",
        status: {
          value: "failed",
          error: "auth failed for sk-literal-123 and hdr-secret-value",
        },
      },
      {
        id: "warned",
        status: { value: "loaded", error: "degraded with hdr-secret-value" },
      },
    ];

    // Without secrets the errors pass through untouched (existing callers).
    const plain = mapBasaltModels(rows, baseServer);
    assert.equal(
      plain.skippedFailed[0]?.status?.error,
      "auth failed for sk-literal-123 and hdr-secret-value",
    );

    const res = mapBasaltModels(rows, baseServer, [
      "sk-literal-123",
      "hdr-secret-value",
    ]);
    // Failed rows keep their place but lose the echoed credentials.
    assert.deepEqual(
      res.skippedFailed.map((m) => m.id),
      ["dead"],
    );
    assert.equal(
      res.skippedFailed[0]?.status?.error,
      "auth failed for [REDACTED] and [REDACTED]",
    );
    // Mapped rows carrying a status error are redacted too, raw included.
    const warned = res.mapped.find((m) => m.config.id === "warned");
    assert.ok(warned);
    assert.equal(warned.statusError, "degraded with [REDACTED]");
    assert.equal(warned.raw.status?.error, "degraded with [REDACTED]");
    // The secret never survives anywhere in the mapped output.
    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes("sk-literal-123"), false);
    assert.equal(serialized.includes("hdr-secret-value"), false);
  });

  it("redacts secrets in single-row mapping via the optional argument", () => {
    const row = { id: "warned", status: { value: "loaded", error: "key sk-one leaked" } };
    const mapped = mapBasaltModel(row, baseServer, ["sk-one"]);
    assert.ok(mapped);
    assert.equal(mapped.statusError, "key [REDACTED] leaked");
    // Without secrets the behavior is unchanged.
    const plain = mapBasaltModel(row, baseServer);
    assert.ok(plain);
    assert.equal(plain.statusError, "key sk-one leaked");
  });

  it("drops rows whose id or parent contains a secret, including failed rows", () => {
    const secrets = ["sk-secret-abc"];
    const secretId = { id: "model-sk-secret-abc", status: { value: "loaded" } };
    const secretParent = { id: "adapter", parent: "base-sk-secret-abc", status: { value: "loaded" } };
    const failedSecretId = { id: "broken-sk-secret-abc", status: { value: "failed", error: "boom" } };
    const failedSecretParent = { id: "broken-adapter", parent: "sk-secret-abc", status: { value: "failed", error: "boom" } };
    const clean = { id: "clean", status: { value: "loaded" } };
    const cleanFailed = { id: "clean-failed", status: { value: "failed", error: "OOM" } };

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

  it("redacts secrets in status.value, status.error, supported_efforts, and default_effort", () => {
    const secrets = ["sk-secret-xyz"];
    const row = {
      id: "leaky-fields",
      status: { value: "weird-sk-secret-xyz", error: "failed sk-secret-xyz" },
      reasoning: {
        supported_efforts: ["high", "effort-sk-secret-xyz"],
        default_effort: "sk-secret-xyz",
      },
    };

    const single = mapBasaltModel(structuredClone(row), baseServer, secrets);
    assert.ok(single);
    assert.equal(single.status, "weird-[REDACTED]");
    assert.equal(single.statusError, "failed [REDACTED]");
    assert.deepEqual(single.supportedEfforts, ["high", "effort-[REDACTED]"]);
    assert.equal(single.defaultEffort, "[REDACTED]");
    assert.equal(single.raw.status?.value, "weird-[REDACTED]");
    assert.equal(single.raw.status?.error, "failed [REDACTED]");
    assert.deepEqual(single.raw.reasoning?.supported_efforts, ["high", "effort-[REDACTED]"]);
    assert.equal(single.raw.reasoning?.default_effort, "[REDACTED]");
    assert.equal(JSON.stringify(single).includes("sk-secret-xyz"), false);

    const multi = mapBasaltModels([structuredClone(row)], baseServer, secrets);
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

  it("never throws on malformed field types and falls back to defaults", () => {
    const mapped = mapBasaltModel(
      {
        id: "junky",
        status: { value: 5, error: { message: "oops" } },
        asleep: "yes",
        parent: 12,
        context_length: "16384",
        meta: { n_ctx: "65536" },
        architecture: { input_modalities: ["IMAGE", 3, null, "video"] },
        reasoning: { supported_efforts: "high", default_effort: 2 },
        running: "3",
        queued: Number.NaN,
        parked_mib: "512",
      },
      baseServer,
    );
    assert.ok(mapped);
    assert.equal(mapped.status, "loaded");
    assert.equal(mapped.statusError, undefined);
    assert.equal(mapped.asleep, false);
    assert.equal(mapped.parent, undefined);
    assert.equal(mapped.config.id, "junky");
    assert.equal(mapped.config.contextWindow, DEFAULT_CONTEXT_WINDOW);
    assert.equal(mapped.config.maxTokens, computeMaxTokens(DEFAULT_CONTEXT_WINDOW));
    assert.deepEqual(mapped.supportedEfforts, []);
    assert.equal(mapped.defaultEffort, null);
    assert.equal(mapped.config.reasoning, false);
    // Non-string modality entries are dropped; the string ones still count.
    assert.equal(mapped.hasImage, true);
    assert.equal(mapped.hasVideo, true);
    assert.deepEqual(mapped.config.input, ["text", "image"]);
    // Wrongly typed numbers never reach the raw row.
    assert.equal(mapped.raw.running, undefined);
    assert.equal(mapped.raw.queued, undefined);
    assert.equal(mapped.raw.parked_mib, undefined);
    assert.equal(mapped.raw.context_length, undefined);
  });

  it("normalises non-iterable reasoning and status fields without throwing", () => {
    const mapped = mapBasaltModel(
      {
        id: "odd-reasoning",
        status: { value: "  ", error: 9 },
        reasoning: { supported_efforts: 123, default_effort: null },
      },
      baseServer,
    );
    assert.ok(mapped);
    assert.equal(mapped.status, "loaded");
    assert.equal(mapped.statusError, undefined);
    assert.deepEqual(mapped.supportedEfforts, []);
    assert.equal(mapped.defaultEffort, null);

    const iterated = mapBasaltModel(
      { id: "mixed", reasoning: { supported_efforts: ["high", 4, null, "low"] } },
      baseServer,
    );
    assert.ok(iterated);
    assert.deepEqual(iterated.supportedEfforts, ["high", "low"]);
    assert.equal(iterated.config.reasoning, true);
  });

  it("keeps valid nested values: finite numbers, asleep, parent, modalities", () => {
    const mapped = mapBasaltModel(
      {
        id: "valid",
        parent: "base-model",
        asleep: true,
        context_length: 8192,
        meta: { n_ctx: 4096 },
        architecture: { input_modalities: ["Text", "IMAGE"] },
        reasoning: { supported_efforts: ["none"], default_effort: "none" },
        running: 2,
        queued: 0,
        parked_mib: 1536,
      },
      baseServer,
    );
    assert.ok(mapped);
    assert.equal(mapped.parent, "base-model");
    assert.equal(mapped.asleep, true);
    assert.equal(mapped.config.contextWindow, 8192);
    assert.equal(mapped.defaultEffort, "none");
    assert.equal(mapped.raw.running, 2);
    assert.equal(mapped.raw.queued, 0);
    assert.equal(mapped.raw.parked_mib, 1536);
    assert.equal(mapped.raw.meta?.n_ctx, 4096);
    assert.deepEqual(mapped.raw.architecture?.input_modalities, ["text", "image"]);
  });

  it("mapBasaltModels drops malformed rows and keeps skippedFailed to valid ids only", () => {
    const res = mapBasaltModels(
      [
        { id: "ok" },
        "garbage",
        null,
        42,
        { id: "bad", status: { value: "failed", error: "boom" } },
        { status: { value: "failed" } },
        { id: "", status: { value: "failed" } },
        { id: "parked", status: { value: "unloaded" } },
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
      mapBasaltModel({ id: "m1", status: { value: "failed" } }, server, secrets),
      null,
    );
    assert.equal(
      mapBasaltModel({ id: "m2", status: { value: "unloaded" } }, server, secrets),
      null,
    );
    const starting = mapBasaltModel(
      { id: "m3", status: { value: "starting" } },
      server,
      secrets,
    );
    assert.ok(starting);
    assert.equal(starting.status, "starting");

    const custom = mapBasaltModel(
      { id: "m4", status: { value: "custom-sk-secret-123" } },
      server,
      secrets,
    );
    assert.ok(custom);
    assert.equal(custom.status, "custom-[REDACTED]");

    const batch = mapBasaltModels(
      [
        { id: "m0", status: { value: "loaded" } },
        { id: "m1", status: { value: "failed", error: "oops sk-secret-123" } },
        { id: "m2", status: { value: "unloaded" } },
        { id: "m3", status: { value: "starting" } },
        { id: "m4", status: { value: "custom-sk-secret-123" } },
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
      batch.skippedFailed.map((m) => [m.id, m.status?.value, m.status?.error]),
      [["m1", "failed", "oops [REDACTED]"]],
    );
    assert.equal(batch.hasStarting, true);
  });
});

describe("buildProviderConfig", () => {
  it("orders provider models by state while preserving server order within a state", () => {
    const mapped = mapBasaltModels([
      { id: "cold", status: { value: "unloaded" } },
      { id: "sleeping", status: { value: "loaded" }, asleep: true },
      { id: "starting", status: { value: "starting" } },
      { id: "ready-a", status: { value: "loaded" } },
      { id: "loading", status: { value: "loading" } },
      { id: "ready-b", status: { value: "loaded" } },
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
    const mapped = mapBasaltModels([{ id: "m1" }], baseServer).mapped;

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
    const mapped = mapBasaltModels([{ id: "m1" }], baseServer).mapped;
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
    const row = { id: "m1", reasoning: { supported_efforts: ["high", "low"] } };
    const byApi = (api?: BasaltServerConfig["api"]) =>
      mapBasaltModel(row, {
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

    const nonReasoning = mapBasaltModel(row, {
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
      { id: "m1", reasoning: { supported_efforts: ["high", "low"] } },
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
      const mapped = mapBasaltModels([{ id: "m1" }], server).mapped;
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
