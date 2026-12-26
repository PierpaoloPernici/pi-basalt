import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createLifecycle } from "../src/lifecycle.ts";
import { createRuntimeState, syncServer } from "../src/sync.ts";
import type { BasaltServerConfig, PiCommandContext, PiExtensionAPI } from "../src/types.ts";

async function setup(
  fetchImpl: typeof fetch,
  options: { pollIntervalMs?: number; server?: Partial<BasaltServerConfig> } = {},
) {
  const state = createRuntimeState();
  const server: BasaltServerConfig = {
    name: "local",
    baseUrl: "http://localhost",
    timeoutMs: 5000,
    ...options.server,
  };
  const notices: string[] = [];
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
    pollIntervalMs: options.pollIntervalMs,
  });
  return { lifecycle, state, server, ctx, notices };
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
    const { lifecycle, state, server, ctx, notices } = await setup(async (_, init) => {
      methods.push(init!.method!);
      if (init?.method !== "POST") return models("loaded");
      await delay(15);
      assert.equal(init.signal?.aborted, false);
      return Response.json({ status: "loaded" });
    });
    const first = lifecycle.load(server, "adapter", ctx);
    assert.match(notices[0], /Loading/);
    assert.equal(first, lifecycle.load(server, "base", ctx));
    lifecycle.watch(server, "adapter", ctx);
    await first;
    assert.deepEqual(methods, ["POST", "GET"]);
    assert.equal(state.results.get(server.name)?.models[1].status, "loaded");
    assert.equal(notices.length, 2);
    assert.match(notices[1], /Ready in \d+\.\ds/);
  });

  it("observes first-message loading without requesting another load", async () => {
    const methods: string[] = [];
    const { lifecycle, server, ctx, notices } = await setup(async (_, init) => {
      methods.push(init!.method!);
      return models("loaded");
    });
    lifecycle.watch(server, "base", ctx);
    for (let i = 0; i < 80 && notices.length < 2; i++) await delay(25);
    lifecycle.stop();
    assert.match(notices[0], /Loading/);
    assert.match(notices[1], /Ready in \d+\.\ds/);
    assert.deepEqual(methods, ["GET", "GET"]);
  });

  it("aborts pending work on shutdown and suppresses stale callbacks", async () => {
    let signal: AbortSignal | undefined;
    const { lifecycle, server, ctx, notices } = await setup(async (_, init) => {
      signal = init?.signal ?? undefined;
      return Response.json({});
    });
    const pending = lifecycle.load(server, "base", ctx);
    lifecycle.stop();
    await pending;
    assert.ok(signal?.aborted);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /Loading/);
  });

  it("reports load failure without exposing the response body", async () => {
    const { lifecycle, server, ctx, notices } = await setup(async () =>
      new Response("sensitive content", { status: 409 }));
    await lifecycle.load(server, "base", ctx);
    assert.equal(notices.length, 2);
    assert.match(notices[1], /Failed to load .* after \d+\.\ds \(http\)/);
    assert.doesNotMatch(notices.join(" "), /sensitive/);
  });

  it("treats a readiness deadline as uncertain and honors the dedicated timeout", async () => {
    const { lifecycle, server, ctx, notices } = await setup(
      async (_, init) => {
        await delay(50, undefined, { signal: init?.signal ?? undefined });
        return models("loaded");
      },
      { server: { timeoutMs: 5000, loadTimeoutMs: 5 } },
    );
    await lifecycle.load(server, "base", ctx);
    assert.equal(notices.length, 2);
    assert.match(notices[1], /Could not confirm readiness .* \(timeout\)/);
  });

  it("backs off readiness polls adaptively and keeps them increasing", async () => {
    const pollTimes: number[] = [];
    const { lifecycle, server, ctx, notices } = await setup(
      async (_, init) => {
        if (init?.method === "POST") return Response.json({ status: "loaded" });
        pollTimes.push(performance.now());
        return models("unloaded");
      },
      { pollIntervalMs: 20, server: { loadTimeoutMs: 600 } },
    );
    await lifecycle.load(server, "base", ctx);
    // An explicit iteration performs a refresh GET plus a poll GET, so the
    // intervals alternate (poll delay, ~0ms, next poll delay, ...).
    const delays = pollTimes.slice(1).filter((_, i) => i % 2 === 0)
      .map((t, i) => t - pollTimes.filter((_, j) => j % 2 === 0)[i]);
    assert.ok(delays.length >= 3, `expected several poll delays, got ${delays.length}`);
    // The backoff must grow (20 -> 40 -> 80 ...) until the deadline clamps it.
    for (let i = 1; i < delays.length - 1; i++) {
      assert.ok(delays[i] >= delays[i - 1] - 5,
        `poll delays must not shrink: ${delays.map((n) => n.toFixed(1)).join(", ")}`);
    }
    assert.match(notices[1], /Could not confirm readiness/);
  });

  it("stops passive observation after bounded idle polls and warns once", async () => {
    let polls = 0;
    const pollTimes: number[] = [];
    const { lifecycle, server, ctx, notices } = await setup(async (_, init) => {
      if (init?.method === "POST") throw new Error("passive watch must not POST");
      polls += 1;
      pollTimes.push(performance.now());
      return models("unloaded");
    }, { pollIntervalMs: 5 });
    lifecycle.watch(server, "base", ctx);
    for (let i = 0; i < 100 && polls < 5; i++) await delay(10);
    // Give the bounded run of idle polls time to finish and warn.
    for (let i = 0; i < 50 && notices.length < 2; i++) await delay(10);
    assert.equal(polls, 5);
    // Passive polls are one GET per iteration: delays back off 5 -> 10 -> 20
    // -> 40ms before the idle cap stops the job.
    const intervals = pollTimes.slice(1).map((t, i) => t - pollTimes[i]);
    assert.ok(intervals.length === 4, `expected 4 poll intervals, got ${intervals.length}`);
    for (let i = 1; i < intervals.length; i++) {
      assert.ok(intervals[i] >= intervals[i - 1] - 4,
        `poll delays must not shrink: ${intervals.map((n) => n.toFixed(1)).join(", ")}`);
    }
    assert.equal(notices.length, 2);
    assert.match(notices[0], /Loading/);
    assert.match(notices[1], /Could not confirm readiness/);
    assert.equal(lifecycle.isRunning(server, "base"), false);
  });

  it("keeps polling explicit loads past the passive idle limit until the deadline", async () => {
    let polls = 0;
    const { lifecycle, server, ctx, notices } = await setup(async (_, init) => {
      if (init?.method === "POST") return Response.json({ status: "loaded" });
      polls += 1;
      return models("unloaded");
    }, { pollIntervalMs: 5, server: { timeoutMs: 5000, loadTimeoutMs: 400 } });
    await lifecycle.load(server, "base", ctx);
    // More polls than the passive idle cap: explicit loads only stop at the
    // readiness deadline (one POST + initial refresh + repeated polls).
    assert.ok(polls >= 6, `expected explicit load to keep polling, got ${polls}`);
    assert.equal(notices.length, 2);
    assert.match(notices[1], /Could not confirm readiness/);
  });

  it("lets a slow load POST fail on its own timeout without consuming the readiness budget", async () => {
    let gets = 0;
    const { lifecycle, server, ctx, notices } = await setup(async (_, init) => {
      if (init?.method === "POST") {
        // Hang well past both the client request timeout and the observed
        // window; only the abort signal can end it.
        await delay(5000, undefined, { signal: init.signal ?? undefined });
        return models("loaded");
      }
      gets += 1;
      return models("unloaded");
    }, { server: { timeoutMs: 30, loadTimeoutMs: 3000 } });
    const started = performance.now();
    await lifecycle.load(server, "base", ctx);
    const elapsedMs = performance.now() - started;
    // The POST must fail on the client timeout (~30ms), not the 3000ms
    // readiness budget, and never reach the readiness polling phase.
    assert.ok(elapsedMs < 1000, `expected fast failure, took ${elapsedMs.toFixed(0)}ms`);
    assert.equal(gets, 0);
    assert.equal(notices.length, 2);
    assert.match(notices[1], /Could not confirm readiness .* \(timeout\)/);
  });
});

it("expires during a slow readiness refresh without registering a late result", async () => {
  const { lifecycle, state, server, ctx, notices } = await setup(
    async (_, init) => {
      if (init?.method === "POST") return Response.json({});
      await delay(50);
      return models("loaded");
    },
    { server: { timeoutMs: 5000, loadTimeoutMs: 20 } },
  );
  const previous = state.results.get(server.name);
  await lifecycle.load(server, "base", ctx);
  assert.equal(notices.length, 2);
  assert.match(notices[1], /Could not confirm readiness/);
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

  assert.equal(notices.length, 1);
  assert.match(notices[0], /Loading/);
  assert.equal(
    notices.some((n) => n.includes("Could not confirm readiness")),
    false,
  );
  assert.equal(lifecycle.isRunning(server, "base"), false);
});