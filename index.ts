import { registerBasaltCommand } from "./src/commands.ts";
import { createRuntimeState, syncAllServers } from "./src/sync.ts";
import type { PiExtensionAPI } from "./src/types.ts";

export default async function basaltExtension(
  pi: PiExtensionAPI,
): Promise<void> {
  const state = createRuntimeState();
  registerBasaltCommand(pi, state);

  let startupError: string | undefined;
  try {
    await syncAllServers(pi, state);
  } catch (err) {
    startupError = err instanceof Error ? err.message : String(err);
  }

  pi.on("session_start", (_event, ctx) => {
    if (startupError) {
      ctx.ui.notify(
        `Basalt startup sync failed: ${startupError}. Run /basalt refresh to retry.`,
        "warning",
      );
      return;
    }

    const failed = Array.from(state.results.values()).filter((r) => !r.ok);
    if (failed.length > 0) {
      const details = failed
        .map((r) => `${r.server.name}: ${r.error ?? "unknown error"}`)
        .join("; ");
      ctx.ui.notify(
        `Basalt: ${failed.length} server(s) failed to sync (${details}). Run /basalt list or /basalt refresh.`,
        "warning",
      );
    }
  });
}
