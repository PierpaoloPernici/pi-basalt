import { formatSyncFailure, notify } from "./src/ui.ts";
import { registerBasaltCommand } from "./src/register.ts";
import { createLifecycle } from "./src/lifecycle.ts";
import { createStatus } from "./src/status.ts";
import { createRuntimeState, syncAllServers } from "./src/sync.ts";
import type { PiExtensionAPI } from "./src/types.ts";

export default async function basaltExtension(
  pi: PiExtensionAPI,
): Promise<void> {
  const state = createRuntimeState();
  const lifecycle = createLifecycle(pi, state);
  const status = createStatus(pi, state, lifecycle);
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
  const discovery = syncAllServers(pi, state, { signal: shutdown.signal }).catch((err) => {
    startupError = err instanceof Error ? err.message : String(err);
  });

  pi.on("session_start", (_event, ctx) => {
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

  // By default Pi needs all providers before resolving the requested model.
  const budget = process.env.PI_BASALT_STARTUP_MS?.trim();
  if (!budget || !/^\d+$/.test(budget) || Number(budget) > 2_147_483_647) {
    await discovery;
  } else if (Number(budget) > 0) {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Number(budget));
    });
    try {
      await Promise.race([discovery, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
}
