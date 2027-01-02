import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { readModelCache, removeModelCache, writeModelCache } from "../src/cache.ts";
import { registerBasaltCommand } from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { createRuntimeState, syncServer } from "../src/sync.ts";
import type {
  BasaltRuntimeState,
  BasaltServerConfig,
  ServerSyncResult,
} from "../src/types.ts";
import {
  cleanupTempDirs,
  createMockCtx,
  createMockPi,
  createTempPaths,
  jsonResponse,
  makeModel,
} from "./helpers/commands-harness.ts";

afterEach(cleanupTempDirs);

describe("/basalt enable/disable server toggle", () => {
  function recordingLifecycle() {
    const events: string[] = [];
    const lifecycle = {
      isRunning: () => false,
      load: () => Promise.resolve(),
      watch: () => {},
      cancel: () => {},
      cancelServer: (name: string) => {
        events.push(`cancelServer:${name}`);
      },
      cancelServersExcept: (names: ReadonlySet<string>) => {
        events.push(`except:${[...names].sort().join(",")}`);
      },
      stop: () => {},
    };
    return { lifecycle, events };
  }

  function stateResult(server: BasaltServerConfig, id = "qwen"): ServerSyncResult {
    return {
      server,
      ok: true,
      latencyMs: 5,
      models: [makeModel({ id })],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    };
  }

  it("disables a server from Manage servers, preserves other config fields and cleans runtime state", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      startupBudgetMs: 500,
      servers: [{
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        apiKey: "$GPU_KEY",
        api: "openai-responses",
        maxTokensCap: 65536,
        includeUnloaded: false,
        includeVideoModality: true,
        timeoutMs: 9000,
      }],
    }), "utf8");
    fs.writeFileSync(projectPath, JSON.stringify({ servers: [] }), "utf8");

    let fetchCalls = 0;
    const mockPi = createMockPi();
    const state = createRuntimeState();
    const liveServer: BasaltServerConfig = {
      name: "gpu",
      baseUrl: "https://gpu.example.com",
      api: "openai-responses",
    };
    state.syncTokens = new Map([["gpu", Symbol("pending")]]);
    state.syncTokenBaseUrls = new Map([["gpu", "https://gpu.example.com"]]);
    state.results.set("gpu", stateResult(liveServer));
    state.registeredProviders.add("gpu");
    state.providerSignatures = new Map([["gpu", "sig-old"]]);
    mockPi.providers.set("gpu", { baseUrl: "https://gpu.example.com" });

    const { lifecycle, events } = recordingLifecycle();
    let refreshed = 0;
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({ error: "unexpected" }, 500);
      },
      lifecycle,
      onRefresh: () => { refreshed += 1; },
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      selects: ["Manage servers", "Enable/Disable server", "gpu · enabled"],
    });
    await mockPi.commandHandler("", ctx.ctx);

    const picker = ctx.selectPrompts[2];
    assert.equal(picker?.prompt, "Enable/disable Basalt server");
    assert.deepEqual(picker?.options, ["gpu · enabled"]);

    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      startupBudgetMs?: number;
      servers: Record<string, unknown>[];
    };
    assert.equal(saved.startupBudgetMs, 500);
    assert.deepEqual(saved.servers[0], {
      name: "gpu",
      baseUrl: "https://gpu.example.com",
      apiKey: "$GPU_KEY",
      api: "openai-responses",
      maxTokensCap: 65536,
      includeUnloaded: false,
      includeVideoModality: true,
      timeoutMs: 9000,
      enabled: false,
    });

    assert.equal(fetchCalls, 0);
    assert.deepEqual(events, ["cancelServer:gpu"]);
    assert.deepEqual(mockPi.unregistered, ["gpu"]);
    assert.equal(mockPi.providers.has("gpu"), false);
    assert.equal(state.registeredProviders.has("gpu"), false);
    assert.equal(state.providerSignatures?.has("gpu"), false);
    assert.equal(state.results.has("gpu"), false);
    assert.equal(state.syncTokens?.has("gpu"), false);
    assert.equal(state.syncTokenBaseUrls?.has("gpu"), false);
    assert.equal(refreshed, 1);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.ok(
      ctx.notifications[0]?.msg?.endsWith(
        'Disabled Basalt server "gpu". Provider unregistered and runtime state cleaned.',
      ),
    );
  });

  it("enables a disabled server from Manage servers and syncs immediately with project overrides", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        api: "openai-completions",
        maxTokensCap: 65536,
        enabled: false,
      }],
    }), "utf8");
    fs.writeFileSync(projectPath, JSON.stringify({
      servers: [{ name: "gpu", loadOnSelect: "always", timeoutMs: 9000 }],
    }), "utf8");

    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/health")) {
        return jsonResponse({ service: "basalt", status: "ok" });
      }
      if (url.endsWith("/v1/models")) {
        fetchCalls += 1;
        return jsonResponse({
          object: "list",
          data: [{ id: "qwen", status: { value: "loaded" }, context_length: 32768 }],
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    };

    const mockPi = createMockPi();
    const state = createRuntimeState();
    const { lifecycle } = recordingLifecycle();
    let refreshed = 0;
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
      lifecycle,
      onRefresh: () => { refreshed += 1; },
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      selects: ["Manage servers", "Enable/Disable server", "gpu · disabled"],
    });
    await mockPi.commandHandler("", ctx.ctx);

    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: Record<string, unknown>[];
    };
    assert.equal(saved.servers[0]?.enabled, true);
    assert.equal(saved.servers[0]?.maxTokensCap, 65536);
    assert.equal("loadOnSelect" in (saved.servers[0] ?? {}), false);
    assert.equal("timeoutMs" in (saved.servers[0] ?? {}), false);

    assert.equal(fetchCalls, 1);
    const synced = state.results.get("gpu");
    assert.ok(synced?.ok);
    assert.equal(synced.server.loadOnSelect, "always");
    assert.equal(synced.server.timeoutMs, 9000);
    assert.equal(mockPi.providers.has("gpu"), true);
    assert.equal(state.registeredProviders.has("gpu"), true);
    assert.equal(refreshed, 1);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.ok(
      ctx.notifications[0]?.msg?.endsWith(
        'Enabled Basalt server "gpu" (1 model(s) registered).',
      ),
    );
  });

  it("reports a warning when discovery fails after enabling", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        enabled: false,
      }],
    }), "utf8");

    const mockPi = createMockPi();
    const state = createRuntimeState();
    let refreshed = 0;
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async () => jsonResponse({ error: "boom" }, 500),
      onRefresh: () => { refreshed += 1; },
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      selects: ["Manage servers", "Enable/Disable server", "gpu · disabled"],
    });
    await mockPi.commandHandler("", ctx.ctx);

    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: { enabled?: boolean }[];
    };
    assert.equal(saved.servers[0]?.enabled, true);
    assert.equal(state.results.get("gpu")?.ok, false);
    assert.equal(state.registeredProviders.has("gpu"), false);
    assert.equal(refreshed, 1);
    assert.equal(ctx.notifications.at(-1)?.level, "warning");
    assert.match(
      ctx.notifications.at(-1)?.msg ?? "",
      /Enabled Basalt server "gpu", but discovery failed: Basalt server returned HTTP 500/,
    );
  });

  it("refuses to toggle when the project config controls enabled", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }), "utf8");
    fs.writeFileSync(projectPath, JSON.stringify({
      servers: [{ name: "gpu", enabled: true }],
    }), "utf8");

    let fetchCalls = 0;
    const mockPi = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({ data: [] });
      },
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      selects: ["Manage servers", "Enable/Disable server", "gpu · enabled"],
    });
    await mockPi.commandHandler("", ctx.ctx);

    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: Record<string, unknown>[];
    };
    assert.equal("enabled" in (saved.servers[0] ?? {}), false);
    assert.equal(fetchCalls, 0);
    assert.deepEqual(mockPi.unregistered, []);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.ok(
      ctx.notifications[0]?.msg?.endsWith(
        `Server "gpu" enabled state is controlled by the project config (${projectPath}). Update that file.`,
      ),
    );
  });

  it("cancels toggle selection without touching the config", async () => {
    const { globalPath, projectPath } = createTempPaths();
    const initial = JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    });
    fs.writeFileSync(globalPath, initial, "utf8");

    const mockPi = createMockPi();
    registerBasaltCommand(mockPi.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      selects: ["Manage servers", "Enable/Disable server", undefined],
    });
    await mockPi.commandHandler("", ctx.ctx);

    assert.equal(fs.readFileSync(globalPath, "utf8"), initial);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.ok(ctx.notifications[0]?.msg?.endsWith("Enable/disable server canceled."));
  });

  it("reports an invalid project config before prompting or writing", async () => {
    const { globalPath, projectPath } = createTempPaths();
    const initial = JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    });
    fs.writeFileSync(globalPath, initial, "utf8");
    fs.writeFileSync(projectPath, "{ invalid json", "utf8");

    const mockPi = createMockPi();
    registerBasaltCommand(mockPi.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      selects: ["Manage servers", "Enable/Disable server"],
    });
    await mockPi.commandHandler("", ctx.ctx);

    assert.equal(ctx.selectPrompts.length, 2, "no server picker when the project config is unreadable");
    assert.equal(fs.readFileSync(globalPath, "utf8"), initial);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(
      ctx.notifications[0]?.msg ?? "",
      /Cannot enable\/disable servers while the project config is invalid: Invalid JSON in Basalt config file/,
    );
  });

  it("reports when no global-config servers are available to toggle", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(projectPath, JSON.stringify({
      servers: [{ name: "proj", baseUrl: "https://proj.example.com" }],
    }), "utf8");

    const mockPi = createMockPi();
    registerBasaltCommand(mockPi.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      selects: ["Manage servers", "Enable/Disable server"],
    });
    await mockPi.commandHandler("", ctx.ctx);

    assert.equal(ctx.selectPrompts.length, 2, "no picker when the global config is empty");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.ok(
      ctx.notifications[0]?.msg?.endsWith(
        `No Basalt servers defined in the global config (${globalPath}) to enable or disable.`,
      ),
    );
  });
});

describe("/basalt edit and remove no-arg pickers", () => {
  it("excludes project-only servers from the edit picker", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }));
    fs.writeFileSync(projectPath, JSON.stringify({
      servers: [{ name: "proj-only", baseUrl: "https://proj.example.com" }],
    }));

    const mock = createMockPi();
    const state = createRuntimeState();
    // A state-only server stays editable: saving it creates a global entry.
    state.results.set("state-only", {
      server: { name: "state-only", baseUrl: "https://state.example.com" },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });

    registerBasaltCommand(mock.api, state, { globalPath, projectPath, env: {} });
    assert.ok(mock.commandHandler);

    // Cancelling at the picker still verifies the offered names.
    const ctx = createMockCtx({ mode: "tui", selects: [undefined] });
    await mock.commandHandler("edit", ctx.ctx);
    assert.equal(ctx.selectPrompts.length, 1);
    assert.deepEqual(
      ctx.selectPrompts[0].options,
      ["gpu", "state-only"],
      "the edit picker offers global and state-only servers only",
    );
    assert.equal(ctx.notifications.length, 1);
    assert.match(ctx.notifications[0]?.msg ?? "", /Edit server canceled/);
  });

  it("offers only global-config servers in the remove picker", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [
        { name: "alpha", baseUrl: "https://alpha.example.com" },
        { name: "gpu", baseUrl: "https://gpu.example.com" },
      ],
    }));
    fs.writeFileSync(projectPath, JSON.stringify({
      servers: [{ name: "proj-only", baseUrl: "https://proj.example.com" }],
    }));

    const mock = createMockPi();
    const state = createRuntimeState();
    // Neither the project-only nor the state-only name may be offered:
    // the remove command would refuse both after selection.
    state.results.set("state-only", {
      server: { name: "state-only", baseUrl: "https://state.example.com" },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });

    registerBasaltCommand(mock.api, state, { globalPath, projectPath, env: {} });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({ mode: "tui", selects: [undefined] });
    await mock.commandHandler("remove", ctx.ctx);
    assert.equal(ctx.selectPrompts.length, 1);
    assert.deepEqual(
      ctx.selectPrompts[0].options,
      ["alpha", "gpu"],
      "the remove picker offers global-config servers only",
    );
    assert.equal(ctx.notifications.length, 1);
    assert.match(ctx.notifications[0]?.msg ?? "", /Remove server canceled/);
  });

  it("reports no removable servers without opening a picker when none are global", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({ servers: [] }));
    fs.writeFileSync(projectPath, JSON.stringify({
      servers: [{ name: "proj-only", baseUrl: "https://proj.example.com" }],
    }));

    const mock = createMockPi();
    const state = createRuntimeState();
    state.results.set("proj-only", {
      server: { name: "proj-only", baseUrl: "https://proj.example.com" },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });

    registerBasaltCommand(mock.api, state, { globalPath, projectPath, env: {} });
    assert.ok(mock.commandHandler);

    // Even queued selections/confirms must never be reached.
    const ctx = createMockCtx({ mode: "tui", selects: ["proj-only"], confirms: [true] });
    await mock.commandHandler("remove", ctx.ctx);
    assert.equal(ctx.selectPrompts.length, 0, "no picker when nothing is removable");
    assert.equal(ctx.confirmPrompts.length, 0, "no confirmation when nothing is removable");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /No removable Basalt servers/);
    assert.match(ctx.notifications[0]?.msg ?? "", /global config/);
    // Nothing was touched.
    assert.deepEqual(mock.unregistered, []);
    assert.equal(state.results.has("proj-only"), true);
  });
});

describe("/basalt remove and unload guards", () => {
  it("refuses to remove an unknown server before any confirmation", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }));

    const mock = createMockPi();
    const state = createRuntimeState();
    state.results.set("gpu", {
      server: { name: "gpu", baseUrl: "https://gpu.example.com" },
      ok: true,
      latencyMs: 10,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });
    state.registeredProviders.add("gpu");
    mock.providers.set("gpu", { baseUrl: "https://gpu.example.com" });

    registerBasaltCommand(mock.api, state, { globalPath, projectPath, env: {} });
    assert.ok(mock.commandHandler);

    // Even with a confirm queued, the unknown name must stop before prompting.
    const ctx = createMockCtx({ confirms: [true] });
    await mock.commandHandler("remove ghost", ctx.ctx);

    assert.equal(ctx.confirmPrompts.length, 0, "no confirmation for an unknown server");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /Server "ghost" was not found/i);
    assert.deepEqual(mock.unregistered, []);
    assert.ok(mock.providers.has("gpu"), "existing providers are untouched");
    assert.equal(state.results.has("gpu"), true);
    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: unknown[];
    };
    assert.equal(saved.servers.length, 1, "global config is untouched");
  });

  it("refuses /basalt remove <name> without dialog-capable UI but still confirms in RPC mode", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }));

    const mock = createMockPi();
    const state = createRuntimeState();
    state.registeredProviders.add("gpu");
    mock.providers.set("gpu", { baseUrl: "https://gpu.example.com" });
    registerBasaltCommand(mock.api, state, { globalPath, projectPath, env: {} });
    assert.ok(mock.commandHandler);

    const headlessCtx = createMockCtx({ mode: "print", confirms: [true] });
    headlessCtx.ctx.hasUI = false;
    await mock.commandHandler("remove gpu", headlessCtx.ctx);

    assert.equal(headlessCtx.confirmPrompts.length, 0, "no confirmation prompt when hasUI is false");
    assert.equal(headlessCtx.notifications.length, 1);
    assert.equal(headlessCtx.notifications[0]?.level, "error");
    assert.match(headlessCtx.notifications[0]?.msg ?? "", /requires an interactive confirmation/);
    assert.ok(mock.providers.has("gpu"), "server is not removed without confirmation");
    const untouched = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: unknown[];
    };
    assert.equal(untouched.servers.length, 1, "global config is untouched");

    // RPC mode has dialog-capable UI and keeps the confirmation flow.
    const rpcCtx = createMockCtx({ mode: "rpc", confirms: [true] });
    await mock.commandHandler("remove gpu", rpcCtx.ctx);

    assert.equal(rpcCtx.confirmPrompts.length, 1);
    assert.deepEqual(mock.unregistered, ["gpu"]);
    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: unknown[];
    };
    assert.equal(saved.servers.length, 0);
  });

  it("cancels stale load monitors before unloading", async () => {
    const { globalPath, projectPath } = createTempPaths();
    // The server must stay configured so the unload takes the valid path.
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "local", baseUrl: "http://127.0.0.1:8080" }],
    }));
    const events: string[] = [];
    const lifecycle = {
      isRunning: () => false,
      load: () => Promise.resolve(),
      watch: () => {},
      cancel: (server: BasaltServerConfig, id: string) => {
        events.push(`cancel ${server.name}/${id}`);
      },
      cancelServer: () => {},
      cancelServersExcept: () => {},
      stop: () => {},
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const parsed = new URL(url);
      const method = init?.method ?? "GET";
      if (parsed.pathname === "/health") {
        return jsonResponse({ service: "basalt", status: "ok" });
      }
      events.push(`${method} ${parsed.pathname}`);
      if (parsed.pathname === "/v1/unload") {
        return jsonResponse({ service: "basalt", status: "unloaded", loaded: false });
      }
      return jsonResponse({
        object: "list",
        data: [{ id: "qwen3-8b", status: { value: "unloaded" }, context_length: 32768 }],
      });
    };

    const mock = createMockPi();
    const state = createRuntimeState();
    const server = {
      name: "local",
      baseUrl: "http://127.0.0.1:8080",
      api: "openai-completions" as const,
    };
    state.results.set("local", {
      server,
      ok: true,
      latencyMs: 5,
      models: [makeModel({ id: "qwen3-8b", status: "loaded" })],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    });

    registerBasaltCommand(mock.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
      lifecycle,
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("unload local/qwen3-8b", ctx.ctx);

    assert.deepEqual(events, [
      "cancel local/qwen3-8b",
      "POST /v1/unload",
      "GET /v1/models",
    ], "cancel happens before the unload POST with the resolved target id");
    // The canceled monitor must not break the unload flow itself.
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /Unloaded "local\/qwen3-8b"/);
    assert.equal(state.results.get("local")?.models[0]?.status, "unloaded");
  });

  function unloadRaceState(): BasaltRuntimeState {
    const state = createRuntimeState();
    state.results.set("demo", {
      server: { name: "demo", baseUrl: "http://127.0.0.1:8080" },
      ok: true,
      latencyMs: 5,
      models: [makeModel({ id: "one", status: "loaded" })],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    });
    state.registeredProviders.add("demo");
    return state;
  }

  function runUnloadRace(
    globalPath: string,
    projectPath: string,
    rewriteDuringUnload: () => void,
  ) {
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const parsed = new URL(String(input));
      const method = init?.method ?? "GET";
      if (parsed.pathname === "/health") {
        return jsonResponse({ service: "basalt", status: "ok" });
      }
      requests.push(`${method} ${parsed.pathname}`);
      if (parsed.pathname === "/v1/unload" && method === "POST") {
        // The configuration changes while the unload POST is in flight.
        rewriteDuringUnload();
        return jsonResponse({ service: "basalt", status: "unloaded", loaded: false });
      }
      return jsonResponse({
        object: "list",
        data: [{ id: "one", status: { value: "unloaded" } }],
      });
    };

    const mock = createMockPi();
    const state = unloadRaceState();
    mock.providers.set("demo", { baseUrl: "http://127.0.0.1:8080" });

    let refreshed = 0;
    registerBasaltCommand(mock.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
      onRefresh: () => { refreshed += 1; },
    });
    assert.ok(mock.commandHandler);
    return { mock, state, requests, refreshed: () => refreshed };
  }

  it("does not reactivate a server disabled while an unload is in flight", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "demo", baseUrl: "http://127.0.0.1:8080" }],
    }));
    const { mock, state, requests, refreshed } = runUnloadRace(
      globalPath,
      projectPath,
      () => {
        fs.writeFileSync(globalPath, JSON.stringify({
          servers: [
            { name: "demo", baseUrl: "http://127.0.0.1:8080", enabled: false },
          ],
        }));
      },
    );

    const ctx = createMockCtx();
    await mock.commandHandler!("unload demo/one", ctx.ctx);

    assert.deepEqual(requests, ["POST /v1/unload"],
      "a disabled server never triggers the post-unload /v1/models refresh");
    assert.equal(mock.providers.has("demo"), false, "provider unregistered");
    assert.ok(mock.unregistered.includes("demo"));
    assert.equal(state.results.has("demo"), false, "runtime state cleaned");
    assert.ok(refreshed() > 0, "onRefresh runs after the cleanup");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /Unloaded "demo\/one"/);
    assert.match(ctx.notifications[0]?.msg ?? "", /disabled/);
  });

  it("does not reactivate a server removed while an unload is in flight", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "demo", baseUrl: "http://127.0.0.1:8080" }],
    }));
    const { mock, state, requests, refreshed } = runUnloadRace(
      globalPath,
      projectPath,
      () => {
        fs.writeFileSync(globalPath, JSON.stringify({ servers: [] }));
      },
    );

    const ctx = createMockCtx();
    await mock.commandHandler!("unload demo/one", ctx.ctx);

    assert.deepEqual(requests, ["POST /v1/unload"],
      "a removed server never triggers the post-unload /v1/models refresh");
    assert.equal(mock.providers.has("demo"), false, "provider unregistered");
    assert.ok(mock.unregistered.includes("demo"));
    assert.equal(state.results.has("demo"), false, "runtime state cleaned");
    assert.ok(refreshed() > 0, "onRefresh runs after the cleanup");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /Unloaded "demo\/one"/);
    assert.match(ctx.notifications[0]?.msg ?? "", /no longer configured/);
  });

  it("refuses to sync a stale target reconfigured while an unload is in flight", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "demo", baseUrl: "http://127.0.0.1:8080" }],
    }));
    const { mock, state, requests, refreshed } = runUnloadRace(
      globalPath,
      projectPath,
      () => {
        fs.writeFileSync(globalPath, JSON.stringify({
          servers: [{ name: "demo", baseUrl: "http://elsewhere.example:9999" }],
        }));
      },
    );

    const ctx = createMockCtx();
    await mock.commandHandler!("unload demo/one", ctx.ctx);

    assert.deepEqual(requests, ["POST /v1/unload"],
      "a reconfigured server never syncs the stale target");
    assert.equal(mock.providers.has("demo"), false, "stale provider cleaned");
    assert.ok(mock.unregistered.includes("demo"));
    assert.equal(state.results.has("demo"), false, "stale runtime state cleaned");
    assert.ok(refreshed() > 0, "onRefresh runs after the cleanup");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /Unloaded "demo\/one"/);
    assert.match(ctx.notifications[0]?.msg ?? "", /changed/);
    assert.match(ctx.notifications[0]?.msg ?? "", /\/basalt refresh demo/);
  });

  it("preserves the refreshed new configuration when a URL changes mid-unload", async () => {
    const { globalPath, projectPath } = createTempPaths();
    const oldServer: BasaltServerConfig = { name: "demo", baseUrl: "http://127.0.0.1:9000" };
    const newServer: BasaltServerConfig = { name: "demo", baseUrl: "http://127.0.0.1:9001" };
    fs.writeFileSync(globalPath, JSON.stringify({ servers: [oldServer] }));

    const mock = createMockPi();
    const state = createRuntimeState();

    // Initial sync of the old configuration registers provider/state/token.
    const initial = await syncServer(mock.api, oldServer, state, {
      env: {},
      fetchImpl: async (input) => new URL(String(input)).pathname === "/health"
        ? jsonResponse({ service: "basalt", status: "ok" })
        : jsonResponse({ data: [{ id: "one", status: { value: "loaded" } }] }),
    });
    assert.ok(initial.ok);
    const oldToken = state.syncTokens?.get("demo");
    assert.ok(oldToken);

    const requests: string[] = [];
    let newToken: symbol | undefined;
    const fetchImpl: typeof fetch = async (input, init) => {
      const parsed = new URL(String(input));
      const method = init?.method ?? "GET";
      if (parsed.pathname === "/health") {
        return jsonResponse({ service: "basalt", status: "ok" });
      }
      requests.push(`${method} ${parsed.pathname}`);
      if (parsed.pathname === "/v1/unload" && method === "POST") {
        // The configuration changes while the unload POST is in flight and a
        // refresh registers the new configuration before the unload finishes.
        fs.writeFileSync(globalPath, JSON.stringify({ servers: [newServer] }));
        const refreshed = await syncServer(mock.api, newServer, state, {
          env: {},
          fetchImpl: async (innerInput) => new URL(String(innerInput)).pathname === "/health"
            ? jsonResponse({ service: "basalt", status: "ok" })
            : jsonResponse({ data: [{ id: "one", status: { value: "unloaded" } }] }),
        });
        assert.ok(refreshed.ok);
        newToken = state.syncTokens?.get("demo");
        return jsonResponse({ service: "basalt", status: "unloaded", loaded: false });
      }
      return jsonResponse({ data: [{ id: "one", status: { value: "unloaded" } }] });
    };

    let refreshed = 0;
    registerBasaltCommand(mock.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
      onRefresh: () => { refreshed += 1; },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler!("unload demo/one", ctx.ctx);

    assert.deepEqual(requests, ["POST /v1/unload"],
      "the fresh configuration is kept as-is; no extra refresh request");
    assert.equal(state.results.get("demo")?.server.baseUrl, newServer.baseUrl,
      "the refreshed runtime result survives the stale-config cleanup");
    assert.ok(mock.providers.has("demo"), "the new provider is kept");
    assert.deepEqual(mock.unregistered, [], "nothing was unregistered");
    assert.ok(state.registeredProviders.has("demo"));
    assert.ok(newToken, "the new sync token was assigned");
    assert.equal(state.syncTokens?.get("demo"), newToken,
      "the new sync token is preserved, not deleted");
    assert.equal(state.syncTokenBaseUrls?.get("demo"), newServer.baseUrl);
    assert.equal(refreshed, 0, "onRefresh does not run when nothing was cleaned");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /Unloaded "demo\/one"/);
    assert.match(ctx.notifications[0]?.msg ?? "", /changed/);
  });

  it("preserves a pending new-configuration sync when a URL changes mid-unload", async () => {
    const { globalPath, projectPath } = createTempPaths();
    const oldServer: BasaltServerConfig = { name: "demo", baseUrl: "http://127.0.0.1:9000" };
    const newServer: BasaltServerConfig = { name: "demo", baseUrl: "http://127.0.0.1:9001" };
    fs.writeFileSync(globalPath, JSON.stringify({ servers: [oldServer] }));

    const mock = createMockPi();
    const state = createRuntimeState();

    // Initial sync of the old configuration registers provider/state/token.
    const initial = await syncServer(mock.api, oldServer, state, {
      env: {},
      fetchImpl: async (input) => new URL(String(input)).pathname === "/health"
        ? jsonResponse({ service: "basalt", status: "ok" })
        : jsonResponse({ data: [{ id: "one", status: { value: "loaded" } }] }),
    });
    assert.ok(initial.ok);

    // The new sync's /v1/models response is gated so the old unload always
    // finishes first, deterministically.
    let releaseSync!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSync = resolve; });
    let syncing: Promise<ServerSyncResult> | undefined;

    const fetchImpl: typeof fetch = async (input, init) => {
      const parsed = new URL(String(input));
      const method = init?.method ?? "GET";
      if (parsed.pathname === "/health") {
        return jsonResponse({ service: "basalt", status: "ok" });
      }
      if (parsed.pathname === "/v1/unload" && method === "POST") {
        // The configuration changes while the unload POST is in flight and a
        // new sync for the fresh configuration starts but is still pending.
        fs.writeFileSync(globalPath, JSON.stringify({ servers: [newServer] }));
        syncing = syncServer(mock.api, newServer, state, {
          env: {},
          fetchImpl: async (innerInput) => {
            if (new URL(String(innerInput)).pathname === "/health") {
              return jsonResponse({ service: "basalt", status: "ok" });
            }
            await gate;
            return jsonResponse({ data: [{ id: "one", status: { value: "unloaded" } }] });
          },
        });
        return jsonResponse({ service: "basalt", status: "unloaded", loaded: false });
      }
      return jsonResponse({ data: [{ id: "one", status: { value: "unloaded" } }] });
    };

    let refreshed = 0;
    registerBasaltCommand(mock.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
      onRefresh: () => { refreshed += 1; },
    });
    assert.ok(mock.commandHandler);

    const pendingToken = state.syncTokens?.get("demo");
    const ctx = createMockCtx();
    await mock.commandHandler!("unload demo/one", ctx.ctx);

    // The old unload finished while the new sync was still pending: the
    // pending token belongs to the fresh configuration and must survive.
    assert.ok(pendingToken);
    assert.notEqual(state.syncTokens?.get("demo"), pendingToken,
      "the pending sync replaced the old token before the unload finished");
    const freshToken = state.syncTokens?.get("demo");
    assert.ok(freshToken, "the pending new-config token was not deleted");
    assert.equal(state.syncTokenBaseUrls?.get("demo"), newServer.baseUrl);
    assert.equal(mock.providers.has("demo"), false, "the stale provider was cleaned");
    assert.equal(state.results.has("demo"), false, "the stale runtime result was cleaned");
    assert.ok(refreshed > 0, "onRefresh runs after the stale-state cleanup");
    assert.equal(ctx.notifications.length, 1);
    assert.match(ctx.notifications[0]?.msg ?? "", /changed/);

    // Release the gated sync: it completes against the preserved token and
    // registers the fresh configuration.
    releaseSync();
    const syncingPromise = syncing;
    assert.ok(syncingPromise, "the gated sync was started during the unload");
    const synced = await syncingPromise;
    assert.ok(synced.ok, "the pending new sync completed successfully");
    assert.equal(state.results.get("demo")?.server.baseUrl, newServer.baseUrl);
    assert.ok(mock.providers.has("demo"), "the new provider is registered");
    assert.ok(state.registeredProviders.has("demo"));
    assert.deepEqual(mock.unregistered, ["demo"],
      "only the stale provider cleanup unregistered, once");
    assert.equal(state.syncTokens?.get("demo"), freshToken,
      "the token identity is unchanged after the sync completed");
  });

  it("skips the unload refresh when the configuration cannot be loaded", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "demo", baseUrl: "http://127.0.0.1:8080" }],
    }));
    const { mock, requests } = runUnloadRace(
      globalPath,
      projectPath,
      () => {
        // Corrupt the config so loadConfig throws during the validation.
        fs.writeFileSync(globalPath, "{ not valid json");
      },
    );

    const ctx = createMockCtx();
    await mock.commandHandler!("unload demo/one", ctx.ctx);

    assert.deepEqual(requests, ["POST /v1/unload"],
      "an unreadable config never triggers the post-unload refresh");
    assert.equal(mock.providers.has("demo"), true, "state is left untouched");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    assert.match(ctx.notifications[0]?.msg ?? "", /Unloaded "demo\/one"/);
    assert.match(ctx.notifications[0]?.msg ?? "", /configuration could not be loaded/);
  });
});

describe("/basalt cancels load monitors when servers leave the configuration", () => {
  function recordingLifecycle() {
    const events: string[] = [];
    const lifecycle = {
      isRunning: () => false,
      load: () => Promise.resolve(),
      watch: () => {},
      cancel: () => {},
      cancelServer: (name: string) => {
        events.push(`cancelServer:${name}`);
      },
      cancelServersExcept: (names: ReadonlySet<string>) => {
        events.push(`except:${[...names].sort().join(",")}`);
      },
      stop: () => {},
    };
    return { lifecycle, events };
  }

  it("cancels server jobs on remove only after confirmation", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }));
    const { lifecycle, events } = recordingLifecycle();
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
      lifecycle,
    });
    assert.ok(mock.commandHandler);

    const cancelCtx = createMockCtx({ confirms: [false] });
    await mock.commandHandler("remove gpu", cancelCtx.ctx);
    assert.deepEqual(events, [], "a canceled removal leaves jobs running");

    const confirmCtx = createMockCtx({ confirms: [true] });
    await mock.commandHandler("remove gpu", confirmCtx.ctx);
    assert.deepEqual(events, ["cancelServer:gpu"]);
  });

  it("cancels server jobs when edit disables the server", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{
        name: "off",
        baseUrl: "https://old.example.com",
        api: "openai-completions",
        enabled: false,
      }],
    }));
    const { lifecycle, events } = recordingLifecycle();
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async () => jsonResponse({ data: [] }),
      lifecycle,
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      inputs: ["https://new.example.com", "", "65536"],
      selects: ["openai-responses", "No", "Yes", "ask — prompt before loading"],
    });
    await mock.commandHandler("edit off", ctx.ctx);
    assert.deepEqual(events, ["cancelServer:off"]);
  });

  it("cancels server jobs when edit repoints the server URL, not when it keeps it", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://old.example.com" }],
    }));
    const { lifecycle, events } = recordingLifecycle();
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async (input) => new URL(String(input)).pathname === "/health"
        ? jsonResponse({ service: "basalt", status: "ok" })
        : jsonResponse({
            data: [{ id: "qwen", status: { value: "loaded" }, context_length: 32768 }],
          }),
      lifecycle,
    });
    assert.ok(mock.commandHandler);

    const repointCtx = createMockCtx({
      mode: "tui",
      inputs: ["https://new.example.com", "", "65536"],
      selects: ["openai-completions", "Yes", "No", "ask — prompt before loading"],
    });
    await mock.commandHandler("edit gpu", repointCtx.ctx);
    assert.deepEqual(events, ["cancelServer:gpu"]);

    const keepCtx = createMockCtx({
      mode: "tui",
      inputs: ["", "", "32768"],
      selects: ["openai-completions", "Yes", "No", "ask — prompt before loading"],
    });
    await mock.commandHandler("edit gpu", keepCtx.ctx);
    assert.deepEqual(events, ["cancelServer:gpu"], "an unchanged URL keeps running jobs");
  });

  it("cancels jobs for missing, disabled and pruned servers on refresh", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [
        { name: "active", baseUrl: "https://active.example.com" },
        { name: "off", baseUrl: "https://off.example.com", enabled: false },
      ],
    }));
    const { lifecycle, events } = recordingLifecycle();
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async (input) => new URL(String(input)).pathname === "/health"
        ? jsonResponse({ service: "basalt", status: "ok" })
        : jsonResponse({
            data: [{ id: "qwen", status: { value: "loaded" }, context_length: 32768 }],
          }),
      lifecycle,
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh ghost", ctx.ctx);
    await mock.commandHandler("refresh off", ctx.ctx);
    await mock.commandHandler("refresh", ctx.ctx);
    assert.deepEqual(events, [
      "cancelServer:ghost",
      "cancelServer:off",
      "except:active",
    ]);
  });
});

describe("PI_CODING_AGENT_DIR propagation in add, edit, and remove", () => {
  it("uses PI_CODING_AGENT_DIR consistently for add (including duplicate detection with BASALT_URL), edit, and remove", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-basalt-agent-dir-"));
    try {
      const agentDir = path.join(dir, "custom-agent");
      const customGlobalPath = path.join(agentDir, "basalt.json");
      const customCacheDir = path.join(agentDir, "basalt-cache");
      const projectPath = path.join(dir, ".pi", "basalt.json");
      const injectedEnv = {
        PI_CODING_AGENT_DIR: agentDir,
        BASALT_URL: "https://env-fallback.example.com",
      };
      const mock = createMockPi();
      const state = createRuntimeState();
      state.saveModels = writeModelCache;
      state.removeModels = removeModelCache;
      registerBasaltCommand(mock.api, state, {
        projectPath,
        env: injectedEnv,
        fetchImpl: async () => jsonResponse({
          service: "basalt",
          status: "ok",
          api_key: false,
          data: [{ id: "qwen", status: { value: "loaded" }, context_length: 32768 }],
        }),
      });
      assert.ok(mock.commandHandler);

      const addCtx = createMockCtx({
        mode: "tui",
        inputs: ["gpu", "https://first.example.com"],
        selects: ["openai-completions"],
      });
      await mock.commandHandler("add", addCtx.ctx);
      assert.ok(fs.existsSync(customGlobalPath));
      let saved = JSON.parse(fs.readFileSync(customGlobalPath, "utf8"));
      assert.equal(saved.servers.length, 1);
      assert.equal(saved.servers[0].name, "gpu");
      assert.equal(saved.servers[0].baseUrl, "https://first.example.com");
      await new Promise<void>((resolve) => {
        const deadline = Date.now() + 2000;
        const poll = () => {
          if (fs.existsSync(customCacheDir) && fs.readdirSync(customCacheDir).length === 1) {
            resolve();
            return;
          }
          if (Date.now() > deadline) {
            resolve();
            return;
          }
          setTimeout(poll, 10);
        };
        poll();
      });
      assert.ok(fs.existsSync(customCacheDir));
      assert.equal(fs.readdirSync(customCacheDir).length, 1);
      assert.ok(await readModelCache(saved.servers[0], injectedEnv));

      const dupCtx = createMockCtx({
        mode: "tui",
        inputs: ["gpu"],
      });
      await mock.commandHandler("add", dupCtx.ctx);
      assert.ok(
        dupCtx.notifications.some(
          (n) => n.level === "error" && /Server "gpu" already exists\./.test(n.msg),
        ),
        `Expected duplicate-server error, got: ${JSON.stringify(dupCtx.notifications)}`,
      );
      saved = JSON.parse(fs.readFileSync(customGlobalPath, "utf8"));
      assert.equal(saved.servers[0].baseUrl, "https://first.example.com");

      const editCtx = createMockCtx({
        mode: "tui",
        inputs: ["https://edited.example.com", "", "32768"],
        selects: ["openai-completions", "Yes", "No", "ask — prompt before loading"],
      });
      await mock.commandHandler("edit gpu", editCtx.ctx);
      saved = JSON.parse(fs.readFileSync(customGlobalPath, "utf8"));
      assert.equal(saved.servers.length, 1);
      assert.equal(saved.servers[0].baseUrl, "https://edited.example.com");

      const removeCtx = createMockCtx({
        mode: "tui",
        confirms: [true],
      });
      await mock.commandHandler("remove gpu", removeCtx.ctx);
      saved = JSON.parse(fs.readFileSync(customGlobalPath, "utf8"));
      assert.deepEqual(saved.servers, []);
      await new Promise<void>((resolve) => {
        const deadline = Date.now() + 2000;
        const poll = () => {
          if (fs.readdirSync(customCacheDir).length === 0 || Date.now() > deadline) {
            resolve();
            return;
          }
          setTimeout(poll, 10);
        };
        poll();
      });
      assert.equal(fs.readdirSync(customCacheDir).length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports the PI_CODING_AGENT_DIR global config path in /basalt doctor and project-only errors", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-basalt-doctor-dir-"));
    try {
      const agentDir = path.join(dir, "custom-agent");
      const customGlobalPath = path.join(agentDir, "basalt.json");
      const projectPath = path.join(dir, ".pi", "basalt.json");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.mkdirSync(path.dirname(projectPath), { recursive: true });
      fs.writeFileSync(
        customGlobalPath,
        JSON.stringify({ servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }] }),
      );
      fs.writeFileSync(
        projectPath,
        JSON.stringify({ servers: [{ name: "proj", baseUrl: "https://proj.example.com" }] }),
      );
      const mock = createMockPi();
      registerBasaltCommand(mock.api, createRuntimeState(), {
        projectPath,
        env: { PI_CODING_AGENT_DIR: agentDir },
        fetchImpl: async () => jsonResponse({
          service: "basalt",
          status: "ok",
          data: [{ id: "qwen", status: { value: "loaded" }, context_length: 32768 }],
        }),
      });
      assert.ok(mock.commandHandler);

      const doctorCtx = createMockCtx({ mode: "rpc" });
      await mock.commandHandler("doctor", doctorCtx.ctx);
      assert.ok(
        doctorCtx.notifications.some((n) => n.msg.includes(customGlobalPath) && n.msg.includes("found")),
        `Expected doctor output to include found ${customGlobalPath}, got: ${JSON.stringify(doctorCtx.notifications)}`,
      );

      const editCtx = createMockCtx({ mode: "tui" });
      await mock.commandHandler("edit proj", editCtx.ctx);
      assert.ok(
        editCtx.notifications.some((n) => n.level === "error" && n.msg.includes(`move it to ${customGlobalPath}.`)),
        `Expected project-only error to mention ${customGlobalPath}, got: ${JSON.stringify(editCtx.notifications)}`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses interactive /basalt add and /basalt edit when hasUI is false", async () => {
    const { globalPath, projectPath } = createTempPaths();
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
    });
    assert.ok(mock.commandHandler);

    for (const mode of ["tui", undefined] as const) {
      const addCtx = createMockCtx({ mode });
      addCtx.ctx.hasUI = false;
      await mock.commandHandler("add", addCtx.ctx);
      assert.equal(addCtx.notifications[0]?.level, "error");
      assert.match(addCtx.notifications[0]?.msg ?? "", /requires TUI mode/);

      const editCtx = createMockCtx({ mode });
      editCtx.ctx.hasUI = false;
      await mock.commandHandler("edit gpu", editCtx.ctx);
      assert.equal(editCtx.notifications[0]?.level, "error");
      assert.match(editCtx.notifications[0]?.msg ?? "", /requires TUI mode/);
    }
  });
});
