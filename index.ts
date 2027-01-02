import { readModelCache, removeModelCache, writeModelCache } from "./src/cache.ts";
import { buildProviderConfig, formatProviderId, mapBasaltModels } from "./src/mapper.ts";
import { detectHost, loadConfig, resolveStartupBudgetMs } from "./src/config.ts";
import { formatSyncFailure, notify } from "./src/ui.ts";
import { registerBasaltCommand } from "./src/register.ts";
import { createLifecycle } from "./src/lifecycle.ts";
import { createStatus } from "./src/status.ts";
import { clearRuntimeState, createRuntimeState, syncAllServers } from "./src/sync.ts";
import type { BasaltConfigFile, PiCommandContext, PiExtensionAPI } from "./src/types.ts";

export default async function basaltExtension(
  pi: PiExtensionAPI,
): Promise<void> {
  const host = detectHost(pi);
  const startupCwd = process.cwd();
  const state = createRuntimeState(host, startupCwd);
  // The status monitor is created after the lifecycle it reports into; the
  // transition hook reaches it through a late-bound reference. Refresh only
  // the OMP name here so completion cannot start another watch job.
  let monitor: ReturnType<typeof createStatus> | undefined;
  const lifecycle = createLifecycle(pi, state, {
    onStateChange: () => monitor?.refreshModelName(),
  });
  const status = createStatus(pi, state, lifecycle);
  monitor = status;
  // Shutdown controller: aborting it cancels any in-flight discovery so a
  // session teardown never leaves stale sync requests racing shutdown.
  const shutdown = new AbortController();
  let discoveryController = new AbortController();
  const discoverySignal = () => AbortSignal.any([
    discoveryController.signal,
    shutdown.signal,
  ]);
  status.install();
  registerBasaltCommand(pi, state, {
    lifecycle,
    onRefresh: status.refresh,
    signal: shutdown.signal,
  });
  pi.on("session_shutdown", () => {
    shutdown.abort();
  });

  let startupError: string | undefined;
  state.saveModels = writeModelCache;
  state.removeModels = removeModelCache;

  // `configCwd` belongs to the config/discovery snapshot, unlike `state.cwd`
  // which the host status handlers update on every session event.
  let configCwd = startupCwd;
  let configGeneration = 0;
  let currentDiscovery: Promise<unknown> | undefined;
  let initialConfig: BasaltConfigFile | undefined;
  try {
    initialConfig = loadConfig({ host, cwd: startupCwd });
  } catch (err) {
    startupError = err instanceof Error ? err.message : String(err);
  }

  const registerCachedProviders = (
    config: BasaltConfigFile,
    generation: number,
    pending?: Set<string>,
    onCacheReady?: (name: string) => void,
    skipCached = false,
  ): Promise<void>[] => {
    const reads: Promise<void>[] = [];
    for (const server of config.servers) {
      if (server.enabled === false || skipCached) continue;
      pending?.add(server.name);
      const read = readModelCache(server, process.env, host)
        .then((snapshot) => {
          // Never overwrite live discovery results or a newer config generation.
          if (shutdown.signal.aborted || configGeneration !== generation) return;
          if (state.results.has(server.name)) return;
          const id = formatProviderId(server.name);
          if (state.registeredProviders.has(id)) return;
          if (!snapshot?.models.length) return;
          // Keep provisional models out of live status and lifecycle decisions.
          const { mapped } = mapBasaltModels(
            snapshot.models,
            server,
            [],
            host,
            { cached: true },
          );
          if (!mapped.length) return;
          for (const model of mapped) {
            // oh-my-pi keeps the model name it registered, so a provisional marker
            // would stay on screen after discovery; Pi refreshes it on re-register.
            if (host === "pi" && server.modelOverrides?.[model.config.id]?.name) {
              model.config.name = `? cached · ${model.config.name}`;
            }
          }
          // Re-check guards right before registering in case live sync settled synchronously.
          if (
            shutdown.signal.aborted ||
            configGeneration !== generation ||
            state.results.has(server.name) ||
            state.registeredProviders.has(id)
          ) {
            return;
          }
          try {
            pi.registerProvider(id, buildProviderConfig(server, mapped, host));
            state.registeredProviders.add(id);
            onCacheReady?.(server.name);
          } catch {
            // Retry with fresh metadata during discovery.
          }
        })
        .catch(() => {
          // Cache errors are always non-fatal; live discovery owns registration.
        });
      reads.push(read);
    }
    return reads;
  };

  const pending = new Set<string>();
  const startupStartedAt = Date.now();
  let budgetMs: number | null | undefined;
  let startupReady: Promise<void> | undefined;
  let initialDiscovery: Promise<unknown> = Promise.resolve();
  if (initialConfig) {
    budgetMs = resolveStartupBudgetMs(process.env.PI_BASALT_STARTUP_MS, initialConfig.startupBudgetMs);
    let ready!: () => void;
    startupReady = new Promise<void>((resolve) => { ready = resolve; });
    const generation = configGeneration;
    const markSettled = (name: string) => {
      if (configGeneration === generation && pending.delete(name) && !pending.size) ready();
    };
    const cacheReads = registerCachedProviders(
      initialConfig,
      generation,
      pending,
      markSettled,
      budgetMs === null,
    );
    if (
      budgetMs !== null &&
      typeof budgetMs === "number" &&
      budgetMs > 0 &&
      cacheReads.length > 0
    ) {
      // Give fast async cache reads a short bounded head-start so warm servers
      // leave `pending` before sorting; uncached servers then claim the first
      // discovery concurrency slots.
      const cacheSortWindowMs = Math.min(25, Math.max(1, Math.floor(budgetMs / 4)));
      let sortTimer: NodeJS.Timeout | undefined;
      const sortDeadline = new Promise<void>((resolve) => {
        sortTimer = setTimeout(resolve, cacheSortWindowMs);
      });
      try {
        await Promise.race([Promise.allSettled(cacheReads), sortDeadline]);
      } finally {
        clearTimeout(sortTimer);
      }
      if (configGeneration === generation && !shutdown.signal.aborted) {
        initialConfig.servers.sort(
          (a, b) => Number(pending.has(b.name)) - Number(pending.has(a.name)),
        );
      }
    }
    if (!pending.size) ready();

    if (!shutdown.signal.aborted && configGeneration === generation) {
      initialDiscovery = syncAllServers(pi, state, {
        config: initialConfig,
        host,
        cwd: startupCwd,
        signal: discoverySignal(),
        onSettled: markSettled,
      }).catch((err) => {
        if (configGeneration === generation && !shutdown.signal.aborted) {
          startupError = err instanceof Error ? err.message : String(err);
        }
      });
      currentDiscovery = initialDiscovery;
    }
  }

  const reportConfigError = (ctx: PiCommandContext, generation: number) => {
    if (shutdown.signal.aborted || generation !== configGeneration || !startupError) return;
    notify(ctx, `Startup sync failed: ${startupError}. Run /basalt refresh to retry.`, "warning");
  };

  const reportStartup = (ctx: PiCommandContext, generation: number) => {
    if (shutdown.signal.aborted || generation !== configGeneration) return;
    status.refresh();
    if (startupError) {
      reportConfigError(ctx, generation);
      return;
    }

    const failed = Array.from(state.results.values()).filter((r) => !r.ok);
    if (failed.length > 0) {
      notify(ctx, failed.map(formatSyncFailure).join("\n"), "warning");
    }
  };

  pi.on("session_start", (_event, ctx) => {
    const cwd = ctx.cwd ?? ctx.sessionManager?.getCwd?.() ?? state.cwd ?? configCwd;
    state.cwd = cwd;
    if (shutdown.signal.aborted) return;
    if (cwd === configCwd) {
      const generation = configGeneration;
      if (!currentDiscovery) {
        // Config-load failures are reported synchronously, as during the
        // original invalid-startup path.
        reportConfigError(ctx, generation);
        return;
      }
      void currentDiscovery.then(() => reportStartup(ctx, generation));
      return;
    }

    // A new session project gets a fresh config and discovery snapshot. Abort
    // the previous generation before loading the new config, and cancel its
    // lifecycle jobs as well. The shared shutdown signal remains an independent
    // abort source through discoverySignal().
    discoveryController.abort();
    discoveryController = new AbortController();
    lifecycle.stop();
    currentDiscovery = undefined;
    configCwd = cwd;
    const generation = ++configGeneration;
    startupError = undefined;
    let nextConfig: BasaltConfigFile;
    try {
      nextConfig = loadConfig({ host, cwd });
    } catch (err) {
      startupError = err instanceof Error ? err.message : String(err);
      // No config from the new project can own the old providers or records.
      // Clean all of them, including cached-only registrations, before warning.
      clearRuntimeState(pi, state);
      reportConfigError(ctx, generation);
      return;
    }

    // Restore only providers that are not already registered; the fresh sync
    // below remains responsible for replacing stale metadata.
    registerCachedProviders(nextConfig, generation);
    const nextDiscovery = syncAllServers(pi, state, {
      config: nextConfig,
      host,
      cwd,
      signal: discoverySignal(),
    }).catch((err) => {
      if (configGeneration === generation && !shutdown.signal.aborted) {
        startupError = err instanceof Error ? err.message : String(err);
      }
    });
    currentDiscovery = nextDiscovery;
    // Cwd changes deliberately run in the background; only the initial
    // discovery participates in the startup budget wait below.
    void nextDiscovery.then(() => reportStartup(ctx, generation));
  });

  if (budgetMs === null) {
    await initialDiscovery;
  } else if (
    initialConfig && pending.size && typeof budgetMs === "number" && budgetMs > 0 && startupReady
  ) {
    const remainingBudgetMs = Math.max(0, budgetMs - (Date.now() - startupStartedAt));
    if (remainingBudgetMs > 0) {
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remainingBudgetMs);
      });
      try {
        await Promise.race([initialDiscovery, startupReady, deadline]);
      } finally {
        clearTimeout(timer);
      }
    }
  }
}
