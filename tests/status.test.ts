import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mapBasaltModels } from "../src/mapper.ts";
import { createStatus } from "../src/status.ts";
import { createRuntimeState } from "../src/sync.ts";
import type { BasaltModelState, BasaltServerConfig, PiCommandContext, PiExtensionAPI } from "../src/types.ts";
import { makeBasaltModel } from "./helpers/basalt-model.ts";

function setup(loadOnSelect?: BasaltServerConfig["loadOnSelect"], status: BasaltModelState = "unloaded") {
  const handlers = new Map<string, Parameters<PiExtensionAPI["on"]>[1]>();
  const pi: PiExtensionAPI = {
    on(event, handler) { handlers.set(event, handler); },
    registerCommand() {}, registerProvider() {}, unregisterProvider() {},
  };
  const state = createRuntimeState();
  const server = { name: "gpu", baseUrl: "http://localhost", loadOnSelect };
  const { mapped } = mapBasaltModels([
    makeBasaltModel({ id: "base", state: status, stateRaw: status }),
    makeBasaltModel({ id: "adapter", parent: "base", state: status, stateRaw: status }),
  ], server);
  state.results.set("gpu", {
    ok: true, latencyMs: 1, server, models: mapped, skippedFailed: [], hasStarting: false,
    registeredCount: 2, syncedAt: Date.now(),
  });
  const calls: string[] = [];
  const model = { provider: "gpu", id: "adapter" };
  const ctx: PiCommandContext = {
    mode: "tui", hasUI: true, model,
    ui: {
      notify() {}, async input() { return undefined; }, async confirm() { return false; },
      async select(_, choices) { calls.push("ask"); return choices[0]; },
    },
  };
  const running = new Set<string>();
  const monitor = createStatus(pi, state, {
    isRunning(server, base) { return base === "base" && running.has(server.baseUrl); },
    async load(_, id) { calls.push("load " + id); },
    watch(_, id) { calls.push("watch " + id); },
    cancel() {},
    cancelServer() {},
    cancelServersExcept() {},
    stop() { calls.push("stop"); },
  });
  monitor.install();
  const emit = (event: string, data = {}) => handlers.get(event)!(data, ctx);
  const select = async (source = "set") => {
    await emit("model_select", { model, source });
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  return { ctx, emit, select, calls, monitor, mapped, server, running };
}

describe("Basalt model status", () => {
  it("prompts on explicit selection and never when restoring or cycling", async () => {
    const s = setup();
    await s.emit("session_start");
    await s.select("cycle");
    assert.deepEqual(s.calls, []);
    await s.select();
    assert.deepEqual(s.calls, ["ask", "load adapter"]);
  });

  it("observes first messages without preloading in lazy mode or after dismissal", async () => {
    for (const policy of ["ask", "lazy"] as const) {
      const s = setup(policy);
      s.ctx.ui.select = async () => undefined;
      await s.select();
      await s.emit("before_agent_start");
      assert.deepEqual(s.calls, ["watch adapter"]);
    }
  });

  it("avoids prompts in RPC and when ready", async () => {
    for (const status of ["loaded", "unloaded"] as const) {
      const s = setup("ask", status);
      if (status === "unloaded") s.ctx.mode = "rpc";
      await s.select();
      assert.deepEqual(s.calls, []);
    }
  });

  it("avoids a second load while the adapter base is loading", async () => {
    const s = setup("always");
    await s.select("cycle");
    await s.select();
    s.running.add(s.server.baseUrl);
    await s.select();
    await s.emit("before_agent_start");
    assert.deepEqual(s.calls, ["load adapter"]);
    await s.emit("session_shutdown");
    assert.equal(s.calls.at(-1), "stop");
  });

  it("allows loading on a replacement endpoint", async () => {
    const s = setup("always");
    s.running.add(s.server.baseUrl);
    s.server.baseUrl = "http://localhost:9000";
    await s.select();
    assert.deepEqual(s.calls, ["load adapter"]);
  });

  it("watches starting models once across refreshes", async () => {
    const s = setup("ask", "starting");
    await s.select();
    s.running.add(s.server.baseUrl);
    s.monitor.refresh();
    assert.deepEqual(s.calls, ["watch adapter"]);
  });

  it("updates the selected adapter if a different load evicts it", async () => {
    const s = setup("ask", "loaded");
    await s.select();
    s.mapped[1].status = "unloaded";
    await s.emit("before_agent_start");
    assert.deepEqual(s.calls, ["watch adapter"]);
  });

  it("updates on manual refresh and watches a sleeping model", async () => {
    const s = setup("lazy", "loaded");
    await s.select();
    s.mapped[1].asleep = true;
    s.monitor.refresh();
    await s.emit("before_agent_start");
    assert.deepEqual(s.calls, ["watch adapter"]);
  });
});
