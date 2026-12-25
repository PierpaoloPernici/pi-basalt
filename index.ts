import { formatSyncFailure, notify } from "./src/ui.ts";
import { registerBasaltCommand } from "./src/commands.ts";
import { createLifecycle } from "./src/lifecycle.ts";
import { createStatus } from "./src/status.ts";
import { createRuntimeState, syncAllServers } from "./src/sync.ts";
import type { PiExtensionAPI } from "./src/types.ts";

export default async function basaltExtension(
  pi: PiExtensionAPI,
): Promise<void> {
  const state = createRuntimeState();
  const lifecycle = createLifecycle(pi, state, {
    onProgress: (server, id, phase) => status.progress(server, id, phase),
  });
  const status = createStatus(pi, state, lifecycle);
  status.install();
  registerBasaltCommand(pi, state, { lifecycle, onRefresh: status.refresh });

  let startupError: string | undefined;
  try {
    await syncAllServers(pi, state);
  } catch (err) {
    startupError = err instanceof Error ? err.message : String(err);
  }

  pi.on("session_start", (_event, ctx) => {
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
}
