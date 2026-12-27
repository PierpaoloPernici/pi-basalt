import { getBasaltArgumentCompletions } from "./completions.ts";
import { createLifecycle } from "./lifecycle.ts";
import type { BasaltRuntimeState, PiCommandContext, PiExtensionAPI } from "./types.ts";
import { notify } from "./ui.ts";

export interface BasaltCommandOptions {
  globalPath?: string;
  projectPath?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  lifecycle?: ReturnType<typeof createLifecycle>;
  onRefresh?: () => void;
  signal?: AbortSignal;
}

export type CommandRuntime = BasaltCommandOptions & Required<Pick<BasaltCommandOptions, "lifecycle">>;

export function registerBasaltCommand(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  config: BasaltCommandOptions = {},
): void {
  const options: CommandRuntime = {
    ...config,
    lifecycle: config.lifecycle ?? createLifecycle(pi, state, config),
  };
  pi.registerCommand("basalt", {
    description: "Inspect and manage Basalt LLM servers and models",
    getArgumentCompletions: (prefix) =>
      getBasaltArgumentCompletions(prefix, state, options),
    handler: async (args: string, ctx: PiCommandContext): Promise<void> => {
      try {
        const { dispatchBasaltCommand } = await import("./commands.ts");
        await dispatchBasaltCommand(pi, state, options, args, ctx);
      } catch (err) {
        // Config/IO errors must never reject the handler; Task A guarantees
        // that config error messages never contain credential values.
        notify(ctx, `Basalt command failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    },
  });
}
