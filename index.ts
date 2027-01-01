import { readModelCache, removeModelCache, writeModelCache } from "./src/cache.ts";
import { buildProviderConfig, formatProviderId, mapBasaltModels } from "./src/mapper.ts";
import { detectHost, loadConfig, resolveStartupBudgetMs } from "./src/config.ts";
import { formatSyncFailure, notify } from "./src/ui.ts";
import { registerBasaltCommand } from "./src/register.ts";
import { createLifecycle } from "./src/lifecycle.ts";
import { createStatus } from "./src/status.ts";
import { createRuntimeState, syncAllServers } from "./src/sync.ts";
import type { PiExtensionAPI } from "./src/types.ts";

export default async function basaltExtension(
  pi: PiExtensionAPI,
): Promise<void> {
  const host = detectHost(pi);
  const state = createRuntimeState(host, process.cwd());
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
  let config;
  try {
    config = loadConfig({ host, cwd: process.cwd() });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    pi.on("session_start", (_, ctx) => {
      state.cwd = ctx.cwd ?? ctx.sessionManager?.getCwd?.() ?? state.cwd;
      notify(ctx, `Startup sync failed: ${message}. Run /basalt refresh to retry.`, "warning");
    });
    return;
  }

  const budgetMs = resolveStartupBudgetMs(process.env.PI_BASALT_STARTUP_MS, config.startupBudgetMs);
  const pending = new Set<string>();
  for (const server of config.servers) {
    if (server.enabled === false || budgetMs === null) continue;
    pending.add(server.name);
    const rows = readModelCache(server, process.env, host);
    if (!rows?.length) continue;
    // Keep provisional models out of live status and lifecycle decisions.
    const { mapped } = mapBasaltModels(
      rows.map(row => ({
        ...row, status: { value: "cached" },
      })),
      server,
      [],
      host,
    );
    if (!mapped.length) continue;
    for (const model of mapped) {
      // oh-my-pi keeps the model name it registered, so a provisional marker
      // would stay on screen after discovery; Pi refreshes it on re-register.
      if (host === "pi" && server.modelOverrides?.[model.config.id]?.name) {
        model.config.name = `? cached · ${model.config.name}`;
      }
    }
    const id = formatProviderId(server.name);
    try {
      pi.registerProvider(id, buildProviderConfig(server, mapped, host));
      state.registeredProviders.add(id);
      pending.delete(server.name);
    } catch {
      // Retry with fresh metadata during discovery.
    }
  }

  // Give uncached servers the first available discovery slots.
  config.servers.sort((a, b) => Number(pending.has(b.name)) - Number(pending.has(a.name)));
  let ready!: () => void;
  const coldServersDone = new Promise<void>((resolve) => { ready = resolve; });
  const discovery = syncAllServers(pi, state, {
    config,
    host,
    cwd: state.cwd,
    signal: shutdown.signal,
    onSettled(name) {
      if (pending.delete(name) && !pending.size) ready();
    },
  }).catch((err) => {
    startupError = err instanceof Error ? err.message : String(err);
  });

  pi.on("session_start", (_event, ctx) => {
    state.cwd = ctx.cwd ?? ctx.sessionManager?.getCwd?.() ?? state.cwd;
    void discovery.then(() => {
      if (shutdown.signal.aborted) return;
      status.refresh();
      if (startupError) {
        notify(ctx,
          `Startup sync failed: ${startupError}. Run /basalt refresh to retry.`,
          "warning",
        );
        return;
      }

      const failed = Array.from(state.results.values()).filter((r) => !r.ok);
      if (failed.length > 0) {
        notify(ctx, failed.map(formatSyncFailure).join("\n"), "warning");
      }
    });
  });

  if (budgetMs === null) {
    await discovery;
  } else if (pending.size && budgetMs > 0) {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, budgetMs);
    });
    try {
      await Promise.race([discovery, coldServersDone, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
}
