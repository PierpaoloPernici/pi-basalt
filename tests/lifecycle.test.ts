import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createLifecycle } from "../src/lifecycle.ts";
import { createRuntimeState, syncServer } from "../src/sync.ts";
import type {
  BasaltServerConfig,
  PiCommandContext,
  PiExtensionAPI,
} from "../src/types.ts";

async function setup(
  fetchImpl: typeof fetch,
  options: {
    pollIntervalMs?: number;
    progressThrottleMs?: number;
    passiveIdleTimeoutMs?: number;
    server?: Partial<BasaltServerConfig>;
    /** Provide a recording ui.setStatus so in-place progress can be asserted. */
    withStatus?: boolean;
  } = {},
) {
  const state = createRuntimeState();
  const server: BasaltServerConfig = {
    name: "local",
    baseUrl: "http://localhost",
    timeoutMs: 5000,
    ...options.server,
  };
  const notices: string[] = [];
  const statusUpdates: Array<{ key: string; text: string | undefined }> = [];
  const pi = {
    registerProvider() {},
    unregisterProvider() {},
    registerCommand() {},
    on() {},
  } satisfies PiExtensionAPI;
  const ui: {
    notify(msg: string): void;
    setStatus?: (key: string, text: string | undefined) => void;
  } = {
    notify(msg: string) {
      notices.push(msg);
    },
  };
  if (options.withStatus) {
    ui.setStatus = (key, text) => {
      statusUpdates.push({ key, text });
    };
  }
  const ctx = { ui } as PiCommandContext;
  await syncServer(pi, server, state, {
    fetchImpl: async (url) =>
      String(url).includes("/health") ? healthOk() : models("unloaded"),
  });
  const lifecycle = createLifecycle(pi, state, {
    fetchImpl,
    pollIntervalMs: options.pollIntervalMs,
    progressThrottleMs: options.progressThrottleMs,
    passiveIdleTimeoutMs: options.passiveIdleTimeoutMs,
  });
  return { lifecycle, state, server, ctx, notices, statusUpdates };
}

function healthOk() {
  return Response.json({ service: "basalt", status: "ok" });
}

function loadOk() {
  return Response.json({ service: "basalt", status: "loaded", loaded: true });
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
    const requests: string[] = [];
    const { lifecycle, state, server, ctx, notices } = await setup(async (url, init) => {
      const path = new URL(String(url)).pathname;
      requests.push(`${init?.method ?? "GET"} ${path}`);
      if (init?.method !== "POST") {
        return path.includes("/health") ? healthOk() : models("loaded");
      }
      await delay(15);
      assert.equal(init.signal?.aborted, false);
      return loadOk();
    });
    const first = lifecycle.load(server, "adapter", ctx);
    assert.match(notices[0], /Loading/);
    assert.equal(first, lifecycle.load(server, "base", ctx));
    lifecycle.watch(server, "adapter", ctx);
    await first;
    // Exactly one POST /v1/load (SDK may also fire a concurrent GET /health progress probe),
    // followed by syncServer refreshing /health and /v1/models.
    assert.equal(requests.filter((r) => r.startsWith("POST ")).length, 1);
    assert.equal(requests[0], "POST /v1/load");
    assert.equal(requests.filter((r) => r === "GET /v1/models").length, 1);
    assert.ok(requests.includes("GET /health"));
    assert.equal(state.results.get(server.name)?.models[1].status, "loaded");
    assert.equal(notices.length, 2);
    assert.match(notices[1], /Ready in \d+\.\ds/);
  });

  it("observes first-message loading without requesting another load", async () => {
    const methods: string[] = [];
    const { lifecycle, server, ctx, notices } = await setup(async (url, init) => {
      methods.push(init!.method!);
      return String(url).includes("/health") ? healthOk() : models("loaded");
    });
    lifecycle.watch(server, "base", ctx);
    for (let i = 0; i < 80 && notices.length < 2; i++) await delay(25);
    lifecycle.stop();
    assert.match(notices[0], /Loading/);
    assert.match(notices[1], /Ready in \d+\.\ds/);
    // Poll GET /v1/models, then syncServer GET /health + GET /v1/models
    assert.deepEqual(methods, ["GET", "GET", "GET"]);
  });

  it("aborts pending work on shutdown and suppresses stale callbacks", async () => {
    let signal: AbortSignal | undefined;
    const { lifecycle, server, ctx, notices } = await setup(async (_, init) => {
      if (init?.method === "POST") {
        signal = init?.signal ?? undefined;
        await delay(5000, undefined, { signal: init.signal ?? undefined });
      }
      return loadOk();
    });
    const pending = lifecycle.load(server, "base", ctx);
    for (let i = 0; i < 100 && !signal; i++) await delay(5);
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

  it("reports the failed model's server-side error as the load cause", async () => {
    const { lifecycle, server, ctx, notices, statusUpdates } = await setup(
      async (url, init) => {
        if (init?.method === "POST") return loadOk();
        if (String(url).includes("/health")) return healthOk();
        return Response.json({ data: [
          { id: "base", status: { value: "failed", error: "OOM" } },
          { id: "adapter", parent: "base", status: { value: "failed", error: "OOM" } },
          { id: "other", status: { value: "starting" } },
        ] });
      },
      { withStatus: true },
    );
    await lifecycle.load(server, "base", ctx);
    assert.equal(notices.length, 2);
    assert.match(notices[1], /Failed to load "local\/base" after \d+\.\ds: OOM\./);
    // The progress status key is cleared when the job fails.
    assert.equal(statusUpdates[statusUpdates.length - 1]?.text, undefined);
  });

  it("includes the sanitized server reason of a structured load failure", async () => {
    const { lifecycle, server, ctx, notices } = await setup(async () =>
      Response.json({ error: { message: "model busy: GPU full" } }, { status: 409 }));
    await lifecycle.load(server, "base", ctx);
    assert.equal(notices.length, 2);
    assert.match(notices[1], /Failed to load .* after \d+\.\ds \(http: model busy: GPU full\)/);
  });

  it("updates progress in place via setStatus without percent notices", async () => {
    const percents = [10, 40, 70];
    let healthCalls = 0;
    let polls = 0;
    const { lifecycle, server, ctx, notices, statusUpdates } = await setup(
      async (url, init) => {
        if (init?.method === "POST") return loadOk();
        if (String(url).includes("/health")) {
          if (polls === 0 || polls >= 6) return healthOk();
          const percent = percents[Math.min(healthCalls, percents.length - 1)];
          healthCalls += 1;
          return Response.json({ service: "basalt", status: "loading", loading: true, percent }, { status: 503 });
        }
        polls += 1;
        return models(polls >= 6 ? "loaded" : "unloaded");
      },
      { pollIntervalMs: 10, withStatus: true },
    );
    await lifecycle.load(server, "base", ctx);
    // Progress never becomes a notification line when setStatus exists.
    assert.equal(notices.some((n) => n.includes("%")), false);
    assert.match(notices[0], /Loading/);
    assert.match(notices[notices.length - 1], /Ready in/);
    // In-place updates carry a strictly increasing percentage on a stable key.
    assert.ok(statusUpdates.every((u) => u.key === 'basalt:load:["local","http://localhost","base"]'));
    const shown = statusUpdates
      .map((u) => u.text)
      .filter((t): t is string => typeof t === "string")
      .map((t) => Number(t.match(/Loading "local\/base"… (\d+)%$/)?.[1]));
    assert.deepEqual(shown, [10, 40, 70]);
    // The status key is cleared once the job is ready.
    assert.equal(statusUpdates[statusUpdates.length - 1]?.text, undefined);
  });

  it("keeps load status keys distinct when the server URL changes mid-load", async () => {
    const oldKey = 'basalt:load:["local","http://localhost","base"]';
    const newKey = 'basalt:load:["local","http://new-host","base"]';
    let oldFetchInFlight = false;
    let newProgressSeen = false;
    let newPolls = 0;
    const { lifecycle, state, server, ctx, notices, statusUpdates } = await setup(
      async (url, init) => {
        const host = String(url);
        if (host.includes("new-host")) {
          if (init?.method === "POST") return loadOk();
          if (host.includes("/health")) {
            newProgressSeen = true;
            return Response.json({ service: "basalt", status: "loading", loading: true, percent: 40 }, { status: 503 });
          }
          newPolls += 1;
          return models(newPolls >= 6 ? "loaded" : "unloaded");
        }
        // The old host answers slowly so the stale job is still in flight
        // when the URL change and the new load begin.
        if (init?.method === "POST") return loadOk();
        if (host.includes("/health")) return Response.json({ service: "basalt", status: "loading", percent: 10 }, { status: 503 });
        oldFetchInFlight = true;
        await delay(60);
        oldFetchInFlight = false;
        return models("unloaded");
      },
      { pollIntervalMs: 10, withStatus: true },
    );
    const newServer: BasaltServerConfig = { ...server, baseUrl: "http://new-host" };

    const oldPending = lifecycle.load(server, "base", ctx);
    // Wait until the stale job is mid-fetch against the old URL.
    for (let i = 0; i < 400 && !oldFetchInFlight; i++) await delay(5);
    assert.ok(oldFetchInFlight, "expected the old job to be fetching");

    // The server URL changes while the old job is still in flight.
    state.results.get(server.name)!.server = { ...server, baseUrl: "http://new-host" };
    const newPending = lifecycle.load(newServer, "base", ctx);

    // Wait until the new job reports progress under its own key.
    for (let i = 0; i < 400 && !newProgressSeen; i++) await delay(5);
    assert.ok(newProgressSeen, "expected the new job to report progress");

    // The stale job settles silently; the new job reaches Ready.
    await oldPending;
    await newPending;

    // The stale job never cleared the new job's indicator. A normally
    // completing job clears its own key twice (once on Ready, once when the
    // job settles); the stale job must not add a third clear to the new key.
    const newKeyClears = statusUpdates.filter(
      (u) => u.key === newKey && u.text === undefined,
    );
    assert.equal(newKeyClears.length, 2);
    assert.equal(statusUpdates[statusUpdates.length - 1]?.key, newKey);
    assert.equal(statusUpdates[statusUpdates.length - 1]?.text, undefined);
    // The new job showed in-place progress under its own key.
    assert.ok(statusUpdates.some(
      (u) => u.key === newKey && typeof u.text === "string",
    ));
    // The stale job cleared its own distinct key instead.
    assert.ok(statusUpdates.some(
      (u) => u.key === oldKey && u.text === undefined,
    ));
    assert.ok(notices.some((n) => /Ready in/.test(n)));
  });

  it("cancels a running load silently and clears its progress status", async () => {
    const signals: AbortSignal[] = [];
    const { lifecycle, server, ctx, notices, statusUpdates } = await setup(
      async (url, init) => {
        if (init?.signal) signals.push(init.signal);
        if (init?.method === "POST") return loadOk();
        if (String(url).includes("/health")) {
          if (statusUpdates.length > 0) {
            await delay(5000, undefined, { signal: init?.signal ?? undefined });
          }
          return Response.json({ service: "basalt", status: "loading", percent: 25 }, { status: 503 });
        }
        return models("unloaded");
      },
      { pollIntervalMs: 10, withStatus: true },
    );
    const pending = lifecycle.load(server, "base", ctx);
    // Wait until the job reported some in-place progress.
    for (let i = 0; i < 200 && statusUpdates.length === 0; i++) await delay(5);
    assert.ok(statusUpdates.length > 0, "expected in-place progress updates");
    assert.equal(statusUpdates[0]?.text, 'Loading "local/base"… 25%');
    lifecycle.cancel(server, "base");
    // Cancelling again, or a job that does not exist, stays safe.
    lifecycle.cancel(server, "base");
    lifecycle.cancel(server, "missing-model");
    await pending;
    // Only the initial Loading notice: no Ready, failure or deadline warning.
    assert.equal(notices.length, 1);
    assert.match(notices[0], /Loading/);
    assert.equal(lifecycle.isRunning(server, "base"), false);
    assert.ok(signals.some((s) => s.aborted), "expected an in-flight request signal to be aborted");
    // The progress status key was cleared for the cancelled job.
    assert.equal(statusUpdates[statusUpdates.length - 1]?.text, undefined);
  });

  it("cancels every active job for a server by name", async () => {
    const signals = new Map<string, AbortSignal>();
    const { lifecycle, server, ctx, notices, statusUpdates } = await setup(
      async (url, init) => {
        const host = new URL(String(url)).host;
        if (init?.method === "POST") {
          if (init.signal) signals.set(host, init.signal);
          await delay(5000, undefined, { signal: init.signal ?? undefined });
          return loadOk();
        }
        return models("unloaded");
      },
      { pollIntervalMs: 10, withStatus: true },
    );
    const remoteServer: BasaltServerConfig = {
      ...server,
      name: "remote",
      baseUrl: "http://remote.localhost",
    };
    const localPending = lifecycle.load(server, "base", ctx);
    const remotePending = lifecycle.load(remoteServer, "base", ctx);
    for (let i = 0; i < 200 && signals.size < 2; i++) await delay(5);
    assert.equal(signals.size, 2);
    lifecycle.cancelServer(server.name);
    await localPending;
    assert.equal(signals.get("localhost")?.aborted, true);
    assert.equal(signals.get("remote.localhost")?.aborted, false);
    assert.equal(lifecycle.isRunning(server, "base"), false);
    assert.equal(lifecycle.isRunning(remoteServer, "base"), true);
    // The local job's status was cleared, the remote job's was not.
    assert.ok(statusUpdates.some((u) => u.text === undefined &&
      u.key.includes('"local"')));
    assert.equal(
      statusUpdates.some((u) => u.text === undefined && u.key.includes('"remote"')),
      false,
    );
    // Cancelling an unknown server or repeating the call is a no-op.
    lifecycle.cancelServer("missing");
    lifecycle.cancelServer(server.name);
    lifecycle.cancelServer(remoteServer.name);
    await remotePending;
    assert.equal(notices.length, 2, "both cancelled loads stay silent after Loading");
  });

  it("cancels only jobs whose server is no longer active", async () => {
    const signals = new Map<string, AbortSignal>();
    const { lifecycle, server, ctx, notices } = await setup(
      async (url, init) => {
        const host = new URL(String(url)).host;
        if (init?.method === "POST") {
          if (init.signal) signals.set(host, init.signal);
          await delay(5000, undefined, { signal: init.signal ?? undefined });
          return loadOk();
        }
        return models("unloaded");
      },
      { pollIntervalMs: 10 },
    );
    const remoteServer: BasaltServerConfig = {
      ...server,
      name: "remote",
      baseUrl: "http://remote.localhost",
    };
    const localPending = lifecycle.load(server, "base", ctx);
    const remotePending = lifecycle.load(remoteServer, "base", ctx);
    for (let i = 0; i < 200 && signals.size < 2; i++) await delay(5);
    assert.equal(signals.size, 2);
    lifecycle.cancelServersExcept(new Set([server.name]));
    await remotePending;
    assert.equal(signals.get("remote.localhost")?.aborted, true);
    assert.equal(signals.get("localhost")?.aborted, false);
    assert.equal(lifecycle.isRunning(server, "base"), true);
    assert.equal(lifecycle.isRunning(remoteServer, "base"), false);
    lifecycle.stop();
    await localPending;
    assert.equal(notices.length, 2);
  });

  it("starts a new load after cancel while the old job is still settling", async () => {
    let postCount = 0;
    const { lifecycle, server, ctx, notices } = await setup(async (url, init) => {
      if (init?.method === "POST") {
        postCount += 1;
        if (postCount === 1) {
          // The first load hangs until the cancel aborts it.
          await delay(5000, undefined, { signal: init.signal ?? undefined });
        }
        return loadOk();
      }
      return String(url).includes("/health") ? healthOk() : models("loaded");
    });
    const first = lifecycle.load(server, "base", ctx);
    // Let the first POST get in flight before cancelling.
    for (let i = 0; i < 100 && postCount === 0; i++) await delay(5);
    assert.equal(postCount, 1);
    lifecycle.cancel(server, "base");
    const second = lifecycle.load(server, "base", ctx);
    await Promise.all([first, second]);
    // The cancelled load stays silent; the new load reaches Ready.
    assert.equal(postCount, 2);
    assert.equal(notices.length, 3);
    assert.match(notices[0], /Loading/);
    assert.match(notices[1], /Loading/);
    assert.match(notices[2], /Ready in/);
    assert.equal(lifecycle.isRunning(server, "base"), false);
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
    assert.match(notices[1], /Could not confirm readiness .* \(timeout/);
  });

  it("backs off readiness polls adaptively and keeps them increasing", async () => {
    const pollTimes: number[] = [];
    const { lifecycle, server, ctx, notices } = await setup(
      async (url, init) => {
        if (init?.method === "POST") return loadOk();
        // Health probes carry no progress here and must not disturb the
        // recorded readiness poll timings.
        if (String(url).includes("/health")) return Response.json({ service: "basalt", status: "ok" });
        pollTimes.push(performance.now());
        return models("unloaded");
      },
      { pollIntervalMs: 20, server: { loadTimeoutMs: 600 } },
    );
    await lifecycle.load(server, "base", ctx);
    // One readiness GET per iteration while the model stays loading, so the
    // consecutive poll intervals are exactly the adaptive backoff delays.
    const delays = pollTimes.slice(1).map((t, i) => t - pollTimes[i]);
    assert.ok(delays.length >= 3, `expected several poll delays, got ${delays.length}`);
    // The backoff must grow (20 -> 40 -> 80 ...) until the deadline clamps it.
    for (let i = 1; i < delays.length - 1; i++) {
      assert.ok(delays[i] >= delays[i - 1] - 5,
        `poll delays must not shrink: ${delays.map((n) => n.toFixed(1)).join(", ")}`);
    }
    assert.match(notices[1], /Could not confirm readiness/);
  });

  it("reports increasing weight-loading progress for explicit loads", async () => {
    const percents = [10, 10, 50, 90];
    let healthCalls = 0;
    let polls = 0;
    const { lifecycle, server, ctx, notices } = await setup(
      async (url, init) => {
        if (init?.method === "POST") return loadOk();
        if (String(url).includes("/health")) {
          if (polls === 0) return healthOk();
          const percent = percents[Math.min(healthCalls, percents.length - 1)];
          healthCalls += 1;
          return Response.json({ service: "basalt", status: "loading", loading: true, loaded: false, percent }, { status: 503 });
        }
        polls += 1;
        return models(polls >= 6 ? "loaded" : "unloaded");
      },
      { pollIntervalMs: 20, progressThrottleMs: 5 },
    );
    await lifecycle.load(server, "base", ctx);
    const progress = notices.filter((n) => /… \d+%$/.test(n));
    // The repeated 10% probe emits nothing (value unchanged); every other
    // announcement carries a strictly higher rounded percentage.
    assert.deepEqual(
      progress.map((n) => Number(n.match(/… (\d+)%$/)?.[1])),
      [10, 50, 90],
    );
    for (const n of progress) assert.match(n, /Loading "local\/base"… \d+%$/);
    assert.ok(healthCalls >= 4, `expected a health probe per poll, got ${healthCalls}`);
    assert.match(notices[notices.length - 1], /Ready in \d+\.\ds/);
  });

  it("reports progress from HTTP 503 health loading payloads and their message", async () => {
    let polls = 0;
    const { lifecycle, server, ctx, notices, statusUpdates } = await setup(
      async (url, init) => {
        if (init?.method === "POST") return loadOk();
        if (String(url).includes("/health")) {
          return Response.json({
            service: "basalt",
            status: "loading",
            loading: true,
            percent: null,
            progress: 0.45,
            message: "loading the model's\nweights",
          }, { status: 503 });
        }
        polls += 1;
        return models(polls >= 4 ? "loaded" : "unloaded");
      },
      { pollIntervalMs: 10, progressThrottleMs: 5, withStatus: true },
    );
    await lifecycle.load(server, "base", ctx);
    // With a status line, progress stays in place instead of notifications.
    assert.equal(notices.some((n) => /… \d+%/.test(n)), false);
    assert.ok(statusUpdates.some(
      (u) => u.text === 'Loading "local/base"… 45% — loading the model\'s weights',
    ));
    assert.match(notices[notices.length - 1], /Ready in \d+\.\ds/);
  });

  it("throttles progress notifications to one per window", async () => {
    let healthCalls = 0;
    let polls = 0;
    const { lifecycle, server, ctx, notices } = await setup(
      async (url, init) => {
        if (init?.method === "POST") return loadOk();
        if (String(url).includes("/health")) {
          if (polls === 0) return healthOk();
          healthCalls += 1;
          // Every probe reports a new percentage; the default 5000ms throttle
          // window must still admit only the first one within this short load.
          return Response.json({ service: "basalt", status: "loading", percent: 5 + healthCalls * 10 }, { status: 503 });
        }
        polls += 1;
        return models("unloaded");
      },
      // The deadline must leave enough remaining budget for the progress
      // probe gate (remaining > 750ms) to keep probing during the load.
      { pollIntervalMs: 10, server: { loadTimeoutMs: 800 } },
    );
    await lifecycle.load(server, "base", ctx);
    const progress = notices.filter((n) => /… \d+%$/.test(n));
    assert.equal(progress.length, 1);
    assert.match(progress[0], /Loading "local\/base"… 15%$/);
    assert.ok(healthCalls >= 2, `expected repeated health probes, got ${healthCalls}`);
    assert.match(notices[notices.length - 1], /Could not confirm readiness/);
  });

  it("drops out-of-range health percentages and never emits 0%", async () => {
    const percents = [-5, 0, 150, 150];
    let healthCalls = 0;
    let polls = 0;
    const { lifecycle, server, ctx, notices } = await setup(
      async (url, init) => {
        if (init?.method === "POST") return loadOk();
        if (String(url).includes("/health")) {
          if (polls === 0) return healthOk();
          const percent = percents[Math.min(healthCalls, percents.length - 1)];
          healthCalls += 1;
          return Response.json({ service: "basalt", status: "loading", loading: true, loaded: false, percent }, { status: 503 });
        }
        polls += 1;
        return models(polls >= 6 ? "loaded" : "unloaded");
      },
      { pollIntervalMs: 20, progressThrottleMs: 5 },
    );
    await lifecycle.load(server, "base", ctx);
    const progress = notices.filter((n) => /… \d+%$/.test(n));
    // SDK parsePercent drops values outside 0..100 (so -5 and 150 become null),
    // and 0 never emits a progress line.
    assert.deepEqual(progress, []);
    assert.match(notices[notices.length - 1], /Ready in \d+\.\ds/);
  });

  it("confirms readiness quickly while the /health probe hangs", async () => {
    let polls = 0;
    let healthCalls = 0;
    const { lifecycle, server, ctx, notices } = await setup(
      async (url, init) => {
        if (init?.method === "POST") return loadOk();
        if (String(url).includes("/health")) {
          if (polls === 0 || polls >= 3) return healthOk();
          healthCalls += 1;
          // The probe never resolves: it only ends when its timeout signal
          // aborts it, and its bounded timeout must not stall the load.
          await new Promise((_resolve, reject) => {
            const signal = init?.signal;
            if (signal?.aborted) reject(new Error("aborted"));
            else signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
          return Response.json({ service: "basalt", status: "loading", percent: 50 }, { status: 503 });
        }
        polls += 1;
        return models(polls >= 3 ? "loaded" : "unloaded");
      },
      { pollIntervalMs: 10, server: { timeoutMs: 200, loadTimeoutMs: 5000 } },
    );
    const started = performance.now();
    await lifecycle.load(server, "base", ctx);
    const elapsedMs = performance.now() - started;
    // Readiness comes from /v1/models only: one bounded hanging probe must
    // not delay the Ready announcement beyond a fraction of the budget.
    assert.ok(healthCalls >= 1, `expected at least one health probe, got ${healthCalls}`);
    assert.ok(elapsedMs < 1000, `expected fast readiness despite hanging probe, took ${elapsedMs.toFixed(0)}ms`);
    assert.equal(notices.length, 2);
    assert.match(notices[0], /Loading/);
    assert.match(notices[1], /Ready in \d+\.\ds/);
    // A hanging probe reports nothing and never hangs the job.
    assert.equal(notices.some((n) => n.includes("%")), false);
  });

  it("keeps passive watch jobs silent: no health probes, no progress", async () => {
    let healthRequestsBeforeReady = 0;
    let readySeen = false;
    const { lifecycle, server, ctx, notices } = await setup(async (url, init) => {
      if (init?.method === "POST") throw new Error("passive watch must not POST");
      if (String(url).includes("/health")) {
        if (!readySeen) {
          healthRequestsBeforeReady += 1;
          return Response.json({ service: "basalt", status: "loading", percent: 42 }, { status: 503 });
        }
        return healthOk();
      }
      readySeen = true;
      return models("loaded");
    }, { pollIntervalMs: 5 });
    lifecycle.watch(server, "base", ctx);
    for (let i = 0; i < 100 && notices.length < 2; i++) await delay(10);
    lifecycle.stop();
    // Passive polling never probes /health; only syncServer calls it after ready.
    assert.equal(healthRequestsBeforeReady, 0);
    assert.equal(notices.length, 2);
    assert.match(notices[0], /Loading/);
    assert.match(notices[1], /Ready in \d+\.\ds/);
    assert.equal(notices.some((n) => n.includes("%")), false);
  });

  it("swallows /health failures without failing the load", async () => {
    let polls = 0;
    let healthCalls = 0;
    const { lifecycle, server, ctx, notices } = await setup(async (url, init) => {
      if (init?.method === "POST") return loadOk();
      if (String(url).includes("/health")) {
        if (polls === 0 || polls >= 3) return healthOk();
        healthCalls += 1;
        return new Response("unavailable", { status: 500 });
      }
      polls += 1;
      return models(polls >= 3 ? "loaded" : "unloaded");
    }, { pollIntervalMs: 10 });
    await lifecycle.load(server, "base", ctx);
    assert.ok(healthCalls >= 1, `expected at least one health probe, got ${healthCalls}`);
    assert.equal(notices.length, 2);
    assert.match(notices[0], /Loading/);
    assert.match(notices[1], /Ready in \d+\.\ds/);
  });

  it("never reports progress after the load is already ready", async () => {
    let polls = 0;
    const { lifecycle, server, ctx, notices } = await setup(async (url, init) => {
      if (init?.method === "POST") return loadOk();
      if (String(url).includes("/health")) {
        // The probe resolves only after the readiness poll has already
        // confirmed the model: its late result must stay silent.
        return await new Promise<Response>((resolve) => {
          setTimeout(() => resolve(Response.json({ service: "basalt", status: "loading", percent: 60 }, { status: 503 })), 80);
        });
      }
      polls += 1;
      return models(polls >= 2 ? "loaded" : "unloaded");
    }, { pollIntervalMs: 10, progressThrottleMs: 5 });
    await lifecycle.load(server, "base", ctx);
    // Wait past the late probe resolution before asserting silence.
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(notices.length, 2);
    assert.match(notices[0], /Loading/);
    assert.match(notices[1], /Ready in \d+\.\ds/);
    assert.equal(notices.some((n) => n.includes("%")), false, "no progress after Ready");
  });

  it("stops passive observation after the idle grace period and warns once", async () => {
    let polls = 0;
    const pollTimes: number[] = [];
    const { lifecycle, server, ctx, notices } = await setup(async (_, init) => {
      if (init?.method === "POST") throw new Error("passive watch must not POST");
      polls += 1;
      pollTimes.push(performance.now());
      return models("unloaded");
    }, { pollIntervalMs: 5, passiveIdleTimeoutMs: 90 });
    const started = performance.now();
    lifecycle.watch(server, "base", ctx);
    for (let i = 0; i < 100 && notices.length < 2; i++) await delay(10);
    const elapsedMs = performance.now() - started;
    assert.ok(polls >= 3, `expected at least 3 polls before idle timeout, got ${polls}`);
    assert.ok(elapsedMs < 500, `expected passive watch to stop promptly, took ${elapsedMs.toFixed(0)}ms`);
    // Passive polls are one GET per iteration: unclamped delays back off
    // monotonically (5 -> 10 -> 20 -> ...) before the idle timeout clamps the
    // final wait and stops the job.
    const intervals = pollTimes.slice(1).map((t, i) => t - pollTimes[i]);
    assert.ok(intervals.length >= 3, `expected at least 3 poll intervals, got ${intervals.length}`);
    for (let i = 1; i < intervals.length - 1; i++) {
      assert.ok(intervals[i] >= intervals[i - 1] - 4,
        `poll delays must not shrink: ${intervals.map((n) => n.toFixed(1)).join(", ")}`);
    }
    assert.equal(notices.length, 2);
    assert.match(notices[0], /Loading/);
    assert.match(notices[1], /Could not confirm readiness/);
    assert.equal(lifecycle.isRunning(server, "base"), false);
  });

  it("keeps passive observation active past the idle timeout while loading or starting", async () => {
    let polls = 0;
    let healthRequestsBeforeReady = 0;
    let readySeen = false;
    let startedAt = 0;
    const { lifecycle, server, ctx, notices } = await setup(async (url, init) => {
      if (init?.method === "POST") throw new Error("passive watch must not POST");
      if (String(url).includes("/health")) {
        if (!readySeen) {
          healthRequestsBeforeReady += 1;
          return Response.json({ percent: 50 });
        }
        return healthOk();
      }
      polls += 1;
      if (polls === 1) return models("starting");
      if (polls < 5 || performance.now() - startedAt < 80) return models("loading");
      readySeen = true;
      return models("loaded");
    }, { pollIntervalMs: 5, passiveIdleTimeoutMs: 40 });
    startedAt = performance.now();
    lifecycle.watch(server, "base", ctx);
    for (let i = 0; i < 100 && notices.length < 2; i++) await delay(10);
    // Passive polling never probes /health; only syncServer calls it after ready.
    assert.equal(healthRequestsBeforeReady, 0);
    assert.ok(polls >= 5, `expected polling past idle timeout, got ${polls} polls`);
    assert.equal(notices.length, 2);
    assert.match(notices[0], /Loading/);
    assert.match(notices[1], /Ready in \d+\.\ds/);
    assert.equal(notices.some((n) => n.includes("Could not confirm readiness")), false);
    assert.equal(lifecycle.isRunning(server, "base"), false);
  });

  it("keeps polling explicit loads past the passive idle limit until the deadline", async () => {
    let polls = 0;
    const { lifecycle, server, ctx, notices } = await setup(async (url, init) => {
      if (init?.method === "POST") return loadOk();
      if (String(url).includes("/health")) return healthOk();
      polls += 1;
      return models("unloaded");
    }, { pollIntervalMs: 5, passiveIdleTimeoutMs: 40, server: { timeoutMs: 5000, loadTimeoutMs: 250 } });
    await lifecycle.load(server, "base", ctx);
    // More polls than the passive idle timeout: explicit loads only stop at the
    // readiness deadline (one POST + initial refresh + repeated polls).
    assert.ok(polls >= 6, `expected explicit load to keep polling, got ${polls}`);
    assert.equal(notices.length, 2);
    assert.match(notices[1], /Could not confirm readiness/);
  });

  it("lets a slow load POST fail on its own timeout without consuming the readiness budget", async () => {
    let modelGets = 0;
    const { lifecycle, server, ctx, notices } = await setup(async (url, init) => {
      if (init?.method === "POST") {
        // Hang well past both the client request timeout and the observed
        // window; only the abort signal can end it.
        await delay(5000, undefined, { signal: init.signal ?? undefined });
        return loadOk();
      }
      if (String(url).includes("/v1/models")) modelGets += 1;
      return String(url).includes("/health") ? healthOk() : models("unloaded");
    }, { server: { timeoutMs: 30, loadTimeoutMs: 3000 } });
    const started = performance.now();
    await lifecycle.load(server, "base", ctx);
    const elapsedMs = performance.now() - started;
    // The POST must fail on the client timeout (~30ms), not the 3000ms
    // readiness budget, and never reach the readiness polling phase.
    assert.ok(elapsedMs < 1000, `expected fast failure, took ${elapsedMs.toFixed(0)}ms`);
    assert.equal(modelGets, 0);
    assert.equal(notices.length, 2);
    assert.match(notices[1], /Could not confirm readiness .* \(timeout/);
  });

  it("never issues two /v1/models GETs in one poll iteration", async () => {
    const getModelStarts: number[] = [];
    const { lifecycle, server, ctx, notices } = await setup(
      async (url, init) => {
        if (init?.method === "POST") return loadOk();
        if (String(url).includes("/health")) return Response.json({ service: "basalt", status: "ok" });
        if (String(url).includes("/v1/models")) getModelStarts.push(performance.now());
        return models("unloaded");
      },
      { pollIntervalMs: 20, server: { loadTimeoutMs: 400 } },
    );
    await lifecycle.load(server, "base", ctx);
    // The loading refresh sync and every readiness poll hit /v1/models. No
    // iteration may issue both back-to-back: every consecutive GET start gap
    // must be at least the poll interval (minus scheduler tolerance), not
    // just the adaptive backoff delays between polls.
    assert.ok(
      getModelStarts.length >= 3,
      `expected several /v1/models GETs, got ${getModelStarts.length}`,
    );
    for (let i = 1; i < getModelStarts.length; i++) {
      const gap = getModelStarts[i] - getModelStarts[i - 1];
      assert.ok(
        gap >= 15,
        `back-to-back /v1/models GETs detected: gap ${gap.toFixed(1)}ms < pollIntervalMs (20ms)`,
      );
    }
    assert.match(notices[1], /Could not confirm readiness/);
  });

  it("keeps cancel and stop working when the host setStatus throws", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const { lifecycle, server, ctx } = await setup(
      async (url, init) => {
        if (init?.method === "POST") {
          signals.push(init?.signal ?? undefined);
          await delay(5000, undefined, { signal: init.signal ?? undefined });
        }
        return String(url).includes("/health") ? healthOk() : models("unloaded");
      },
      { pollIntervalMs: 10 },
    );
    // A broken host status line must never break the job lifecycle.
    ctx.ui.setStatus = () => {
      throw new Error("setStatus is broken");
    };

    // cancel() still drops the job and aborts it.
    const first = lifecycle.load(server, "base", ctx);
    for (let i = 0; i < 100 && signals.length === 0; i++) await delay(5);
    assert.equal(signals.length, 1);
    lifecycle.cancel(server, "base");
    await first;
    assert.equal(lifecycle.isRunning(server, "base"), false);
    assert.ok(signals[0]?.aborted, "cancel still aborts the job");

    // stop() still drops and aborts every remaining job.
    const second = lifecycle.load(server, "base", ctx);
    for (let i = 0; i < 100 && signals.length < 2; i++) await delay(5);
    assert.equal(signals.length, 2);
    lifecycle.stop();
    await second;
    assert.equal(lifecycle.isRunning(server, "base"), false);
    assert.ok(signals[1]?.aborted, "stop still aborts the job");
  });

  it("never lets a settling cancelled job clear a newer job's status", async () => {
    let ready = false;
    const { lifecycle, server, ctx, notices, statusUpdates } = await setup(
      async (url, init) => {
        if (init?.method === "POST") return loadOk();
        if (String(url).includes("/health")) return Response.json({ service: "basalt", status: "loading", percent: 25 }, { status: 503 });
        return models(ready ? "loaded" : "unloaded");
      },
      { pollIntervalMs: 10, withStatus: true },
    );
    // The first job reaches in-place progress while it keeps polling.
    const first = lifecycle.load(server, "base", ctx);
    for (let i = 0; i < 200 && !statusUpdates.some((u) => typeof u.text === "string"); i++) {
      await delay(5);
    }
    assert.ok(
      statusUpdates.some((u) => u.text === 'Loading "local/base"… 25%'),
      "expected in-place progress for the first job",
    );
    lifecycle.cancel(server, "base");
    // A new load starts immediately; only then may the server report ready.
    ready = true;
    const second = lifecycle.load(server, "base", ctx);
    await Promise.all([first, second]);

    assert.equal(lifecycle.isRunning(server, "base"), false);
    // The cancelled job stays silent; the new job loads and reaches Ready.
    assert.equal(notices.length, 3);
    assert.match(notices[0], /Loading/);
    assert.match(notices[1], /Loading/);
    assert.match(notices[2], /Ready in \d+\.\ds/);
    // Status clears break down as: one from cancel() and two from the new
    // job settling (its Ready transition and its final finally block — both
    // legitimately owned by the new job). A settling cancelled job must
    // never add a fourth clear, which would wipe the newer job's status.
    const clears = statusUpdates.filter((u) => u.text === undefined);
    assert.equal(
      clears.length,
      3,
      `unexpected status clears: ${JSON.stringify(statusUpdates)}`,
    );
    assert.equal(statusUpdates[statusUpdates.length - 1]?.text, undefined);
  });

  it("never retries a timed-out or HTTP 502 POST /v1/load and reports outcome unknown", async () => {
    // Case 1: timeout on POST /v1/load
    let timeoutPosts = 0;
    const timeoutRun = await setup(
      async (url, init) => {
        if (init?.method === "POST") {
          timeoutPosts += 1;
          await delay(5000, undefined, { signal: init.signal ?? undefined });
          return loadOk();
        }
        return String(url).includes("/health") ? healthOk() : models("unloaded");
      },
      { server: { timeoutMs: 25, loadTimeoutMs: 2000 } },
    );
    await timeoutRun.lifecycle.load(timeoutRun.server, "base", timeoutRun.ctx);
    assert.equal(timeoutPosts, 1);
    assert.equal(timeoutRun.notices.length, 2);
    assert.match(timeoutRun.notices[1], /outcome unknown/);

    // Case 2: HTTP 502 on POST /v1/load
    let badGatewayPosts = 0;
    const badGatewayRun = await setup(async (url, init) => {
      if (init?.method === "POST") {
        badGatewayPosts += 1;
        return new Response("bad gateway", { status: 502 });
      }
      return String(url).includes("/health") ? healthOk() : models("unloaded");
    });
    await badGatewayRun.lifecycle.load(badGatewayRun.server, "base", badGatewayRun.ctx);
    assert.equal(badGatewayPosts, 1);
    assert.equal(badGatewayRun.notices.length, 2);
    assert.match(badGatewayRun.notices[1], /outcome unknown/);
  });

  it("reports sanitized progress message from /health during POST /v1/load when health.model matches", async () => {
    const { lifecycle, server, ctx, statusUpdates } = await setup(
      async (url, init) => {
        if (init?.method === "POST") {
          // Give the SDK progress observer time to probe /health before POST resolves.
          await delay(40);
          return loadOk();
        }
        if (String(url).includes("/health")) {
          return Response.json({
            service: "basalt",
            status: "loading",
            loading: true,
            model: "base",
            percent: 33,
            message: "loading\nweights\u0007now",
          }, { status: 503 });
        }
        return models("loaded");
      },
      { withStatus: true },
    );
    await lifecycle.load(server, "base", ctx);
    assert.ok(
      statusUpdates.some((u) => u.text === 'Loading "local/base"… 33% — loading weights now'),
      `expected sanitized progress message in ${JSON.stringify(statusUpdates)}`,
    );
  });

  it("falls back from waitForModel to /v1/models list polling when GET /v1/models/:base returns 404", async () => {
    const seenPaths: string[] = [];
    let listPolls = 0;
    const { lifecycle, state, server, ctx, notices } = await setup(async (url, init) => {
      const path = new URL(String(url)).pathname;
      seenPaths.push(`${init?.method ?? "GET"} ${path}`);
      if (init?.method === "POST") return loadOk();
      if (path === "/health") return healthOk();
      if (path === "/v1/models/base") {
        return Response.json({ error: { message: "not found" } }, { status: 404 });
      }
      listPolls += 1;
      // 1st list GET is the initial refresh sync (still unloading);
      // 2nd list GET is the fallback poll (now loaded);
      // 3rd list GET is the completion refresh sync.
      return models(listPolls >= 2 ? "loaded" : "unloaded");
    });
    // Omit pollIntervalMs so lifecycle attempts waitForModel on the parent "base".
    await lifecycle.load(server, "adapter", ctx);
    assert.ok(
      seenPaths.includes("GET /v1/models/base"),
      `expected waitForModel to probe GET /v1/models/base, saw ${JSON.stringify(seenPaths)}`,
    );
    assert.ok(
      listPolls >= 2,
      `expected fallback list polling on /v1/models, got ${listPolls} list polls`,
    );
    assert.equal(state.results.get(server.name)?.models[1].status, "loaded");
    assert.equal(notices.length, 2);
    assert.match(notices[1], /Ready in \d+\.\ds/);
  });
});

it("expires during a slow readiness refresh without registering a late result", async () => {
  const { lifecycle, state, server, ctx, notices } = await setup(
    async (_, init) => {
      if (init?.method === "POST") return loadOk();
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
    fetchImpl: async (url, init) => {
      if (init?.method === "POST") return loadOk();
      if (String(url).includes("/health")) return healthOk();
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
    fetchImpl: async (url) =>
      String(url).includes("/health") ? healthOk() : models("loaded"),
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