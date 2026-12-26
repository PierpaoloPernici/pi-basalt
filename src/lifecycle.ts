import { notify } from "./ui.ts";
import { setTimeout as delay } from "node:timers/promises";
import { BasaltClientError, fetchModels, loadModel } from "./client.ts";
import { syncServer } from "./sync.ts";
import type {
  BasaltModelRow,
  BasaltRuntimeState,
  BasaltServerConfig,
  PiCommandContext,
  PiExtensionAPI,
} from "./types.ts";

type Phase = "loading" | "ready" | "failed" | "unknown";

interface LifecycleOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  onProgress?: (serverName: string, id: string, phase: Phase) => void;
}

interface Job {
  controller: AbortController;
  explicit: boolean;
  done: Promise<void>;
}

function statusOf(rows: BasaltModelRow[], base: string, id: string): Phase {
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
    const request = {
      signal: requestSignal,
      env: options.env,
      fetchImpl: ((url, init) => (options.fetchImpl ?? fetch)(url, {
        ...init,
        signal: init?.signal ? AbortSignal.any([requestSignal, init.signal]) : requestSignal,
      })) as typeof fetch,
    };

    function report(phase: Phase) {
      options.onProgress?.(name, base, phase);
    }

    async function run() {
      report("loading");
      notify(ctx, `Loading ${target}…`, "info");
      if (explicit) {
        await loadModel({ ...server, timeoutMs }, id, request);
      }

      // Never re-register the provider on every poll. Refresh only at transitions.
      let refresh = explicit;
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
          if (phase === "unknown") break;
          if (phase === "ready" || phase === "failed") {
            report(phase);
            const seconds = (elapsed() / 1000).toFixed(1);
            if (phase === "ready") notify(ctx, `Loaded ${target}. Ready in ${seconds}s.`, "info");
            else notify(ctx, `Failed to load ${target} after ${seconds}s.`, "error");
            return;
          }
        }
        await delay(Math.min(1000, timeoutMs - elapsed()), undefined, { signal: requestSignal, ref: false });
        if (!active() || expired()) break;
        const { models } = await fetchModels(server, request);
        refresh = statusOf(models, base, id) !== "loading";
      }
      if (!active()) return;
      report("unknown");
      notify(ctx, `Could not confirm readiness of ${target}. Run /basalt refresh.`, "warning");
    }

    job.done = run().catch((err) => {
      if (!active()) return;
      const failed = !expired() && explicit && err instanceof BasaltClientError &&
        (err.code === "auth" || err.code === "http");
      report(failed ? "failed" : "unknown");
      const seconds = (elapsed() / 1000).toFixed(1);
      const reason = err instanceof BasaltClientError ? err.code : "request error";
      const message = failed ? "Failed to load" : "Could not confirm readiness of";
      notify(ctx, `${message} ${target} after ${seconds}s (${reason}). Run /basalt refresh.`,
        failed ? "error" : "warning");
    }).finally(() => {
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
