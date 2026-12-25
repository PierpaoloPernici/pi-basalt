import type { createLifecycle } from "./lifecycle.ts";
import { formatProviderId } from "./mapper.ts";
import type { BasaltRuntimeState, PiCommandContext, PiExtensionAPI } from "./types.ts";

type Model = NonNullable<PiCommandContext["model"]>;
type Progress = "loading" | "ready" | "failed" | "unknown";

export function createStatus(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  lifecycle: ReturnType<typeof createLifecycle>,
) {
  let active: { model: Model; ctx: PiCommandContext } | undefined;
  const started = new Set<string>();

  function target() {
    if (!active) return;
    const { provider, id } = active.model;
    const result = Array.from(state.results.values()).find(
      (r) => formatProviderId(r.server.name) === provider,
    );
    if (!result) return;
    const model = result.models.find((m) => m.config.id === id);
    if (!model) return;
    const key = JSON.stringify([result.server.name, model.parent ?? id]);
    return { server: result.server, id, key, status: model.status, asleep: model.asleep };
  }

  function refresh() {
    const current = target();
    if (!active || !current || started.has(current.key)) return;
    if (current.status === "starting" || current.status === "loading") {
      lifecycle.watch(current.server, current.id, active.ctx);
    }
  }

  function progress(serverName: string, id: string, phase: Progress) {
    const key = JSON.stringify([serverName, id]);
    if (phase === "loading") started.add(key);
    else started.delete(key);
  }

  function select(model: Model | undefined, ctx: PiCommandContext) {
    active = model ? { model, ctx } : undefined;
    refresh();
  }

  function install() {
    pi.on("session_start", (_, ctx) => select(ctx.model, ctx));
    pi.on("model_select", async (event, ctx) => {
      const { model, source } = event as { model: Model; source: "set" | "cycle" | "restore" };
      select(model, ctx);
      const selected = active;
      const current = target();
      if (!current || source !== "set" || started.has(current.key)) return;
      if (current.status !== "unloaded" && !current.asleep) return;
      const { server, id } = current;
      if (server.loadOnSelect === "lazy") return;
      if (server.loadOnSelect !== "always") {
        if (ctx.hasUI === false || ctx.mode !== "tui") return;
        const choice = await ctx.ui.select(
          `${model.provider} · ${id} is ${current.asleep ? "asleep" : "unloaded"}. Load it now?`,
          ["Load now", "Load on first message"],
        );
        if (choice !== "Load now" || active !== selected) return;
      }
      // Pi posts its own model notification after this handler returns.
      setImmediate(() => {
        if (active === selected) void lifecycle.load(server, id, ctx);
      });
    });
    pi.on("before_agent_start", (_, ctx) => {
      const current = target();
      if (current && !started.has(current.key) &&
          (current.status === "unloaded" || current.asleep)) {
        lifecycle.watch(current.server, current.id, ctx);
      }
    });
    pi.on("session_shutdown", () => {
      active = undefined;
      started.clear();
      lifecycle.stop();
    });
  }

  return { install, progress, refresh };
}
