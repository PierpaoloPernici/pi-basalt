import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { registerBasaltCommand } from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { createRuntimeState } from "../src/sync.ts";
import type { BasaltRuntimeState, ServerSyncResult } from "../src/types.ts";
import {
  cleanupTempDirs,
  createMockCtx,
  createMockPi,
  createTempPaths,
  hasLoneSurrogate,
  jsonResponse,
  makeModel,
} from "./helpers/commands-harness.ts";
import { makeBasaltModel } from "./helpers/basalt-model.ts";

afterEach(cleanupTempDirs);

describe("/basalt ping", () => {
  it("probes configured servers in order and reports one line per server", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "alpha", baseUrl: "http://alpha.example:8080" },
        { name: "beta", baseUrl: "http://beta.example:8080" },
        { name: "gamma", baseUrl: "http://gamma.example:8080" },
      ],
    }));

    const healthPaths: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      healthPaths.push(parsed.pathname);
      if (parsed.hostname === "alpha.example") {
        return jsonResponse({ service: "basalt", status: "ok", model: "Qwen4-pi", loaded: true });
      }
      if (parsed.hostname === "beta.example") {
        return jsonResponse({ service: "basalt", status: "loading", loading: true }, 503);
      }
      return jsonResponse({}, 401);
    };

    const mock = createMockPi();
    // Empty runtime state: ping must fall back to the loaded config.
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    // gamma failed but not every server did, so the report stays info-level.
    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    const idxAlpha = msg.indexOf("alpha:");
    const idxBeta = msg.indexOf("beta:");
    const idxGamma = msg.indexOf("gamma:");
    assert.ok(idxAlpha >= 0 && idxAlpha < idxBeta && idxBeta < idxGamma, "configured order preserved");
    assert.match(msg, /alpha: ok · \d+ms · model Qwen4-pi · loaded/);
    assert.match(msg, /beta: loading · \d+ms/);
    assert.match(msg, /gamma: HTTP 401/);
    assert.deepEqual(healthPaths, ["/health", "/health", "/health"]);
  });

  it("reports an HTTP 503 starting health payload as starting, not an error", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "booting", baseUrl: "http://booting.example:8080" }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: async () => jsonResponse({ status: "starting", service: "basalt" }, 503),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /booting: starting · \d+ms/);
  });

  it("classifies failures and warns when every server fails", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "slow", baseUrl: "http://slow.example:8080", timeoutMs: 100 },
        { name: "down", baseUrl: "http://down.example:8080" },
        { name: "denied", baseUrl: "http://denied.example:8080" },
      ],
    }));

    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "slow.example") throw new DOMException("timed out", "TimeoutError");
      if (host === "down.example") throw new TypeError("fetch failed");
      return jsonResponse({}, 403);
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /slow: (timeout|network error)/);
    assert.match(msg, /down: network error/);
    assert.match(msg, /denied: HTTP 403/);
  });

  it("reports aborted probes neutrally when the command signal is aborted", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "http://gpu.example:8080" }],
    }));

    const controller = new AbortController();
    controller.abort();
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      signal: controller.signal,
      fetchImpl: async () => jsonResponse({ service: "basalt", status: "ok" }),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /gpu: aborted/);
    assert.doesNotMatch(ctx.notifications[0]?.msg ?? "", /timeout|failed|error/i);
  });

  it("reports no servers when nothing is configured", async () => {
    const paths = createTempPaths();
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {} });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(
      ctx.notifications[0]?.msg ?? "",
      /No Basalt servers configured\. Run \/basalt add or set BASALT_URL\./,
    );
  });

  it("prefers the loaded config and excludes disabled servers", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "alpha", baseUrl: "http://alpha.example:8080" },
        { name: "off", baseUrl: "http://off.example:8080", enabled: false },
      ],
    }));
    // Runtime state must not shadow the config.
    const state = createRuntimeState();
    state.results.set("stale", {
      server: { name: "stale", baseUrl: "http://stale.example:8080" },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });

    const probedHosts: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      probedHosts.push(new URL(String(input)).hostname);
      return jsonResponse({ service: "basalt", status: "ok" });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.deepEqual(probedHosts, ["alpha.example"], "only enabled config servers are probed");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /alpha: ok · \d+ms/);
    assert.doesNotMatch(msg, /off|stale/);
  });

  it("falls back to runtime state only when the config cannot be loaded, excluding disabled servers and api keys", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "cfg", baseUrl: "http://cfg.example:8080" }],
    }));
    // A project entry with credentials makes loadConfig throw.
    fs.writeFileSync(paths.projectPath, JSON.stringify({
      servers: [{ name: "proj", baseUrl: "https://proj.example.com", apiKey: "nope" }],
    }));

    const secret = "sk-ping-secret-123456";
    const state = createRuntimeState();
    state.results.set("local", {
      server: { name: "local", baseUrl: "http://127.0.0.1:8080", apiKey: secret },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });
    state.results.set("off", {
      server: { name: "off", baseUrl: "http://off.example:8080", enabled: false },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });

    const probedHosts: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      probedHosts.push(new URL(String(input)).hostname);
      return jsonResponse({ service: "basalt", status: "ok", model: "m1", loaded: true });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    // Only the enabled runtime-state server is probed: disabled entries and
    // config-only servers are excluded.
    assert.deepEqual(probedHosts, ["127.0.0.1"]);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /local: ok · \d+ms · model m1 · loaded/);
    assert.doesNotMatch(msg, /off|cfg/);
    assert.equal(msg.includes(secret), false, "api keys are never echoed");
  });

  it("rejects malformed health bodies without throwing", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "weird", baseUrl: "http://weird.example:8080" },
        { name: "junk", baseUrl: "http://junk.example:8080" },
      ],
    }));

    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "weird.example") {
        return jsonResponse({
          service: "basalt",
          status: `ok\r\n${"x".repeat(200)}\u0000tail`,
          model: 42,
          loaded: "yes",
        });
      }
      return jsonResponse({ service: "basalt", status: 123, model: null });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.equal(msg.split("\n").length, 2);
    assert.equal(/[\x00-\x08\x0b-\x1f\x7f\t\r]/.test(msg), false);
    assert.match(msg, /weird: invalid response/);
    assert.match(msg, /junk: invalid response/);
  });

  it("collapses C1 controls and keeps echoed health text surrogate-safe", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "weird", baseUrl: "http://weird.example:8080" }],
    }));
    const longModel = "x" + "🤖".repeat(45);
    const fetchImpl: typeof fetch = async () =>
      jsonResponse({ service: "basalt", status: "ok", model: longModel });

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);
    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.equal(/[\u0080-\u009f]/.test(msg), false);
    assert.equal(hasLoneSurrogate(msg), false);
  });

  it("does not repeat loading when the health status is already loading", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "booting", baseUrl: "http://booting.example:8080" }],
    }));
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: async () => jsonResponse({ service: "basalt", status: "loading", loading: true }, 503),
    });
    assert.ok(mock.commandHandler);
    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /booting: loading · \d+ms$/m);
    assert.equal((msg.match(/loading/g) ?? []).length, 1);
  });

  it("surfaces paused, active swap, loaded_models and startup/message details", async () => {
    const paths = createTempPaths();
    const servers = [
      { name: "busy", baseUrl: "http://busy.example:8080" },
      { name: "multi", baseUrl: "http://multi.example:8080" },
      { name: "single", baseUrl: "http://single.example:8080" },
      { name: "starting", baseUrl: "http://starting.example:8080" },
      { name: "loading", baseUrl: "http://loading.example:8080" },
    ];
    fs.writeFileSync(paths.globalPath, JSON.stringify({ servers }));

    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      switch (host) {
        case "busy.example":
          return jsonResponse({
            service: "basalt",
            status: "ok",
            paused: true,
            swap: { from: "old", to: "new", phase: "loading", elapsed_s: 1.2, waiting: 0 },
          });
        case "multi.example":
          return jsonResponse({ service: "basalt", status: "ok", loaded_models: ["alpha", "beta"], loaded: true });
        case "single.example":
          return jsonResponse({ service: "basalt", status: "ok", loaded_models: ["one"] });
        case "starting.example":
          return jsonResponse({
            service: "basalt",
            status: "starting",
            startup: {
              state: "starting",
              total: 3,
              checked: 1,
              failed: [{ model: "bad", error: "boom" }],
            },
          }, 503);
        default:
          return jsonResponse({
            service: "basalt",
            status: "loading",
            progress: 0.3,
            message: "loading the model's\nweights",
          }, 503);
      }
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /busy: ok · \d+ms · paused · swapping/);
    assert.match(msg, /multi: ok · \d+ms · 2 loaded/);
    assert.match(msg, /single: ok · \d+ms · model one/);
    assert.match(msg, /starting: starting · \d+ms · checking 1\/3 · 1 failed/);
    assert.match(msg, /loading: loading · \d+ms · loading the model's weights/);
  });

  it("ignores idle swap values and sanitizes malformed health details", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "idle", baseUrl: "http://idle.example:8080" },
        { name: "junk", baseUrl: "http://junk.example:8080" },
      ],
    }));

    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "idle.example") {
        return jsonResponse({
          service: "basalt",
          status: "ok",
          paused: "true",
          swap: { from: null, to: null, phase: "idle" },
          loaded_models: "not-an-array",
          startup: 42,
        });
      }
      return jsonResponse({
        service: "basalt",
        status: "ok",
        loaded_models: ["valid\nname"],
        swap: { phase: "static" },
      });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /idle: ok · \d+ms$/m);
    assert.match(msg, /junk: ok · \d+ms · model valid name$/m);
    assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(msg), false);
  });

  it("bounds probe concurrency to 4", async () => {
    const paths = createTempPaths();
    const servers = ["s1", "s2", "s3", "s4", "s5", "s6", "s7"].map((name) => ({
      name,
      baseUrl: `http://${name}.example:8080`,
    }));
    fs.writeFileSync(paths.globalPath, JSON.stringify({ servers }));

    let inFlight = 0;
    let maxInFlight = 0;
    const fetchImpl: typeof fetch = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return jsonResponse({ status: "ok" });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.ok(maxInFlight <= 4, `concurrency bounded to 4 (saw ${maxInFlight})`);
    assert.equal((ctx.notifications[0]?.msg ?? "").split("\n").length, 7);
  });
});

describe("/basalt doctor", () => {
  function healthyFetch(): typeof fetch {
    return async () => jsonResponse({ service: "basalt", status: "ok", model: "qwen", loaded: true });
  }

  it("reports an empty server list without failing", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({ servers: [] }));
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);
    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /\n\n  Servers\n    · none configured\n/);
  });

  it("reports config files, BASALT_URL, servers, credentials and health", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        {
          name: "gpu",
          baseUrl: "https://gpu.example.com",
          apiKey: "$GPU_KEY",
          headers: { "X-Custom": "literal-header-value" },
        },
        { name: "offline", baseUrl: "http://127.0.0.1:9" },
      ],
    }));
    fs.writeFileSync(paths.projectPath, JSON.stringify({
      servers: [{ name: "proj", baseUrl: "https://proj.example.com" }],
    }));

    const gpuServer = { name: "gpu", baseUrl: "https://gpu.example.com" };
    const state = createRuntimeState();
    state.results.set("gpu", {
      server: gpuServer,
      ok: true,
      latencyMs: 5,
      models: [makeModel({ id: "qwen", status: "loaded" })],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    });
    state.registeredProviders.add("gpu");

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: { GPU_KEY: "env-secret-value" },
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.ok(msg.includes(paths.globalPath), "global config path reported");
    assert.ok(msg.includes(paths.projectPath), "project config path reported");
    // Pin the aligned doctor layout: 4-space indent, label padded to 15
    // columns plus one space, state column padded to 12 columns plus two.
    const expectedGlobalRow =
      `    ${"Global config".padEnd(15)} ${"✓ found".padEnd(12)}  ${paths.globalPath}`;
    const expectedProjectRow =
      `    ${"Project config".padEnd(15)} ${"✓ found".padEnd(12)}  ${paths.projectPath}`;
    assert.ok(msg.includes(expectedGlobalRow), "aligned global config row present");
    assert.ok(msg.includes(expectedProjectRow), "aligned project config row present");
    // The state column aligns: both paths start at the same column.
    assert.equal(
      expectedGlobalRow.indexOf(paths.globalPath),
      expectedProjectRow.indexOf(paths.projectPath),
    );
    assert.match(msg, /\n\n  Servers\n/);
    assert.match(msg, /\n\n  Runtime\n/);
    assert.match(msg, /Global config\s+.*✓ found/);
    assert.match(msg, /Project config\s+.*✓ found/);
    assert.match(msg, /BASALT_URL\s+· absent/);
    // Server blocks: 4-space heading, 6-space detail rows with labels padded
    // to 12 columns plus one space, so values align at least two spaces after
    // the longest label.
    assert.ok(msg.includes("    gpu  global · enabled"), "server heading indented 4");
    const credLine = msg.split("\n").find((l) => l.startsWith("      Credentials")) ?? "";
    assert.ok(
      credLine.startsWith("      Credentials  apiKey reference resolved (env set)"),
      "credentials value starts two spaces after the label",
    );
    const healthLine = msg.split("\n").find((l) => l.startsWith("      Health")) ?? "";
    assert.match(healthLine, /^      Health\s+✓ ok · \d+ms$/);
    assert.equal(healthLine.indexOf("✓"), credLine.indexOf("apiKey"), "detail values align");
    assert.match(msg, /Credentials\s+apiKey reference resolved \(env set\); header "X-Custom" literal \(hidden\)/);
    assert.match(msg, /gpu\s+global · enabled/);
    assert.match(msg, /Credentials\s+none/);
    assert.match(msg, /proj\s+project · enabled/);
    assert.match(msg, /Health\s+✓ ok · \d+ms/);
    assert.match(msg, /Models\s+1 model discovered · provider registered/);
    assert.match(msg, /Node\s+v[\d.]+\s+✓ ok \(requires >=22\.18\)/);
    // Grouped sections: title at column 0, indented headers, blank lines kept
    // but never load-bearing.
    assert.match(msg, /Basalt: Diagnostics\n  Config\n/);
    assert.match(msg, /^  Servers$/m);
    assert.match(msg, /^  Runtime$/m);
    assert.match(msg, /\n\n  Servers\n/);
    assert.match(msg, /    Global config\s+ /);
    assert.match(msg, /    BASALT_URL\s+ /);
    // Secret values and reference syntax must never be echoed.
    assert.equal(msg.includes("env-secret-value"), false);
    assert.equal(msg.includes("literal-header-value"), false);
    assert.equal(msg.includes("$GPU_KEY"), false);
  });

  it("flags unresolved secret references with a warning level", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com", apiKey: "$MISSING_KEY" }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    assert.match(ctx.notifications[0]?.msg ?? "", /Credentials\s+apiKey reference unresolved \(env missing\)/);
  });

  it("never executes !command secret references", async () => {
    const paths = createTempPaths();
    const marker = path.join(paths.dir, "doctor-executed-marker.txt");
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        apiKey: `!echo executed > ${marker}`,
        headers: { "X-Token": `!echo executed2 > ${marker}` },
      }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    // The marker file must never appear: doctor classifies references only.
    assert.equal(fs.existsSync(marker), false, "!command secrets are never run");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /apiKey command reference \(not run\)/);
    assert.match(msg, /header "X-Token" command reference \(not run\)/);
    // Command references are not failures on their own.
    assert.equal(ctx.notifications[0]?.level, "info");
  });

  it("labels env-set vs env-missing references", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        apiKey: "$SET_KEY",
        headers: { "X-Tok": "$MISSING_TOK" },
      }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: { SET_KEY: "present-value" },
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "warning", "an unresolved reference fails doctor");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /apiKey reference resolved \(env set\)/);
    assert.match(msg, /header "X-Tok" reference unresolved \(env missing\)/);
    assert.equal(msg.includes("present-value"), false, "resolved values are never printed");
  });

  it("does not probe disabled servers and skips their health", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "gpu", baseUrl: "https://gpu.example.com" },
        { name: "off", baseUrl: "http://off.example:8080", enabled: false },
      ],
    }));

    const probedHosts: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      probedHosts.push(new URL(String(input)).hostname);
      return jsonResponse({ service: "basalt", status: "ok" });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.deepEqual(probedHosts, ["gpu.example.com"], "disabled servers are never probed");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /off\s+global · disabled/);
    assert.match(msg, /Health\s+skipped \(disabled\)/);
    assert.match(msg, /Models\s+skipped \(disabled\)/);
    // A disabled server alone must not fail doctor.
    assert.equal(ctx.notifications[0]?.level, "info");
  });

  it("flags a discovery authentication failure as a warning in the Models row", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }));
    const state = createRuntimeState();
    state.results.set("gpu", {
      server: { name: "gpu", baseUrl: "https://gpu.example.com" },
      ok: false,
      error: "Authentication failed (HTTP 401)",
      errorCode: "auth",
      latencyMs: 2,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Health\s+✓ ok · \d+ms/);
    assert.match(msg, /Models\s+✕ authentication failed · provider not registered/);
    assert.doesNotMatch(msg, /0 models discovered/);
  });

  it("reports servers that were never synced", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Health\s+✓ ok · \d+ms/);
    assert.match(msg, /Models\s+not synced yet · run \/basalt refresh/);
  });

  it("flags an invalid BASALT_URL without echoing the value", async () => {
    const paths = createTempPaths();
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: { BASALT_URL: "not a url at all" },
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /BASALT_URL\s+✕ present \(invalid URL\)/);
    assert.equal(msg.includes("not a url"), false, "the raw value is never echoed");
  });

  it("fails on unexpected health statuses but tolerates loading/starting", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "degraded", baseUrl: "http://degraded.example:8080" },
        { name: "booting", baseUrl: "http://booting.example:8080" },
      ],
    }));

    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "degraded.example") return jsonResponse({ service: "basalt", status: "degraded" });
      return jsonResponse({ service: "basalt", status: "starting" }, 503);
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "warning", "a non-ok status fails doctor");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Health\s+✕ invalid response/);
    assert.match(msg, /Health\s+◐ starting · \d+ms/);
  });

  it("treats HTTP 503 starting health payloads as healthy", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "booting", baseUrl: "http://booting.example:8080" }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: async () => jsonResponse({ status: "starting", service: "basalt" }, 503),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /Health\s+◐ starting · \d+ms/);
  });

  it("treats loading health statuses as healthy", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "booting", baseUrl: "http://booting.example:8080" }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: async () => jsonResponse({ service: "basalt", status: "loading" }, 503),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /Health\s+◐ loading · \d+ms/);
  });

  it("stays neutral when the command signal is aborted", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }));

    const controller = new AbortController();
    controller.abort();
    let healthCalls = 0;
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      signal: controller.signal,
      fetchImpl: async () => {
        healthCalls += 1;
        return jsonResponse({ status: "ok" });
      },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(healthCalls, 0, "aborted doctor performs no probes");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info", "aborted work is neutral");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.doesNotMatch(msg, /[Hh]ealth/);
    assert.match(msg, /gpu\s+global · enabled/);
    assert.match(msg, /Credentials\s+none/);
  });

  it("reports invalid config files without throwing", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, "{ this is not valid json", "utf8");

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Global config\s+.*✕ invalid/);
    assert.match(msg, /Invalid JSON/);
    // The merged server list is unusable: report it and skip per-server output.
    assert.match(msg, /    ✕ server list invalid \(Invalid JSON/);
    // Runtime reporting still runs when the server list is unusable.
    assert.match(msg, /^  Runtime$/m);
    assert.match(msg, /Node\s+v[\d.]+/);
  });

  it("warns about literal credentials over plain HTTP without echoing them", async () => {
    const paths = createTempPaths();
    const secret = "sk-literal-doctor-key";
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "http://gpu.example.com", apiKey: secret }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Credentials\s+apiKey literal \(hidden\)/);
    assert.match(msg, /Warning\s+gpu sends credentials over plain HTTP \(gpu\.example\.com\)\. Use HTTPS\./);
    assert.ok(
      msg.indexOf("Models") < msg.indexOf("Warning"),
      "Warning row follows Models in the server block",
    );
    assert.equal(msg.includes(secret), false);
  });

  it("shows paused, swapping and starting/loading details in health rows", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "paused", baseUrl: "http://paused.example:8080" },
        { name: "swapping", baseUrl: "http://swapping.example:8080" },
        { name: "starting", baseUrl: "http://starting.example:8080" },
        { name: "loading", baseUrl: "http://loading.example:8080" },
      ],
    }));

    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      switch (host) {
        case "paused.example":
          return jsonResponse({ service: "basalt", status: "ok", paused: true });
        case "swapping.example":
          return jsonResponse({
            service: "basalt",
            status: "ok",
            swap: { from: "old", to: "new", phase: "unloading", elapsed_s: 0.4, waiting: 1 },
          });
        case "starting.example":
          return jsonResponse({
            service: "basalt",
            status: "starting",
            startup: { state: "starting", total: 4, checked: 2, failed: [] },
          }, 503);
        default:
          return jsonResponse({ service: "basalt", status: "loading", message: "waking\nmodel" }, 503);
      }
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Health\s+◐ ok · \d+ms · paused/);
    assert.match(msg, /Health\s+◐ ok · \d+ms · swapping/);
    assert.match(msg, /Health\s+◐ starting · \d+ms · checking 2\/4/);
    assert.match(msg, /Health\s+◐ loading · \d+ms · waking model/);
  });

  it("ignores idle swap values and sanitizes malformed doctor health details", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "idle", baseUrl: "http://idle.example:8080" },
        { name: "weird", baseUrl: "http://weird.example:8080" },
      ],
    }));

    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "idle.example") {
        return jsonResponse({
          service: "basalt",
          status: "ok",
          paused: false,
          swap: { phase: "idle" },
          startup: { checked: "1", total: null, failed: "no" },
        });
      }
      return jsonResponse({
        service: "basalt",
        status: "starting",
        message: "loading\u0000\nweights\u009b" + "x".repeat(200),
        startup: { checked: 1, total: 2 },
      }, 503);
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Health\s+✓ ok · \d+ms$/m);
    assert.match(msg, /Health\s+◐ starting · \d+ms · loading weights x+/);
    assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(msg), false);
    assert.equal(msg.includes("x".repeat(100)), false, "health detail capped");
  });

  it("shows a Controls row only when webUrl differs from baseUrl", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        {
          name: "split",
          baseUrl: "http://127.0.0.1:8080",
          webUrl: "http://127.0.0.1:8081/v1/",
        },
        {
          name: "same",
          baseUrl: "http://127.0.0.1:8082",
          webUrl: "http://127.0.0.1:8082/v1/",
        },
        { name: "single", baseUrl: "http://127.0.0.1:8083" },
      ],
    }));
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);
    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /      Controls     http:\/\/127\.0\.0\.1:8081$/m);
    assert.equal((msg.match(/^\s*Controls\s+/gm) ?? []).length, 1);
    assert.equal(msg.includes("8082/v1"), false);
    assert.equal(msg.includes("8083"), false);
  });

  it("warns about credentials over plain HTTP on a separate webUrl", async () => {
    const paths = createTempPaths();
    const secret = "sk-literal-doctor-web-key";
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        webUrl: "http://web.example.com:9000",
        apiKey: secret,
      }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "warning");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Warning\s+gpu sends credentials over plain HTTP \(web\.example\.com:9000\)\. Use HTTPS\./);
    assert.equal(msg.includes(secret), false);
  });

  it("shows only the BASALT_URL host and the fallback server origin", async () => {
    const paths = createTempPaths();
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: { BASALT_URL: "https://env.example.com" },
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /BASALT_URL\s+✓ present \(env\.example\.com\)/);
    assert.match(msg, /basalt\s+BASALT_URL · enabled/);
  });

  it("flags BASALT_URL values that normalizeBaseUrl refuses without echoing them", async () => {
    const cases: Array<[string, string]> = [
      ["http://user:pass@env.example.com", "embedded credentials"],
      ["https://env.example.com/v1?token=abc", "query parameters"],
      ["ftp://env.example.com", "non-HTTP protocol"],
    ];
    for (const [value, label] of cases) {
      const paths = createTempPaths();
      const mock = createMockPi();
      registerBasaltCommand(mock.api, createRuntimeState(), {
        ...paths,
        env: { BASALT_URL: value },
        fetchImpl: healthyFetch(),
      });
      assert.ok(mock.commandHandler);

      const ctx = createMockCtx();
      await mock.commandHandler("doctor", ctx.ctx);

      assert.equal(ctx.notifications.length, 1, label);
      assert.equal(ctx.notifications[0]?.level, "warning", label);
      const msg = ctx.notifications[0]?.msg ?? "";
      assert.match(msg, /BASALT_URL\s+✕ present \(invalid URL\)/, label);
      assert.equal(msg.includes(value), false, `${label}: raw value never echoed`);
      assert.equal(msg.includes("user:pass"), false, label);
      assert.equal(msg.includes("token=abc"), false, label);
    }
  });

  it("classifies malformed env references and a bare ! as literals", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        apiKey: "${UNBALANCED",
        headers: {
          "X-Open": "$UNBALANCED}",
          "X-Bare": "!",
        },
      }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: { UNBALANCED: "env-secret-value" },
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /apiKey literal \(hidden\)/);
    assert.match(msg, /header "X-Open" literal \(hidden\)/);
    assert.match(msg, /header "X-Bare" literal \(hidden\)/);
    assert.doesNotMatch(msg, /reference resolved|reference unresolved/);
    assert.doesNotMatch(msg, /command reference/);
    assert.equal(msg.includes("env-secret-value"), false);
    assert.equal(ctx.notifications[0]?.level, "info", "literals never fail doctor");
  });

  it("stays neutral when the signal aborts during health probes", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }));

    const controller = new AbortController();
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      signal: controller.signal,
      fetchImpl: async () => {
        // Abort while the probe is in flight: the request rejects and the run
        // must stay neutral instead of reporting health timeout.
        controller.abort();
        throw new Error("aborted");
      },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info", "mid-flight abort is neutral");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.doesNotMatch(msg, /[Hh]ealth/);
    assert.match(msg, /gpu\s+global · enabled/);
  });

  it("warns when the Node version is below the requirement", async () => {
    const paths = createTempPaths();
    const originalNodeVersion = process.versions.node;
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    try {
      // process.versions.node is read-only but configurable on supported runtimes.
      Object.defineProperty(process.versions, "node", {
        value: "20.10.0",
        configurable: true,
        writable: false,
      });
      const ctx = createMockCtx();
      await mock.commandHandler("doctor", ctx.ctx);
      assert.equal(ctx.notifications[0]?.level, "warning");
      assert.match(ctx.notifications[0]?.msg ?? "", /Node\s+v20\.10\.0\s+✕ below the required >=22\.18/);
    } finally {
      Object.defineProperty(process.versions, "node", {
        value: originalNodeVersion,
        configurable: true,
        writable: false,
      });
    }
  });
});

describe("/basalt status metrics", () => {
  function makeStatusState(names: string[], disabledNames: string[] = []): BasaltRuntimeState {
    const state = createRuntimeState();
    for (const name of [...names, ...disabledNames]) {
      state.results.set(name, {
        server: {
          name,
          baseUrl: `http://${name}.example:8080`,
          ...(disabledNames.includes(name) ? { enabled: false } : {}),
        },
        ok: true,
        latencyMs: 5,
        models: [makeModel({ id: `${name}-m`, status: "loaded" })],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 1,
        syncedAt: Date.now(),
      });
    }
    return state;
  }

  it("fetches metrics for enabled servers with bounded concurrency", async () => {
    const state = makeStatusState(["s1", "s2", "s3", "s4", "s5", "s6"], ["off"]);

    let inFlight = 0;
    let maxInFlight = 0;
    const metricsHosts: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/metrics") {
        metricsHosts.push(parsed.hostname);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return jsonResponse({
          engine: { vram_free_mib: 6144 },
        });
      }
      if (parsed.pathname === "/v1/status") {
        return jsonResponse({
          service: "basalt",
          machine: { gpu: { used_mib: 18432, total_mib: 24576, temp_c: 43, util_pct: 12 } },
        });
      }
      return jsonResponse({}, 404);
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("status", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.equal(metricsHosts.length, 6, "disabled servers are skipped");
    assert.equal(metricsHosts.includes("off.example"), false);
    assert.ok(maxInFlight <= 4, `concurrency bounded to 4 (saw ${maxInFlight})`);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /VRAM \[████████░░\] 75% · 18\.0\/24\.0 GiB/);
    assert.match(msg, /43°C/);
    assert.doesNotMatch(msg, /VRAM unavailable/);
  });

  it("renders the list gracefully when metrics fail without extra notifications", async () => {
    const state = makeStatusState(["ok-server", "bad-server"]);

    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/metrics") {
        if (parsed.hostname === "bad-server.example") {
          return jsonResponse({}, 401);
        }
        return jsonResponse({
          hardware: {
            gpus: [{ mem_used: 1024 * 1024 * 1024, mem_total: 2048 * 1024 * 1024 }],
          },
        });
      }
      return jsonResponse({}, 404);
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("status", ctx.ctx);

    // Exactly one notification: metrics failures never emit their own.
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /VRAM \[█████░░░░░\] 50% · 1\.0\/2\.0 GiB/);
    assert.match(msg, /VRAM unavailable \(HTTP 401\)/);
  });

  it("humanizes metrics failures into short secret-free reasons", async () => {
    const state = makeStatusState(["http500", "neterr", "timedout", "badsecret"]);

    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname !== "/metrics") return jsonResponse({}, 404);
      switch (parsed.hostname) {
        case "http500.example":
          return jsonResponse({}, 500);
        case "neterr.example":
          throw new TypeError("boom-socket-detail");
        case "timedout.example":
          throw new DOMException("timed out", "TimeoutError");
        default:
          return jsonResponse({});
      }
    };

    // A failing !command secret resolution never reaches fetch and must
    // become the generic "error" reason.
    const server = state.results.get("badsecret");
    if (server) {
      server.server.apiKey = "!exit 1";
    }

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("status", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /VRAM unavailable \(HTTP 500\)/);
    assert.match(msg, /VRAM unavailable \(network error\)/);
    // basalt-typescript-sdk classifies a TimeoutError thrown directly by fetch
    // as a network error unless its own deadline timer aborted the request.
    assert.match(msg, /\[timedout\][\s\S]*VRAM unavailable \(network error\)/);
    assert.match(msg, /VRAM unavailable \(error\)/);
    // Internal failure details must never leak into the rendered reason.
    assert.equal(msg.includes("boom-socket-detail"), false);
  });

  it("renders no VRAM lines when the command signal is aborted", async () => {
    const state = makeStatusState(["gpu"]);
    const controller = new AbortController();
    controller.abort();

    let metricsCalls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/metrics") metricsCalls += 1;
      return jsonResponse({ machine: { gpu: { used_mib: 100, total_mib: 200 } } });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl, signal: controller.signal });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("status", ctx.ctx);

    assert.equal(metricsCalls, 0, "aborted status performs no metrics requests");
    assert.equal(ctx.notifications.length, 1);
    assert.doesNotMatch(ctx.notifications[0]?.msg ?? "", /VRAM/);
    assert.match(ctx.notifications[0]?.msg ?? "", /\[gpu\]/);
  });

  it("caps the metrics request timeout at 5 seconds", async (t) => {
    const state = makeStatusState(["slow"]);
    const slowServer = state.results.get("slow");
    if (slowServer) {
      slowServer.server.timeoutMs = 600_000;
    }

    const observedTimeouts: number[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", ((fn: Parameters<typeof setTimeout>[0], ms?: number, ...args: unknown[]) => {
      observedTimeouts.push(ms ?? -1);
      return originalSetTimeout(fn, ms, ...(args as []));
    }) as typeof setTimeout);

    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/v1/status") {
        return jsonResponse({ service: "basalt", machine: { gpu: { used_mib: 100, total_mib: 200 } } });
      }
      if (parsed.pathname === "/metrics") {
        return jsonResponse({ engine: {} });
      }
      return jsonResponse({}, 404);
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("status", ctx.ctx);

    assert.ok(
      observedTimeouts.some((ms) => ms > 0 && ms <= 5000),
      "the metrics request runs with the capped 5000ms timeout",
    );
    assert.equal(
      observedTimeouts.some((ms) => ms > 5000),
      false,
      "a long server timeout never reaches the request",
    );
    assert.match(ctx.notifications[0]?.msg ?? "", /VRAM \[█████░░░░░\] 50% · 0\.1\/0\.2 GiB/);
  });

  it("renders no VRAM lines when the signal aborts during metrics requests", async () => {
    const state = makeStatusState(["gpu"]);
    const controller = new AbortController();

    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/metrics") {
        // Abort while the metrics request is in flight: its failure must not
        // surface as a VRAM error line.
        controller.abort();
        throw new Error("aborted");
      }
      return jsonResponse({ status: "ok" });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl, signal: controller.signal });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("status", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.doesNotMatch(msg, /VRAM/);
    assert.match(msg, /\[gpu\]/);
  });

  it("shows the compact catalog for list while status keeps the rich view", async () => {
    const state = makeStatusState(["gpu"]);
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/v1/status") {
        return jsonResponse({ service: "basalt", machine: { gpu: { used_mib: 1024, total_mib: 2048 } } });
      }
      if (parsed.pathname === "/metrics") {
        return jsonResponse({ engine: {} });
      }
      return jsonResponse({}, 404);
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const listCtx = createMockCtx();
    await mock.commandHandler("list", listCtx.ctx);
    const listMsg = listCtx.notifications[0]?.msg ?? "";
    assert.match(listMsg, /\[gpu\] · 1 model/);
    assert.doesNotMatch(listMsg, /VRAM/);
    assert.doesNotMatch(listMsg, /api=openai-completions/);

    const statusCtx = createMockCtx();
    await mock.commandHandler("status", statusCtx.ctx);
    const statusMsg = statusCtx.notifications[0]?.msg ?? "";
    assert.match(statusMsg, /\[gpu\] http:\/\/gpu\.example:8080/);
    assert.match(statusMsg, /VRAM/);
    assert.match(statusMsg, /no-reasoning/);
  });

  it("keeps list fast without fetching metrics", async () => {
    const state = makeStatusState(["fast"]);
    let metricsCalls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/metrics") metricsCalls += 1;
      return jsonResponse({ status: "ok" });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("list", ctx.ctx);

    assert.equal(metricsCalls, 0);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /\[fast\]/);
  });

  it("marks the active model in both list and status", async () => {
    const state = createRuntimeState();
    state.results.set("local", {
      server: { name: "local", baseUrl: "http://127.0.0.1:8080" },
      ok: true,
      latencyMs: 5,
      models: [
        makeModel({ id: "qwen3-8b", status: "loaded" }),
        makeModel({ id: "other-model", status: "unloaded" }),
      ],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 2,
      syncedAt: Date.now(),
    });

    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/v1/status") {
        return jsonResponse({ service: "basalt", machine: { gpu: { used_mib: 100, total_mib: 200 } } });
      }
      return jsonResponse({ engine: {} });
    };
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const model = { provider: "local", id: "qwen3-8b" };

    const listCtx = createMockCtx({ model });
    await mock.commandHandler("list", listCtx.ctx);
    const listLines = (listCtx.notifications[0]?.msg ?? "").split("\n");
    const activeListLine = listLines.find((l) => l.includes("qwen3-8b"));
    const otherListLine = listLines.find((l) => l.includes("other-model"));
    assert.ok(activeListLine?.startsWith("▸ "), "active list row is marked");
    assert.ok(otherListLine !== undefined && !otherListLine.includes("▸"),
      "inactive list rows are not marked");

    const statusCtx = createMockCtx({ model });
    await mock.commandHandler("status", statusCtx.ctx);
    const statusLines = (statusCtx.notifications[0]?.msg ?? "").split("\n");
    const activeStatusLine = statusLines.find((l) => l.includes("qwen3-8b"));
    const otherStatusLine = statusLines.find((l) => l.includes("other-model"));
    assert.ok(activeStatusLine?.startsWith("▸ "), "active status row is marked");
    assert.ok(otherStatusLine !== undefined && !otherStatusLine.includes("▸"),
      "inactive status rows are not marked");
  });

  it("status with a server argument renders only that server and fetches only its metrics", async () => {
    const state = createRuntimeState();
    for (const name of ["gpu", "cpu"]) {
      state.results.set(name, {
        server: { name, baseUrl: `http://${name}.example:8080` },
        ok: true,
        latencyMs: 5,
        models: [makeModel({ id: `${name}-m`, status: "loaded" })],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 1,
        syncedAt: Date.now(),
      });
    }

    const metricsHosts: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/metrics") metricsHosts.push(parsed.hostname);
      return jsonResponse({ machine: { gpu: { used_mib: 100, total_mib: 200 } } });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("status gpu", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.deepEqual(metricsHosts, ["gpu.example"], "only the target server is queried");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /\[gpu\]/);
    assert.match(msg, /gpu-m/);
    assert.doesNotMatch(msg, /\[cpu\]/);
    assert.doesNotMatch(msg, /cpu-m/);
  });

  it("status explains unknown and not-yet-synced servers without metrics requests", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "http://gpu.example:8080" }],
    }));

    let metricsCalls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      if (new URL(String(input)).pathname === "/metrics") metricsCalls += 1;
      return jsonResponse({});
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
    });
    assert.ok(mock.commandHandler);

    // Configured but never synced: point at refresh instead of erroring.
    const unsyncedCtx = createMockCtx();
    await mock.commandHandler("status gpu", unsyncedCtx.ctx);
    assert.equal(unsyncedCtx.notifications.length, 1);
    assert.equal(unsyncedCtx.notifications[0]?.level, "warning");
    assert.match(
      unsyncedCtx.notifications[0]?.msg ?? "",
      /Server "gpu" has not been synced yet\. Run \/basalt refresh gpu\./,
    );

    // Unknown name: a plain not-found error.
    const unknownCtx = createMockCtx();
    await mock.commandHandler("status ghost", unknownCtx.ctx);
    assert.equal(unknownCtx.notifications.length, 1);
    assert.equal(unknownCtx.notifications[0]?.level, "error");
    assert.match(unknownCtx.notifications[0]?.msg ?? "", /Server "ghost" was not found\./);

    assert.equal(metricsCalls, 0, "missing servers never trigger metrics requests");
  });

  it("reports disabled servers without metrics or a refresh suggestion", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "off", baseUrl: "http://off.example:8080", enabled: false }],
    }));

    let metricsCalls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      if (new URL(String(input)).pathname === "/metrics") metricsCalls += 1;
      return jsonResponse({});
    };

    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
    });
    assert.ok(mock.commandHandler);

    // Configured but disabled and never synced: a plain disabled notice,
    // without the refresh hint a syncable server would get.
    const disabledCtx = createMockCtx();
    await mock.commandHandler("status off", disabledCtx.ctx);
    assert.equal(disabledCtx.notifications.length, 1);
    assert.equal(disabledCtx.notifications[0]?.level, "warning");
    assert.match(disabledCtx.notifications[0]?.msg ?? "", /Server "off" is disabled\./);
    assert.doesNotMatch(disabledCtx.notifications[0]?.msg ?? "", /refresh/);

    // Disabled with a stale runtime result: still disabled, no metrics.
    state.results.set("off", {
      server: { name: "off", baseUrl: "http://off.example:8080", enabled: false },
      ok: true,
      latencyMs: 5,
      models: [makeModel({ id: "stale-m", status: "loaded" })],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    });
    const staleCtx = createMockCtx();
    await mock.commandHandler("status off", staleCtx.ctx);
    assert.equal(staleCtx.notifications.length, 1);
    assert.equal(staleCtx.notifications[0]?.level, "warning");
    assert.match(staleCtx.notifications[0]?.msg ?? "", /Server "off" is disabled\./);
    assert.doesNotMatch(staleCtx.notifications[0]?.msg ?? "", /stale-m/);

    // Enabled in config but disabled in the runtime result: disabled too.
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "off", baseUrl: "http://off.example:8080" }],
    }));
    const enabledCtx = createMockCtx();
    await mock.commandHandler("status off", enabledCtx.ctx);
    assert.equal(enabledCtx.notifications.length, 1);
    assert.equal(enabledCtx.notifications[0]?.level, "warning");
    assert.match(enabledCtx.notifications[0]?.msg ?? "", /Server "off" is disabled\./);

    assert.equal(metricsCalls, 0, "disabled servers never trigger metrics requests");
  });
});

describe("/basalt refresh with a server argument", () => {
  function twoServerConfig(): { globalPath: string; projectPath: string } {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "local", baseUrl: "http://127.0.0.1:8080" },
        { name: "remote", baseUrl: "http://remote.example:8080" },
      ],
    }));
    return paths;
  }

  for (const command of ["refresh local", "refresh"]) {
    it(`${command} reapplies the active session level against the updated model`, async () => {
      const mock = createMockPi();
      const { ctx } = createMockCtx({ model: { provider: "local", id: "m" } });
      let efforts = ["low", "high"];
      registerBasaltCommand(mock.api, createRuntimeState(), {
        ...twoServerConfig(),
        env: {},
        fetchImpl: async (input) => new URL(String(input)).pathname === "/health"
          ? jsonResponse({ service: "basalt", status: "ok" })
          : jsonResponse({
              data: [{ id: "m", reasoning: { supported_efforts: efforts } }],
            }),
      });
      await mock.commandHandler!("refresh local", ctx);
      let level: "high" | "xhigh" = "high";
      Object.defineProperty(ctx, "thinkingLevel", { get: () => level });
      const reapplied: string[] = [];
      mock.api.setThinkingLevel = (requested) => {
        reapplied.push(requested);
        // Stand in for Pi's setter, using the newly registered capabilities.
        const map = mock.providers.get("local")?.models?.[0]?.thinkingLevelMap;
        if (requested === "high" && map?.high === null && map.xhigh === "xhigh") level = "xhigh";
      };
      efforts = ["low", "xhigh"];
      await mock.commandHandler!("refresh remote", ctx);
      assert.deepEqual(reapplied, [], "same model ID on another provider is irrelevant");
      await mock.commandHandler!(command, ctx);
      assert.deepEqual(reapplied, ["high"]);
      assert.equal(ctx.thinkingLevel, "xhigh");
      assert.deepEqual(mock.setModelCalls, [], "no model reselection");
    });
  }

  it("reads the live session level from pi.getThinkingLevel when ctx omits it", async () => {
    const mock = createMockPi();
    const { ctx } = createMockCtx({ model: { provider: "local", id: "m" } });
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...twoServerConfig(),
      env: {},
      fetchImpl: async (input) => new URL(String(input)).pathname === "/health"
        ? jsonResponse({ service: "basalt", status: "ok" })
        : jsonResponse({
            data: [{ id: "m", reasoning: { supported_efforts: ["low", "high"] } }],
          }),
    });
    assert.equal(ctx.thinkingLevel, undefined);
    const reapplied: string[] = [];
    mock.api.getThinkingLevel = () => "high";
    mock.api.setThinkingLevel = (requested) => {
      reapplied.push(requested);
    };
    await mock.commandHandler!("refresh local", ctx);
    assert.deepEqual(reapplied, ["high"]);
  });

  it("refreshes only the target server and updates its state", async () => {
    const paths = twoServerConfig();
    const fetchedHosts: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/health") {
        return jsonResponse({ service: "basalt", status: "ok" });
      }
      fetchedHosts.push(parsed.host);
      return jsonResponse({
        object: "list",
        data: [{ id: "qwen3-8b", status: { value: "loaded" }, context_length: 32768 }],
      });
    };

    const mock = createMockPi();
    const state = createRuntimeState();
    let refreshed = false;
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      fetchImpl,
      onRefresh: () => { refreshed = true; },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh local", ctx.ctx);

    assert.deepEqual(fetchedHosts, ["127.0.0.1:8080"], "only the target server is fetched");
    assert.equal(refreshed, true);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /local: 1 model available/);
    assert.equal(state.results.has("local"), true);
    assert.equal(state.results.has("remote"), false, "the other server is untouched");
    assert.ok(mock.providers.has("local"));
    assert.equal(mock.providers.has("remote"), false);
  });

  it("reports a single refresh failure as a warning via formatSyncFailure", async () => {
    const paths = twoServerConfig();
    const fetchImpl: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl,
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh local", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    assert.match(ctx.notifications[0]?.msg ?? "", /local is unreachable/);
  });

  it("errors for an unknown server without any network call", async () => {
    const paths = twoServerConfig();
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return jsonResponse({ object: "list", data: [] });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl,
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh ghost", ctx.ctx);

    assert.equal(fetchCalls, 0);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /Server "ghost" was not found\./);
  });

  it("skips a disabled server without any network call", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "off", baseUrl: "http://off.example:8080", enabled: false }],
    }));
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return jsonResponse({ object: "list", data: [] });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl,
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh off", ctx.ctx);

    assert.equal(fetchCalls, 0);
    assert.equal(ctx.notifications.length, 1);
    assert.match(ctx.notifications[0]?.msg ?? "", /Server "off" is disabled\./);
    assert.ok(["warning", "error"].includes(ctx.notifications[0]?.level ?? ""));
  });

  it("cleans stale state for a targeted refresh of a disabled server", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "off", baseUrl: "http://off.example:8080", enabled: false }],
    }));
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return jsonResponse({ object: "list", data: [] });
    };

    const mock = createMockPi();
    const state = createRuntimeState();
    // Stale runtime state left behind before the server was disabled.
    const stale: ServerSyncResult = {
      server: { name: "off", baseUrl: "http://off.example:8080" },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    };
    state.results.set("off", stale);
    state.registeredProviders.add("off");
    mock.providers.set("off", { baseUrl: "http://off.example:8080" });
    state.syncTokens = new Map([["off", Symbol("pending")]]);

    let refreshed = false;
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      fetchImpl,
      onRefresh: () => { refreshed = true; },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh off", ctx.ctx);

    assert.equal(fetchCalls, 0, "a disabled server is never refreshed over the network");
    assert.equal(mock.providers.has("off"), false, "provider unregistered");
    assert.deepEqual(mock.unregistered, ["off"]);
    assert.equal(state.results.has("off"), false, "stale result deleted");
    assert.equal(state.syncTokens?.has("off"), false, "pending sync token removed");
    assert.equal(refreshed, true, "onRefresh fires after real cleanup");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    assert.match(ctx.notifications[0]?.msg ?? "", /Server "off" is disabled\./);
  });

  it("cleans stale state for a targeted refresh of a server removed from config", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "local", baseUrl: "http://127.0.0.1:8080" }],
    }));
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return jsonResponse({ object: "list", data: [] });
    };

    const mock = createMockPi();
    const state = createRuntimeState();
    // Stale runtime state for a server that no longer exists in any config.
    const stale: ServerSyncResult = {
      server: { name: "ghost", baseUrl: "http://ghost.example:8080" },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    };
    state.results.set("ghost", stale);
    state.registeredProviders.add("ghost");
    mock.providers.set("ghost", { baseUrl: "http://ghost.example:8080" });
    state.syncTokens = new Map([["ghost", Symbol("pending")]]);

    let refreshed = false;
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      fetchImpl,
      onRefresh: () => { refreshed = true; },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh ghost", ctx.ctx);

    assert.equal(fetchCalls, 0, "an unknown server is never refreshed over the network");
    assert.equal(mock.providers.has("ghost"), false, "provider unregistered");
    assert.deepEqual(mock.unregistered, ["ghost"]);
    assert.equal(state.results.has("ghost"), false, "stale result deleted");
    assert.equal(state.syncTokens?.has("ghost"), false, "pending sync token removed");
    assert.equal(refreshed, true, "onRefresh fires after real cleanup");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /Server "ghost" was not found\./);
  });

  it("keeps a plain unknown targeted refresh free of cleanup side effects", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({ servers: [] }));
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return jsonResponse({ object: "list", data: [] });
    };

    const mock = createMockPi();
    const state = createRuntimeState();
    let refreshed = false;
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      fetchImpl,
      onRefresh: () => { refreshed = true; },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh ghost", ctx.ctx);

    assert.equal(fetchCalls, 0);
    assert.equal(refreshed, false, "no refresh callback when nothing was cleaned");
    assert.deepEqual(mock.unregistered, []);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /Server "ghost" was not found\./);
  });

  it("reports an aborted single refresh neutrally", async () => {
    const paths = twoServerConfig();
    const controller = new AbortController();
    controller.abort();

    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      signal: controller.signal,
      fetchImpl: async () => jsonResponse({ object: "list", data: [{ id: "a" }] }),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh local", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /aborted/i);
    assert.doesNotMatch(ctx.notifications[0]?.msg ?? "", /unreachable|failed|timed out/i);
    assert.equal(state.results.has("local"), false);
  });
});

describe("/basalt info", () => {
  function infoState(): BasaltRuntimeState {
    const state = createRuntimeState();
    state.results.set("local", {
      server: { name: "local", baseUrl: "http://127.0.0.1:8080" },
      ok: true,
      latencyMs: 5,
      models: [
        makeModel({ id: "qwen3-8b", status: "loaded" }),
        makeModel({ id: "broken", status: "failed", statusError: "CUDA out of memory" }),
      ],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 2,
      syncedAt: Date.now(),
    });
    state.results.set("remote", {
      server: { name: "remote", baseUrl: "http://remote.example:8080" },
      ok: true,
      latencyMs: 7,
      models: [makeModel({ id: "qwen3-8b", status: "unloaded" })],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    });
    return state;
  }

  it("shows details for server/model and for a bare unique id", async () => {
    const mock = createMockPi();
    registerBasaltCommand(mock.api, infoState(), {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    const directCtx = createMockCtx();
    await mock.commandHandler("info local/qwen3-8b", directCtx.ctx);
    assert.equal(directCtx.notifications.length, 1);
    assert.equal(directCtx.notifications[0]?.level, "info");
    const directMsg = directCtx.notifications[0]?.msg ?? "";
    // The title line is the sanitized model id alone, so the notification
    // prefix never shifts the indented rows below.
    assert.match(directMsg, /Basalt: qwen3-8b\n/);
    assert.match(directMsg, /  Provider\s+local · http:\/\/127\.0\.0\.1:8080/);
    assert.match(directMsg, /  Status\s+●/);

    // A bare id unique across servers resolves without the server prefix.
    const bareCtx = createMockCtx();
    await mock.commandHandler("info broken", bareCtx.ctx);
    assert.equal(bareCtx.notifications.length, 1);
    assert.equal(bareCtx.notifications[0]?.level, "info");
    assert.match(bareCtx.notifications[0]?.msg ?? "", /Basalt: broken\n/);
    assert.match(bareCtx.notifications[0]?.msg ?? "", /  Provider\s+local/);
  });

  it("shows usage without a target instead of opening a picker", async () => {
    const mock = createMockPi();
    registerBasaltCommand(mock.api, infoState(), {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({ mode: "tui" });
    await mock.commandHandler("info", ctx.ctx);

    assert.equal(ctx.selectPrompts.length, 0, "info never opens the interactive picker");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /Usage: \/basalt info <server\/model>/);
  });

  it("errors for unknown models", async () => {
    const mock = createMockPi();
    registerBasaltCommand(mock.api, infoState(), {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    // Known server, unknown model id.
    const ctx = createMockCtx();
    await mock.commandHandler("info local/nonexistent", ctx.ctx);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /Model "local\/nonexistent" not found/);

    // Unknown server prefix falls through to the shared resolver.
    const unknownCtx = createMockCtx();
    await mock.commandHandler("info ghost/model", unknownCtx.ctx);
    assert.equal(unknownCtx.notifications.length, 1);
    assert.equal(unknownCtx.notifications[0]?.level, "error");
    assert.match(unknownCtx.notifications[0]?.msg ?? "", /not found/i);
  });

  it("includes the failure cause when the model statusError is set", async () => {
    const mock = createMockPi();
    registerBasaltCommand(mock.api, infoState(), {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("info local/broken", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Status\s+✕ failed \(CUDA out of memory\)/);
  });

  it("adds per-model metrics to info details and tolerates failures", async (t) => {
    const requested: string[] = [];
    const mock = createMockPi();
    registerBasaltCommand(mock.api, infoState(), {
      env: {},
      fetchImpl: async (input) => {
        const parsed = new URL(String(input));
        requested.push(`${parsed.pathname}${parsed.search}`);
        return jsonResponse({
          live: {
            tok_s: 25.4,
            prefill_tok_s_mean: 0,
            slots: { total: 2, active: 1, queue_depth: 0 },
          },
          hardware: {
            ram_used: 2 * 1024 ** 3,
            ram_total: 8 * 1024 ** 3,
          },
          engine: { ram_experts_mib: 512 },
        });
      },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("info local/qwen3-8b", ctx.ctx);
    assert.deepEqual(requested, ["/metrics?model=qwen3-8b"]);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Metrics\s+slots 1\/2 · 25\.4 tok\/s/);
    assert.match(msg, /Memory\s+RAM 2\.0\/8\.0 GiB · experts 0\.5 GiB/);

    // A failing metrics endpoint never blocks or breaks info details.
    const failing = createMockPi();
    registerBasaltCommand(failing.api, infoState(), {
      env: {},
      fetchImpl: async () => jsonResponse({}, 500),
    });
    assert.ok(failing.commandHandler);
    const failingCtx = createMockCtx();
    await failing.commandHandler("info local/qwen3-8b", failingCtx.ctx);
    assert.equal(failingCtx.notifications.length, 1);
    assert.equal(failingCtx.notifications[0]?.level, "info");
    const failingMsg = failingCtx.notifications[0]?.msg ?? "";
    assert.match(failingMsg, /  Status\s+● loaded/);
    assert.equal(failingMsg.includes("Metrics"), false);
    assert.equal(failingMsg.includes("Memory"), false);

    // The best-effort metrics request is capped at 3 seconds.
    const observedTimeouts: number[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", ((fn: Parameters<typeof setTimeout>[0], ms?: number, ...args: unknown[]) => {
      observedTimeouts.push(ms ?? -1);
      return originalSetTimeout(fn, ms, ...(args as []));
    }) as typeof setTimeout);
    const slowState = infoState();
    const slowServer = slowState.results.get("local");
    if (slowServer) slowServer.server.timeoutMs = 600_000;
    const timed = createMockPi();
    registerBasaltCommand(timed.api, slowState, {
      env: {},
      fetchImpl: async () => jsonResponse({ engine: {} }),
    });
    assert.ok(timed.commandHandler);
    await timed.commandHandler("info local/qwen3-8b", createMockCtx().ctx);
    assert.ok(
      observedTimeouts.some((ms) => ms > 0 && ms <= 3000),
      "per-model info metrics use a 3000ms cap",
    );
    assert.equal(observedTimeouts.some((ms) => ms > 3000), false);
  });

  it("reports an ambiguous bare id as an error instead of opening a picker", async () => {
    const mock = createMockPi();
    registerBasaltCommand(mock.api, infoState(), {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    // qwen3-8b exists on both local and remote: even in TUI mode info must
    // stay non-interactive and demand a server/model target.
    const ctx = createMockCtx({ mode: "tui" });
    await mock.commandHandler("info qwen3-8b", ctx.ctx);
    assert.equal(ctx.selectPrompts.length, 0, "info never opens the interactive picker");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(
      ctx.notifications[0]?.msg ?? "",
      /Model "qwen3-8b" exists on multiple servers\. Specify server\/model\./,
    );
  });

  it("resolves server/model targets by raw id as well as config id", async () => {
    const state = infoState();
    // An adapter entry whose raw id differs from its server-facing id.
    state.results.get("local")?.models.push(
      makeModel({ id: "adapter-alias", raw: makeBasaltModel({ id: "adapter-real" }), parent: "qwen3-8b" }),
    );
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("info local/adapter-real", ctx.ctx);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Basalt: adapter-alias\n/);
    assert.match(msg, /  Provider\s+local/);
    assert.match(msg, /  Parent\s+qwen3-8b/);
  });

  it("errors for an unknown server/model without opening a picker", async () => {
    const mock = createMockPi();
    registerBasaltCommand(mock.api, infoState(), {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({ mode: "tui" });
    await mock.commandHandler("info ghost/nonexistent", ctx.ctx);
    assert.equal(ctx.selectPrompts.length, 0);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /not found/i);
  });

  it("shows failed models from skippedFailed with their cause", async () => {
    const state = createRuntimeState();
    state.results.set("demo", {
      server: { name: "demo", baseUrl: "http://demo.example:8080" },
      ok: true,
      latencyMs: 5,
      models: [makeModel({ id: "one", status: "loaded" })],
      skippedFailed: [
        makeBasaltModel({ id: "two", state: "failed", stateRaw: "failed", stateError: "CUDA out of memory" }),
      ],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    });
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    // A server/model target resolves the failed row and shows its cause.
    const directCtx = createMockCtx();
    await mock.commandHandler("info demo/two", directCtx.ctx);
    assert.equal(directCtx.notifications.length, 1);
    assert.equal(directCtx.notifications[0]?.level, "info");
    const directMsg = directCtx.notifications[0]?.msg ?? "";
    assert.match(directMsg, /Basalt: two\n/);
    assert.match(directMsg, /  Provider\s+demo/);
    assert.match(directMsg, /  Status\s+✕ failed \(CUDA out of memory\)/);

    // A bare unique id resolves the failed row as well.
    const bareCtx = createMockCtx();
    await mock.commandHandler("info two", bareCtx.ctx);
    assert.equal(bareCtx.notifications.length, 1);
    assert.equal(bareCtx.notifications[0]?.level, "info");
    const bareMsg = bareCtx.notifications[0]?.msg ?? "";
    assert.match(bareMsg, /Basalt: two\n/);
    assert.match(bareMsg, /  Provider\s+demo/);
    assert.match(bareMsg, /  Status\s+✕ failed \(CUDA out of memory\)/);

    // Unknown ids still report not found.
    const missingCtx = createMockCtx();
    await mock.commandHandler("info demo/three", missingCtx.ctx);
    assert.equal(missingCtx.notifications.length, 1);
    assert.equal(missingCtx.notifications[0]?.level, "error");
    assert.match(missingCtx.notifications[0]?.msg ?? "", /not found/);
  });

  it("keeps failed models in the ambiguity check for bare ids", async () => {
    const state = createRuntimeState();
    state.results.set("local", {
      server: { name: "local", baseUrl: "http://127.0.0.1:8080" },
      ok: true,
      latencyMs: 5,
      models: [makeModel({ id: "qwen3-8b", status: "loaded" })],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    });
    state.results.set("remote", {
      server: { name: "remote", baseUrl: "http://remote.example:8080" },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [
        makeBasaltModel({ id: "qwen3-8b", state: "failed", stateRaw: "failed", stateError: "OOM" }),
      ],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    // Loaded on local AND failed on remote: ambiguous even in TUI mode.
    const ctx = createMockCtx({ mode: "tui" });
    await mock.commandHandler("info qwen3-8b", ctx.ctx);
    assert.equal(ctx.selectPrompts.length, 0, "info never opens the interactive picker");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(
      ctx.notifications[0]?.msg ?? "",
      /Model "qwen3-8b" exists on multiple servers\. Specify server\/model\./,
    );
  });
});
