import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createLifecycle } from "../src/lifecycle.ts";
import { createRuntimeState, syncServer } from "../src/sync.ts";
import type { BasaltServerConfig, PiCommandContext, PiExtensionAPI } from "../src/types.ts";

async function setup(fetchImpl: typeof fetch) {
  const state = createRuntimeState();
  const server: BasaltServerConfig = { name: "local", baseUrl: "http://localhost", timeoutMs: 1 };
  const notices: string[] = [];
  const phases: string[] = [];
  const pi = {
    registerProvider() {},
    unregisterProvider() {},
    registerCommand() {},
    on() {},
  } satisfies PiExtensionAPI;
  const ctx = { ui: { notify(msg: string) { notices.push(msg); } } } as PiCommandContext;
  await syncServer(pi, server, state, { fetchImpl: async () => models("unloaded") });
  const lifecycle = createLifecycle(pi, state, {
    fetchImpl,
    onProgress: (_, id, phase) => phases.push(`${id} ${phase}`),
  });
  return { lifecycle, state, server, ctx, notices, phases };
}

function models(value: string) {
  return Response.json({ data: [
    { id: "base", status: { value } },
    { id: "adapter", parent: "base", status: { value } },
    { id: "other", status: { value: "starting" } },
  ] });
}

describe("model lifecycle", () => {
  it("shares one load across adapters and refreshes the whole server on completion", async () => {
    const methods: string[] = [];
    const { lifecycle, state, server, ctx, notices, phases } = await setup(async (_, init) => {
      methods.push(init!.method!);
      if (init?.method !== "POST") return models("loaded");
      await delay(15);
      assert.equal(init.signal?.aborted, false);
      return Response.json({ status: "loaded" });
    });
    const first = lifecycle.load(server, "adapter", ctx);
    assert.deepEqual(phases, ["base loading"]);
    assert.equal(first, lifecycle.load(server, "base", ctx));
    lifecycle.watch(server, "adapter", ctx);
    await first;
    assert.deepEqual(methods, ["POST", "GET"]);
    assert.deepEqual(phases, ["base loading", "base ready"]);
    assert.equal(state.results.get(server.name)?.models[1].status, "loaded");
    assert.match(notices[1], /Ready in \d+\.\ds/);
  });

  it("observes first-message loading without requesting another load", async () => {
    const methods: string[] = [];
    const { lifecycle, server, ctx, phases } = await setup(async (_, init) => {
      methods.push(init!.method!);
      return models("loaded");
    });
    lifecycle.watch(server, "base", ctx);
    for (let i = 0; i < 60 && phases.length < 2; i++) await delay(25);
    lifecycle.stop();
    assert.deepEqual(phases, ["base loading", "base ready"]);
    assert.deepEqual(methods, ["GET", "GET"]);
  });

  it("aborts pending work on shutdown and suppresses stale callbacks", async () => {
    let signal: AbortSignal | undefined;
    const { lifecycle, server, ctx, phases, notices } = await setup(async (_, init) => {
      signal = init?.signal ?? undefined;
      return Response.json({});
    });
    const pending = lifecycle.load(server, "base", ctx);
    lifecycle.stop();
    await pending;
    assert.ok(signal?.aborted);
    assert.deepEqual(phases, ["base loading"]);
    assert.equal(notices.length, 1);
  });

  it("reports load failure without exposing the response body", async () => {
    const { lifecycle, server, ctx, phases, notices } = await setup(async () =>
      new Response("sensitive content", { status: 409 }));
    await lifecycle.load(server, "base", ctx);
    assert.deepEqual(phases, ["base loading", "base failed"]);
    assert.doesNotMatch(notices.join(" "), /sensitive/);
  });

  it("treats a load timeout as uncertain and honors the dedicated timeout", async () => {
    const { lifecycle, server, ctx, phases, notices } = await setup(async (_, init) => {
      await delay(20);
      init?.signal?.throwIfAborted();
      return models("loaded");
    });
    await lifecycle.load({ ...server, loadTimeoutMs: 5 }, "base", ctx);
    assert.deepEqual(phases, ["base loading", "base unknown"]);
    assert.match(notices[1], /timeout/);
  });
});

it("expires during a slow readiness refresh without registering a late result", async () => {
  const { lifecycle, state, server, ctx, phases } = await setup(async (_, init) => {
    if (init?.method === "POST") return Response.json({});
    await delay(50);
    return models("loaded");
  });
  server.timeoutMs = 5000;
  server.loadTimeoutMs = 20;
  const previous = state.results.get(server.name);
  await lifecycle.load(server, "base", ctx);
  assert.deepEqual(phases, ["base loading", "base unknown"]);
  assert.equal(state.results.get(server.name), previous);
  assert.equal(lifecycle.isRunning(server, "base"), false);
});

it("stays quiet when the readiness refresh is superseded by a newer sync", async () => {
  const state = createRuntimeState();
  const server: BasaltServerConfig = {
    name: "local",
    baseUrl: "http://localhost",
    timeoutMs: 5000,
  };
  const notices: string[] = [];
  const phases: string[] = [];
  const pi = {
    registerProvider() {},
    unregisterProvider() {},
    registerCommand() {},
    on() {},
  } satisfies PiExtensionAPI;
  const ctx = { ui: { notify(msg: string) { notices.push(msg); } } } as PiCommandContext;

  let modelsBegun!: () => void;
  const modelsStarted = new Promise<void>((resolve) => { modelsBegun = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let firstModels = true;

  const lifecycle = createLifecycle(pi, state, {
    fetchImpl: async (_, init) => {
      if (init?.method === "POST") return Response.json({ status: "loaded" });
      if (firstModels) {
        firstModels = false;
        modelsBegun();
        await gate;
      }
      return models("loaded");
    },
    onProgress: (_, id, phase) => phases.push(`${id} ${phase}`),
  });

  const pending = lifecycle.load(server, "base", ctx);
  await modelsStarted;
  // A newer sync takes over the server state while the readiness poll is in
  // flight; the older poll must not warn about readiness afterwards.
  await syncServer(pi, server, state, {
    fetchImpl: async () => models("loaded"),
  });
  release();
  await pending;

  assert.deepEqual(phases, ["base loading"]);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /Loading/);
  assert.equal(
    notices.some((n) => n.includes("Could not confirm readiness")),
    false,
  );
  assert.equal(lifecycle.isRunning(server, "base"), false);
});
