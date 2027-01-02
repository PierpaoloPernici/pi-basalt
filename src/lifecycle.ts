import { notify } from "./ui.ts";
import { setTimeout as delay } from "node:timers/promises";
import {
  BasaltClientError,
  fetchHealth,
  fetchModels,
  loadModel,
  waitForModel,
} from "./client.ts";
import { sanitizeText } from "./sanitize.ts";
import { syncServer } from "./sync.ts";
import type {
  BasaltHealthResponse,
  BasaltModel,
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
  /**
   * Internal/test tuning only: maximum time in milliseconds a passive watch
   * stays in the idle (unloaded/asleep) state before stopping and warning.
   * Production callers should leave this unset (defaults to 30s).
   */
  passiveIdleTimeoutMs?: number;
  /** Called after a load transition; callback failures are ignored. */
  onStateChange?: () => void;
}

/** Passive watch jobs stop after this long in an idle (unloaded/asleep) state. */
const DEFAULT_PASSIVE_IDLE_TIMEOUT_MS = 30_000;

/** Readiness poll backoff cap: 500ms -> 1s -> 2s, never beyond this. */
const MAX_POLL_INTERVAL_MS = 2000;

interface Job {
  controller: AbortController;
  explicit: boolean;
  /** Server name, so jobs can be cancelled when that server goes away. */
  serverName: string;
  done: Promise<void>;
  /** Context the job reports progress through (used to clear its status). */
  ctx: PiCommandContext;
  /** Stable key of the job's in-progress status indicator. */
  statusKey: string;
}

/** Maximum length of a server-supplied reason echoed into a notification. */
const MAX_CAUSE_LENGTH = 200;

/** Maximum length of the /health loading message shown in the progress line. */
const MAX_PROGRESS_MESSAGE_LENGTH = 80;

/**
 * Extracts a percentage from a /health payload. Older and single-port
 * Basalt servers report `percent` (0-100), while `--health-loading 503`
 * payloads also include `progress` as a 0-1 fraction; percent wins when
 * both are present.
 */
function healthProgressPercent(health: BasaltHealthResponse): number | null {
  if (typeof health.percent === "number" && Number.isFinite(health.percent)) {
    return health.percent;
  }
  if (typeof health.progress === "number" && Number.isFinite(health.progress)) {
    return health.progress * 100;
  }
  return null;
}

type LoadPhase = "idle" | "loading" | "ready" | "failed" | "unknown";

/**
 * Sanitizes a server-supplied reason so it can never fake extra lines or
 * flood a notification: control characters collapse, the result is trimmed
 * and capped surrogate-safely (see sanitizeText). Empty results become
 * undefined so callers can omit the reason entirely.
 */
function sanitizeCause(text: unknown): string | undefined {
  const sanitized = sanitizeText(text, MAX_CAUSE_LENGTH);
  return sanitized.length > 0 ? sanitized : undefined;
}

/**
 * Clears a job's in-progress status line. A throwing host setStatus must
 * never prevent aborting or deleting a load job.
 */
function clearStatus(ctx: PiCommandContext, key: string): void {
  try {
    ctx.ui.setStatus?.(key, undefined);
  } catch {
    // A throwing status update cannot break the job lifecycle.
  }
}

function statusOf(
  rows: BasaltModel[],
  base: string,
  id: string,
): { phase: LoadPhase; error?: string } {
  const row = rows.find((m) => m.id === base) ?? rows.find((m) => m.id === id);
  if (!row) return { phase: "unknown" };
  const state = row.state === "unknown" ? (row.stateRaw ?? "loaded") : row.state;
  if (state === "failed") return { phase: "failed", error: row.stateError ?? undefined };
  if (row.asleep !== true && state === "loaded") return { phase: "ready" };
  if (state === "loading" || state === "starting") {
    return { phase: "loading" };
  }
  return { phase: "idle" };
}

export function createLifecycle(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  options: LifecycleOptions = {},
) {
  const jobs = new Map<string, Job>();

  function stateChanged() {
    try {
      options.onStateChange?.();
    } catch {
      // Host callbacks must not strand a job or reject its completion promise.
    }
  }

  /** Resolves the base model id a job key is built from (adapter -> parent). */
  function resolveBase(server: BasaltServerConfig, id: string): string {
    const initial = state.results.get(server.name);
    return initial?.models.find((m) => m.config.id === id)?.parent ?? id;
  }

  function start(server: BasaltServerConfig, id: string, ctx: PiCommandContext, explicit: boolean) {
    const { name } = server;
    const initial = state.results.get(name);
    const base = initial?.models.find((m) => m.config.id === id)?.parent ?? id;
    const key = JSON.stringify([name, server.baseUrl, base]);
    // The status key carries the same JSON tuple identity as the job key
    // (name, server URL, base model): if the server URL changes mid-load,
    // the stale job owns a distinct indicator and can never clear the new
    // job's status, even with crafted names/URLs containing separators.
    const statusKey = `basalt:load:${key}`;
    const current = jobs.get(key);
    if (current && (current.explicit || !explicit)) {
      return current.done;
    }

    // An explicit load supersedes passive observation, which never sends a
    // POST: abort it and clean up its progress status.
    if (current) {
      clearStatus(current.ctx, current.statusKey);
      current.controller.abort();
    }
    const job: Job = {
      controller: new AbortController(),
      explicit,
      serverName: name,
      done: Promise.resolve(),
      ctx,
      statusKey,
    };
    jobs.set(key, job);
    stateChanged();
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
      // Clear the in-progress status only while this job still owns the key,
      // so a settling cancelled job cannot wipe a newer load's status.
      if (jobs.get(key) === job) {
        clearStatus(ctx, statusKey);
      }
    }
    function reportProgress(percent: number | null | undefined, message?: unknown) {
      if (settled || !active()) return;
      if (typeof percent !== "number" || !Number.isFinite(percent)) return;
      // Servers may report out-of-range values: clamp to [0, 100] and never
      // announce 0%, which carries no useful progress information.
      const rounded = Math.min(100, Math.max(0, Math.round(percent)));
      if (rounded === 0) return;
      // Unchanged or decreasing percentages are never worth announcing.
      if (lastProgressPercent !== null && rounded <= lastProgressPercent) return;
      // Server-supplied loading message (e.g. "loading the model's weights"):
      // sanitized and capped so it can never fake extra lines or flood the UI.
      const reason = sanitizeText(message, MAX_PROGRESS_MESSAGE_LENGTH);
      const suffix = reason.length > 0 ? ` — ${reason}` : "";
      if (typeof ctx.ui.setStatus === "function") {
        // In-place status line: update the stable key directly instead of
        // emitting percentage notification lines. A throwing host setStatus
        // must never fail the load itself.
        lastProgressPercent = rounded;
        try {
          ctx.ui.setStatus(statusKey, `Loading ${target}… ${rounded}%${suffix}`);
        } catch {
          // Ignore: progress is best-effort and never load-critical.
        }
        return;
      }
      // Fallback for callers without setStatus: throttled notifications.
      const now = elapsed();
      if (now - lastProgressAt < progressThrottleMs) return;
      lastProgressPercent = rounded;
      lastProgressAt = now;
      notify(ctx, `Loading ${target}… ${rounded}%${suffix}`, "info");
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
        // bounds the request through requestSignal instead. Opt into
        // sanitized progress messages so /health updates appear in place.
        await loadModel(server, id, {
          ...request,
          includeProgressMessage: true,
          onProgress: (event) => reportProgress(event.percent, event.message),
        });
      }

      // Never re-register the provider on every poll. Refresh only at transitions.
      let refresh = explicit;
      // Adaptive readiness polling: start short, back off toward the 2s cap,
      // always clamped to the remaining loadTimeoutMs budget.
      let pollDelay = options.pollIntervalMs ?? 500;
      const passiveIdleTimeoutMs = options.passiveIdleTimeoutMs ?? DEFAULT_PASSIVE_IDLE_TIMEOUT_MS;
      let idleSince: number | null = explicit ? null : started;
      while (active() && !expired()) {
        if (refresh) {
          const latest = state.results.get(name)?.server ?? server;
          const result = await syncServer(pi, latest, state, { ...request, deferFailure: true });
          if (!active()) return;
          // A newer sync (refresh, add/edit or another load) took over the
          // server state: stay quiet instead of warning about readiness.
          if (result.superseded) return;
          if (expired() || !result.ok) break;
          const { phase, error: rowError } = statusOf(
            [...result.models.map((m) => m.raw), ...result.skippedFailed], base, id);
          if (phase === "unknown") {
            stopProgress();
            break;
          }
          if (phase === "ready" || phase === "failed") {
            // Stop any in-flight progress probe before announcing the final
            // state so a queued probe result can never notify after it.
            stopProgress();
            const seconds = (elapsed() / 1000).toFixed(1);
            if (phase === "ready") {
              notify(ctx, `Loaded ${target}. Ready in ${seconds}s.`, "info");
            } else {
              const cause = sanitizeCause(rowError);
              notify(ctx,
                `Failed to load ${target} after ${seconds}s${cause ? `: ${cause}` : ""}.`,
                "error");
            }
            return;
          }
          // Still loading: for explicit loads without a test pollIntervalMs
          // override, try SDK waitForModel first (single-model GET with backoff
          // and progress events), falling back to /v1/models list polling if
          // the target is unavailable as a direct resource (e.g. adapter alias).
          if (explicit && options.pollIntervalMs === undefined) {
            const remaining = Math.max(1, Math.floor(timeoutMs - elapsed()));
            try {
              await waitForModel(server, base, {
                ...request,
                timeoutMs: remaining,
                missingAsleep: "acceptLoaded",
                includeProgressMessage: true,
                onProgress: (event) => reportProgress(event.percent, event.message),
              });
              refresh = true;
              continue;
            } catch (err) {
              if (!active() || expired()) break;
              if (err instanceof BasaltClientError && err.sdkKind === "modelFailed") {
                refresh = true;
                continue;
              }
              if (!(err instanceof BasaltClientError && (
                err.sdkKind === "modelMissing" || err.sdkKind === "notFound"
              ))) {
                throw err;
              }
              // Direct model lookup not available: fall back to list polling.
            }
          }
          // Continue immediately so one iteration never issues both the
          // refresh GET and a poll GET back-to-back.
          refresh = false;
          continue;
        }
        const waitRemaining = timeoutMs - elapsed();
        let waitMs = Math.min(pollDelay, waitRemaining);
        let finalIdlePoll = false;
        if (!explicit && idleSince !== null) {
          const idleRemaining = passiveIdleTimeoutMs - (performance.now() - idleSince);
          if (idleRemaining <= 0) break;
          if (idleRemaining <= pollDelay) {
            waitMs = Math.min(waitMs, idleRemaining);
            finalIdlePoll = true;
          }
        }
        // Keep the readiness wait referenced: an awaited load must not let a
        // headless process exit while its poll timer is still pending.
        await delay(Math.max(0, waitMs), undefined, { signal: requestSignal });
        if (!active() || expired()) break;
        const { models } = await fetchModels(server, request);
        const phase = statusOf(models, base, id).phase;
        if (phase === "ready" || phase === "failed" || phase === "unknown") {
          // Transition seen: refresh the server state on the next pass.
          idleSince = null;
          refresh = true;
        } else if (!explicit) {
          if (phase === "loading") {
            // The server reports active loading or starting: keep passive
            // observation alive without probing /health until ready, failed,
            // or loadTimeoutMs expires.
            idleSince = null;
          } else {
            // Passive observation must not burn the whole readiness deadline on
            // a model that never wakes up: stop after the idle grace period and
            // warn once below. Explicit loads keep polling until ready, failed
            // or the deadline.
            idleSince ??= performance.now();
            if (finalIdlePoll || performance.now() - idleSince >= passiveIdleTimeoutMs) break;
          }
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
              if (probeController === controller) {
                reportProgress(healthProgressPercent(health), health.message);
              }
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
      const isUnknownOutcome = err instanceof BasaltClientError && err.outcome === "unknown";
      const failed = !expired() && explicit && !isUnknownOutcome &&
        err instanceof BasaltClientError &&
        (err.code === "auth" || err.code === "http");
      const seconds = (elapsed() / 1000).toFixed(1);
      const reason = err instanceof BasaltClientError ? err.code : "request error";
      // A structured JSON failure may carry a sanitized server reason; keep
      // the plain `(code)` shape whenever nothing safe is available.
      const detail = (failed || isUnknownOutcome) && err instanceof BasaltClientError
        ? sanitizeCause(err.detail)
        : undefined;
      const outcomeNote = isUnknownOutcome
        ? "; outcome unknown — the server may have applied the request"
        : "";
      const message = failed ? "Failed to load" : "Could not confirm readiness of";
      notify(ctx,
        `${message} ${target} after ${seconds}s (${detail ? `${reason}: ${detail}` : reason}${outcomeNote}). Run /basalt refresh.`,
        failed ? "error" : "warning");
    }).finally(() => {
      stopProgress();
      if (jobs.get(key) === job) jobs.delete(key);
      stateChanged();
    });
    return job.done;
  }

  /** Aborts and clears every job whose server name matches the predicate. */
  function cancelWhere(predicate: (serverName: string) => boolean): void {
    for (const [key, job] of Array.from(jobs)) {
      if (!predicate(job.serverName)) continue;
      jobs.delete(key);
      clearStatus(job.ctx, job.statusKey);
      job.controller.abort();
    }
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
    cancel(server: BasaltServerConfig, id: string): void {
      const base = resolveBase(server, id);
      const key = JSON.stringify([server.name, server.baseUrl, base]);
      const job = jobs.get(key);
      if (!job) return;
      // Drop the job immediately so a new load can start while the aborted
      // run settles quietly in the background; its notifications stay silent.
      jobs.delete(key);
      clearStatus(job.ctx, job.statusKey);
      job.controller.abort();
    },
    cancelServer(name: string): void {
      cancelWhere((jobName) => jobName === name);
    },
    cancelServersExcept(activeNames: ReadonlySet<string>): void {
      cancelWhere((jobName) => !activeNames.has(jobName));
    },
    stop() {
      for (const job of jobs.values()) {
        clearStatus(job.ctx, job.statusKey);
        job.controller.abort();
      }
      jobs.clear();
    },
  };
}
