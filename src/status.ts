import type { createLifecycle } from "./lifecycle.ts";
import { formatOmpModelName, formatProviderId } from "./mapper.ts";
import type { BasaltRuntimeState, PiCommandContext, PiExtensionAPI } from "./types.ts";
import { isTui } from "./ui.ts";

type Model = NonNullable<PiCommandContext["model"]>;

export function createStatus(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  lifecycle: ReturnType<typeof createLifecycle>,
) {
  let active: { model?: Model; ctx: PiCommandContext } | undefined;

  function liveModel() {
    if (!active) return;
    // OMP can change ctx.model without emitting model_select. Pi's event
    // already supplies the selected model, so keep that path unchanged.
    return state.host === "omp" ? active.ctx.model ?? active.model : active.model;
  }

  function target(model = liveModel(), includeFailed = false) {
    if (!active || !model) return;
    const { provider, id } = model;
    const result = Array.from(state.results.values()).find(
      (r) => formatProviderId(r.server.name) === provider,
    );
    if (!result) return;
    const mapped = result.models.find((m) => m.config.id === id);
    if (!mapped) {
      // Failed and hidden rows are kept separately from the registered model
      // list. Only the OMP rename path needs them; load/status behavior stays
      // unchanged.
      if (!includeFailed) return;
      const failed = result.skippedFailed.find((row) => row.id === id);
      if (failed) {
        return {
          server: result.server,
          id,
          running: lifecycle.isRunning(result.server, failed.parent ?? id),
          status: "failed",
          asleep: false,
        };
      }
      const hidden = result.hidden?.find((row) => row.id === id);
      if (!hidden) return;
      return {
        server: result.server,
        id,
        running: lifecycle.isRunning(result.server, hidden.parent ?? id),
        status: hidden.state === "unknown" ? (hidden.stateRaw ?? "unloaded") : hidden.state,
        asleep: hidden.asleep === true,
      };
    }
    const running = lifecycle.isRunning(result.server, mapped.parent ?? id);
    return { server: result.server, id, running, status: mapped.status, asleep: mapped.asleep };
  }

  function refresh() {
    const live = liveModel();
    updateModelName(live);
    const current = live ? target(live) : undefined;
    if (!active || !current || current.running) return;
    if (current.status === "starting" || current.status === "loading") {
      lifecycle.watch(current.server, current.id, active.ctx);
    }
  }

  /**
   * oh-my-pi renders the name of the model object it selected and never
   * refreshes it, so a state baked into the name would go stale. Update that
   * name in place after a state change instead of reporting the state
   * somewhere else. Pi refreshes the name on the next re-registration.
   */
  function updateModelName(live: Model | undefined) {
    if (state.host !== "omp" || !active || !live) return;
    const current = target(live, true);
    if (!current) return;
    // A running job only upgrades a model that still needs a load; once the
    // server reports it ready the label follows the runtime state.
    const needsLoad = current.asleep || current.status === "asleep" ||
      current.status.length === 0 || current.status === "unloaded";
    const status = current.running && needsLoad ? "loading" : current.status;
    const overrideName = current.server.modelOverrides?.[current.id]?.name;
    const name = overrideName ??
      formatOmpModelName(current.id, status, status === "loading" ? false : current.asleep);
    if (live.name === name) return;
    try {
      live.name = name;
    } catch {
      // A host that freezes its model objects simply keeps the previous name.
    }
  }

  /** Refresh only the OMP name, without starting or refreshing a job. */
  function refreshModelName() {
    updateModelName(liveModel());
  }

  function select(model: Model | undefined, ctx: PiCommandContext) {
    // Retain the handler context even before OMP populates ctx.model; a later
    // before_agent_start can then resolve the live model.
    active = { model, ctx };
    refresh();
  }

  function install() {
    pi.on("session_start", (_, ctx) => {
      state.cwd = ctx.cwd ?? ctx.sessionManager?.getCwd?.() ?? state.cwd;
      select(ctx.model, ctx);
    });
    if (state.host !== "omp") {
      pi.on("model_select", async (event, ctx) => {
      const { model, source } = event as { model: Model; source: "set" | "cycle" | "restore" };
      select(model, ctx);
      const selected = active;
      const current = target();
      if (!current || source !== "set" || current.running) return;
      if (current.status !== "unloaded" && !current.asleep) return;
      const { server, id } = current;
      if (server.loadOnSelect === "lazy") return;
      if (server.loadOnSelect !== "always") {
        if (!isTui(ctx)) return;
        const choice = await ctx.ui.select(
          `${model.provider} · ${id} is ${current.asleep ? "asleep" : "unloaded"}. Load it now?`,
          ["Load now", "Load on first message"],
        );
        if (choice !== "Load now" || active !== selected) return;
      }
      // Pi posts its own model notification after this handler returns.
      setImmediate(() => {
        try {
          if (active === selected && target()?.server.baseUrl === server.baseUrl) {
            void lifecycle.load(server, id, ctx).catch(() => {
              // Lifecycle owns load error reporting; deferred callbacks must not escape.
            });
          }
        } catch {
          // A deferred host callback must not terminate the session.
        }
      });
      });
    }
    pi.on("before_agent_start", (_, ctx) => {
      state.cwd = ctx.cwd ?? ctx.sessionManager?.getCwd?.() ?? state.cwd;
      if (state.host === "omp") select(ctx.model, ctx);
      const current = target();
      if (current && !current.running &&
          (current.status === "unloaded" || current.asleep)) {
        lifecycle.watch(current.server, current.id, ctx);
      }
    });
    pi.on("session_shutdown", () => {
      active = undefined;
      lifecycle.stop();
    });
  }

  return { install, refresh, refreshModelName };
}
