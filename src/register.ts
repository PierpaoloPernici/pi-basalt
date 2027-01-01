import { resolveConfigPaths } from "./config.ts";
import { getBasaltArgumentCompletions } from "./completions.ts";
import { createLifecycle } from "./lifecycle.ts";
import type { BasaltRuntimeState, HostKind, PiCommandContext, PiExtensionAPI } from "./types.ts";
import { notify } from "./ui.ts";

export interface BasaltCommandOptions {
  host?: HostKind;
  cwd?: string;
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
  const host = config.host ?? state.host ?? "pi";
  const options: CommandRuntime = {
    ...config,
    host,
    cwd: config.cwd ?? state.cwd,
    lifecycle: config.lifecycle ?? createLifecycle(pi, state, config),
  };
  pi.registerCommand("basalt", {
    description: "Inspect and manage Basalt LLM servers and models",
    getArgumentCompletions: (prefix) => {
      try {
        const paths = resolveConfigPaths({
          host: options.host ?? state.host,
          env: options.env,
          cwd: state.cwd ?? options.cwd,
          globalPath: config.globalPath,
          projectPath: config.projectPath,
        });
        return getBasaltArgumentCompletions(prefix, state, { ...options, ...paths });
      } catch {
        return [];
      }
    },
    handler: async (args: string, ctx: PiCommandContext): Promise<void> => {
      try {
        const cwd = ctx.cwd ?? ctx.sessionManager?.getCwd?.() ?? state.cwd ?? options.cwd;
        state.cwd = cwd;
        const paths = resolveConfigPaths({
          host: options.host ?? state.host,
          env: options.env,
          cwd: state.cwd ?? options.cwd,
          globalPath: config.globalPath,
          projectPath: config.projectPath,
        });
        const runtimeOptions = { ...options, ...paths, cwd };
        const { dispatchBasaltCommand } = await import("./commands.ts");
        await dispatchBasaltCommand(pi, state, runtimeOptions, args, ctx);
      } catch (err) {
        // Config/IO errors must never reject the handler; Task A guarantees
        // that config error messages never contain credential values.
        notify(ctx, `Basalt command failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    },
  });
}
