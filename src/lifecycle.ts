import { notify } from "./ui.ts";
import { setTimeout as delay } from "node:timers/promises";
import { BasaltClientError, fetchHealth, fetchModels, loadModel } from "./client.ts";
import { syncServer } from "./sync.ts";
import type {
  BasaltModelRow,
  BasaltRuntimeState,
  BasaltServerConfig,
  PiCommandContext,
  PiExtensionAPI,
} from "./types.ts";

interface LifecycleOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /**
   * Internal/test tuning only: initial readiness poll delay in milliseconds.
   * Production callers should leave this unset; readiness polling backs off
   * adaptively from 500ms toward a 2s cap on its own.
   */
  pollIntervalMs?: number;
  /**
   * Internal/test tuning only: minimum elapsed time between two progress
   * notifications in milliseconds. Production callers should leave this
   * unset; progress is throttled to at most one notification every 5s.
   */
  progressThrottleMs?: number;
}

/** Passive watch jobs stop after this many consecutive idle polls. */
const MAX_IDLE_POLLS = 5;

/** Readiness poll backoff cap: 500ms -> 1s -> 2s, never beyond this. */
const MAX_POLL_INTERVAL_MS = 2000;

interface Job {
  controller: AbortController;
  explicit: boolean;
  done: Promise<void>;
}

function statusOf(rows: BasaltModelRow[], base: string, id: string): "loading" | "ready" | "failed" | "unknown" {
  const row = rows.find((m) => m.id === base) ?? rows.find((m) => m.id === id);
  if (!row) return "unknown";
  if (row.status?.value === "failed") return "failed";
  if (!row.asleep && (row.status?.value ?? "loaded") === "loaded") return "ready";
  return "loading";
}

export function createLifecycle(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  options: LifecycleOptions = {},
) {
  const jobs = new Map<string, Job>();

  function start(server: BasaltServerConfig, id: string, ctx: PiCommandContext, explicit: boolean) {
    const { name } = server;
    const initial = state.results.get(name);
    const base = initial?.models.find((m) => m.config.id === id)?.parent ?? id;
    const key = JSON.stringify([name, server.baseUrl, base]);
    const current = jobs.get(key);
    if (current && (current.explicit || !explicit)) {
      return current.done;
    }

    // An explicit load supersedes passive observation, which never sends a POST.
    current?.controller.abort();
    const job: Job = {
      controller: new AbortController(),
      explicit,
      done: Promise.resolve(),
    };
    jobs.set(key, job);
    const { signal } = job.controller;
    const timeoutMs = server.loadTimeoutMs ?? 300_000;
    const started = performance.now();
    const elapsed = () => performance.now() - started;
    const target = `"${name}/${id}"`;
    const active = () => !signal.aborted &&
      (!initial || state.results.get(name)?.server.baseUrl === server.baseUrl);
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = AbortSignal.any([signal, deadline]);
    const expired = () => deadline.aborted || elapsed() >= timeoutMs;
    // Progress announcements for explicit loads: only strictly increasing
    // percentages, at most one per throttle window since the last one.
    const progressThrottleMs = options.progressThrottleMs ?? 5000;
    let lastProgressPercent: number | null = null;
    let lastProgressAt = -Infinity;
    // Aborted when the job settles so a slow progress probe never outlives it.
    let probeController: AbortController | null = null;
    let settled = false;
    function stopProgress() {
      settled = true;
      if (probeController !== null) {
        probeController.abort();
        probeController = null;
      }
    }
    function reportProgress(percent: number | null | undefined) {
      if (settled || !active()) return;
      if (typeof percent !== "number" || !Number.isFinite(percent)) return;
      // Servers may report out-of-range values: clamp to [0, 100] and never
      // announce 0%, which carries no useful progress information.
      const rounded = Math.min(100, Math.max(0, Math.round(percent)));
      if (rounded === 0) return;
      // Unchanged or decreasing percentages are never worth announcing.
      if (lastProgressPercent !== null && rounded <= lastProgressPercent) return;
      const now = elapsed();
      if (now - lastProgressAt < progressThrottleMs) return;
      lastProgressPercent = rounded;
      lastProgressAt = now;
      notify(ctx, `Loading ${target}… ${rounded}%`, "info");
    }
    const request = {
      signal: requestSignal,
      env: options.env,
      fetchImpl: ((url, init) => (options.fetchImpl ?? fetch)(url, {
        ...init,
        signal: init?.signal ? AbortSignal.any([requestSignal, init.signal]) : requestSignal,
      })) as typeof fetch,
    };

    async function run() {
      notify(ctx, `Loading ${target}…`, "info");
      if (explicit) {
        // The POST uses the client's normal request timeout (server.timeoutMs
        // ?? 30s); loadTimeoutMs remains the overall readiness deadline and
        // bounds the request through requestSignal instead.
        await loadModel(server, id, request);
      }

      // Never re-register the provider on every poll. Refresh only at transitions.
      let refresh = explicit;
      // Adaptive readiness polling: start short, back off toward the 2s cap,
      // always clamped to the remaining loadTimeoutMs budget.
      let pollDelay = options.pollIntervalMs ?? 500;
      let idlePolls = 0;
      while (active() && !expired()) {
        if (refresh) {
          const latest = state.results.get(name)?.server ?? server;
          const result = await syncServer(pi, latest, state, { ...request, deferFailure: true });
          if (!active()) return;
          // A newer sync (refresh, add/edit or another load) took over the
          // server state: stay quiet instead of warning about readiness.
          if (result.superseded) return;
          if (expired() || !result.ok) break;
          const phase = statusOf([...result.models.map((m) => m.raw), ...result.skippedFailed], base, id);
          if (phase === "unknown") {
            stopProgress();
            break;
          }
          if (phase === "ready" || phase === "failed") {
            // Stop any in-flight progress probe before announcing the final
            // state so a queued probe result can never notify after it.
            stopProgress();
            const seconds = (elapsed() / 1000).toFixed(1);
            if (phase === "ready") notify(ctx, `Loaded ${target}. Ready in ${seconds}s.`, "info");
            else notify(ctx, `Failed to load ${target} after ${seconds}s.`, "error");
            return;
          }
        }
        // Keep the readiness wait referenced: an awaited load must not let a
        // headless process exit while its poll timer is still pending.
        await delay(Math.min(pollDelay, timeoutMs - elapsed()), undefined, { signal: requestSignal });
        if (!active() || expired()) break;
        const { models } = await fetchModels(server, request);
        const phase = statusOf(models, base, id);
        if (phase !== "loading") {
          // Transition seen: refresh the server state on the next pass.
          idlePolls = 0;
          refresh = true;
        } else if (!explicit) {
          // Passive observation must not burn the whole readiness deadline on
          // a model that never wakes up: stop after a bounded run of idle
          // polls and warn once below. Explicit loads keep polling until
          // ready, failed or the deadline.
          idlePolls += 1;
          if (idlePolls >= MAX_IDLE_POLLS) break;
        } else {
          // Explicit loads report weight-loading progress from /health while
          // the model is still loading. The probe is fire-and-forget: readiness
          // comes only from /v1/models and must never wait on /health, so a
          // slow or hanging probe can neither delay confirmation nor keep the
          // job alive. Only one probe runs at a time, only while a healthy
          // slice of the load budget remains, and a failing probe is ignored.
          const remaining = timeoutMs - elapsed();
          if (probeController === null && remaining > 750) {
            // AbortSignal.timeout requires an integer, hence the floor.
            const probeTimeoutMs = Math.max(1,
              Math.floor(Math.min(server.timeoutMs ?? 5000, 2000, remaining - 500)));
            const controller = new AbortController();
            probeController = controller;
            const probeSignal = AbortSignal.any([requestSignal, controller.signal]);
            void fetchHealth(server.baseUrl, {
              timeoutMs: probeTimeoutMs,
              fetchImpl: options.fetchImpl,
              signal: probeSignal,
            }).then((health) => {
              if (probeController === controller) reportProgress(health.percent);
            }).catch(() => {
              // A failing progress probe must never abort or fail the load.
            }).finally(() => {
              if (probeController === controller) probeController = null;
            });
          }
        }
        pollDelay = Math.min(pollDelay * 2, MAX_POLL_INTERVAL_MS);
      }
      if (!active()) return;
      stopProgress();
      notify(ctx, `Could not confirm readiness of ${target}. Run /basalt refresh.`, "warning");
    }

    job.done = run().catch((err) => {
      if (!active()) return;
      stopProgress();
      const failed = !expired() && explicit && err instanceof BasaltClientError &&
        (err.code === "auth" || err.code === "http");
      const seconds = (elapsed() / 1000).toFixed(1);
      const reason = err instanceof BasaltClientError ? err.code : "request error";
      const message = failed ? "Failed to load" : "Could not confirm readiness of";
      notify(ctx, `${message} ${target} after ${seconds}s (${reason}). Run /basalt refresh.`,
        failed ? "error" : "warning");
    }).finally(() => {
      stopProgress();
      if (jobs.get(key) === job) jobs.delete(key);
    });
    return job.done;
  }

  return {
    isRunning(server: BasaltServerConfig, base: string) {
      return jobs.has(JSON.stringify([server.name, server.baseUrl, base]));
    },
    load(server: BasaltServerConfig, id: string, ctx: PiCommandContext) {
      return start(server, id, ctx, true);
    },
    watch(server: BasaltServerConfig, id: string, ctx: PiCommandContext) {
      void start(server, id, ctx, false);
    },
    stop() {
      for (const job of jobs.values()) job.controller.abort();
      jobs.clear();
    },
  };
}
