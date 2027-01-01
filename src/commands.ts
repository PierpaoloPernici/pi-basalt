import {
  handleDoctor,
  handleInfo,
  handlePing,
  handleRefresh,
  handleStatus,
} from "./commands/diagnostics.ts";
import {
  handleAnswerNow,
  handleBrowse,
  handleModelLifecycle,
  handleUse,
} from "./commands/models.ts";
import {
  handleAdd,
  handleEdit,
  handleRemove,
  handleToggleEnabled,
} from "./commands/servers.ts";
import type { CommandRuntime } from "./register.ts";
import type {
  BasaltRuntimeState,
  PiCommandContext,
  PiExtensionAPI,
} from "./types.ts";
import {
  formatColorsEnabled,
  formatModelCatalog,
  isTui,
  menuTitle,
  notify,
  terminalColumns,
} from "./ui.ts";

export { formatServerList } from "./ui.ts";
export { registerBasaltCommand } from "./register.ts";
export type { BasaltCommandOptions } from "./register.ts";

const MENU_ACTIONS = new Map([
  // Models first, then monitoring, configuration and diagnostics last.
  ["Browse models", "browse"],
  ["Load model", "load"],
  ["Unload model", "unload"],
  ["Refresh models", "refresh"],
  ["Server status", "status"],
  ["Ping servers", "ping"],
  ["Manage servers", "manage"],
  ["Run doctor", "doctor"],
]);

const SERVER_ACTIONS = new Map([
  ["Add server", "add"],
  ["Edit server", "edit"],
  ["Enable/Disable server", "toggle"],
  ["Remove server", "remove"],
]);

async function selectAction(ctx: PiCommandContext, state: BasaltRuntimeState) {
  while (true) {
    const hasModels = [...state.results.values()].some(
      (result) => result.models.length > 0,
    );
    const labels = [...MENU_ACTIONS]
      .filter(([, action]) =>
        hasModels || !["browse", "load", "unload"].includes(action)
      )
      .map(([label]) => label);
    const choice = await ctx.ui.select(menuTitle(ctx, state), labels);
    if (!choice) return;
    const action = MENU_ACTIONS.get(choice);
    if (action !== "manage") return action;
    const serverChoice = await ctx.ui.select("Manage servers", [
      ...SERVER_ACTIONS.keys(),
      "Back",
    ]);
    if (serverChoice && serverChoice !== "Back") {
      return SERVER_ACTIONS.get(serverChoice);
    }
  }
}

const USAGE_TEXT = [
  "Usage: /basalt [subcommand]",
  "  list                 Show configured servers and discovered models (fast)",
  "  status [server]      Show servers, models and GPU metrics",
  "  ping                 Probe server health and latency",
  "  doctor               Run read-only configuration diagnostics",
  "  use [server/model]   Switch the active session model",
  "  info <model>         Show full details of a model",
  "  refresh [server]     Re-sync servers and update Pi providers",
  "  add                  Interactive wizard to add a Basalt server",
  "  edit [name]          Edit an existing Basalt server",
  "  remove [name]        Remove a server and unregister its provider",
  "  load [server/model]  Load a model on a Basalt server",
  "  unload [server/model] Unload a model from a Basalt server",
  "  sleep [server/model] Put a model to sleep (free VRAM, keep RAM)",
  "  wake [server/model]  Wake a sleeping model",
  "  answer-now           End the active reply's thinking and answer now",
].join("\n");

export async function dispatchBasaltCommand(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  options: CommandRuntime,
  args: string,
  ctx: PiCommandContext,
): Promise<void> {
  const trimmed = args.trim();
  const firstSpace = trimmed.search(/\s/);
  let subcommand = (
    firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)
  ).toLowerCase();
  const rest = firstSpace === -1 ? "" : trimmed.slice(firstSpace + 1).trim();

  if (!subcommand && isTui(ctx)) {
    const action = await selectAction(ctx, state);
    if (!action) return;
    if (action === "browse") {
      await handleBrowse(pi, state, ctx, options);
      return;
    }
    if (action === "toggle") {
      await handleToggleEnabled(pi, state, ctx, options);
      return;
    }
    subcommand = action;
  }

  switch (subcommand) {
    case "":
    case "list":
      // `list` is the compact catalog and stays fast: no network requests.
      notify(
        ctx,
        formatModelCatalog(state, {
          colors: formatColorsEnabled(ctx),
          width: terminalColumns(),
          current: ctx.model,
        }),
        "info",
      );
      return;
    case "status":
      await handleStatus(state, ctx, rest, options);
      return;
    case "ping":
      await handlePing(state, ctx, options);
      return;
    case "doctor":
      await handleDoctor(state, ctx, options);
      return;
    case "use":
      await handleUse(pi, state, ctx, rest);
      return;
    case "info":
      await handleInfo(state, ctx, rest, options);
      return;
    case "refresh":
      await handleRefresh(pi, state, ctx, rest, options);
      return;
    case "add":
      await handleAdd(pi, state, ctx, options);
      return;
    case "edit":
      await handleEdit(pi, state, ctx, rest, options);
      return;
    case "remove":
      await handleRemove(pi, state, ctx, rest, options);
      return;
    case "load":
      await handleModelLifecycle(pi, state, ctx, "load", rest, options);
      return;
    case "unload":
      await handleModelLifecycle(pi, state, ctx, "unload", rest, options);
      return;
    case "sleep":
      await handleModelLifecycle(pi, state, ctx, "sleep", rest, options);
      return;
    case "wake":
      await handleModelLifecycle(pi, state, ctx, "wake", rest, options);
      return;
    case "answer-now":
      await handleAnswerNow(state, ctx, options);
      return;
    default:
      notify(
        ctx,
        `Unknown /basalt subcommand "${subcommand}".\n${USAGE_TEXT}`,
        "warning",
      );
      return;
  }
}
