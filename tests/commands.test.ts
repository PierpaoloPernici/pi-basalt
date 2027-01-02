import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { formatServerList, registerBasaltCommand } from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { createRuntimeState, syncServer } from "../src/sync.ts";
import type {
  BasaltRuntimeState,
  BasaltServerConfig,
  PiModelRegistry,
  ServerSyncResult,
} from "../src/types.ts";
import { formatModelPickerRow } from "../src/ui.ts";
import { makeBasaltModel } from "./helpers/basalt-model.ts";
import {
  cleanupTempDirs,
  createMockCtx,
  createMockPi,
  createTempPaths,
  jsonResponse,
  makeModel,
} from "./helpers/commands-harness.ts";

afterEach(cleanupTempDirs);

describe("formatServerList", () => {
  it("returns helpful guidance when no servers are configured", () => {
    const state = createRuntimeState();
    const out = formatServerList(state);
    assert.match(out, /No Basalt servers configured/i);
    assert.match(out, /\/basalt add/);
    assert.match(out, /BASALT_URL/);
  });

  it("formats loaded, unloaded, asleep, video, reasoning, adapter, failed, and starting models without leaking api keys", () => {
    const state: BasaltRuntimeState = createRuntimeState();
    const secret = "sk-do-not-leak-123456";
    const result: ServerSyncResult = {
      server: {
        name: "local",
        baseUrl: "http://127.0.0.1:8080",
        apiKey: secret,
        api: "openai-completions",
      },
      ok: true,
      latencyMs: 14,
      models: [
        makeModel({
          id: "qwen3-vl",
          hasImage: true,
          hasVideo: true,
          supportedEfforts: ["xhigh", "high", "medium", "low", "none"],
          status: "loaded",
          raw: makeBasaltModel({ id: "qwen3-vl", running: 2, queued: 1 }),
          config: {
            id: "qwen3-vl",
            name: "qwen3-vl",
            type: "chat",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 262144,
            maxTokens: 32768,
          },
        }),
        makeModel({
          id: "lora-adapter",
          status: "unloaded",
          parent: "qwen3-vl",
          config: {
            id: "lora-adapter",
            name: "lora-adapter",
            type: "chat",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 16384,
            maxTokens: 8192,
          },
        }),
        makeModel({
          id: "sleepy-model",
          status: "loaded",
          asleep: true,
        }),
        makeModel({
          id: "booting-model",
          status: "starting",
        }),
      ],
      skippedFailed: [
        makeBasaltModel({ id: "broken-model", state: "failed", stateRaw: "failed", stateError: "OOM" }),
      ],
      hasStarting: true,
      registeredCount: 4,
      syncedAt: Date.now(),
    };

    state.results.set("local", result);
    const out = formatServerList(state);

    assert.equal(out.includes(secret), false);
    assert.match(out, /\[local\] http:\/\/127\.0\.0\.1:8080/);
    assert.match(out, /ok/);
    assert.match(out, /14ms/);
    assert.match(out, /api=openai-completions/);

    assert.match(out, /● qwen3-vl/);
    assert.match(out, /256K\/32K/);
    assert.match(out, /text,img,vid/);
    assert.match(out, /text,img,vid \(off\)/);
    assert.match(out, /efforts=\[xh·h·m·l·off\]/);
    assert.match(out, /run=2 queue=1/);

    assert.match(out, /○ lora-adapter/);
    assert.match(out, /16K\/8K/);
    assert.match(out, /unloaded/);
    assert.match(out, /no-reasoning/);
    assert.match(out, /parent=qwen3-vl/);

    assert.match(out, /☾ sleepy-model/);
    assert.match(out, /asleep/);

    assert.match(out, /◐ booting-model/);
    assert.match(out, /starting/);

    assert.match(out, /✕ broken-model \(OOM\)/);
    assert.match(out, /\/basalt refresh/);
  });
});

describe("registerBasaltCommand", () => {
  it("wires getArgumentCompletions for subcommands, sorted load/info models, and remove servers", () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(
      globalPath,
      JSON.stringify({
        servers: [
          { name: "remote", baseUrl: "https://remote.example.com" },
        ],
      }),
      "utf8",
    );

    const state = createRuntimeState();
    const server = { name: "local", baseUrl: "http://127.0.0.1:8080" };
    state.results.set("local", {
      server,
      ok: true,
      latencyMs: 5,
      models: [
        makeModel({ id: "already-loaded", status: "loaded" }),
        makeModel({ id: "cold-model", status: "unloaded" }),
      ],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 2,
      syncedAt: Date.now(),
    });

    const mockPi = createMockPi();
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
    });

    assert.ok(mockPi.getArgumentCompletions);

    const subCompletions = mockPi.getArgumentCompletions("");
    assert.ok(subCompletions.some((c) => c.value === "use"));
    assert.ok(subCompletions.some((c) => c.value === "edit"));
    assert.ok(subCompletions.some((c) => c.value === "load"));
    assert.ok(subCompletions.some((c) => c.value === "unload"));
    assert.ok(subCompletions.some((c) => c.value === "sleep"));
    assert.ok(subCompletions.some((c) => c.value === "wake"));
    assert.ok(subCompletions.some((c) => c.value === "info"));

    const loadCompletions = mockPi.getArgumentCompletions("load ");
    assert.deepEqual(
      loadCompletions.map((c) => c.value),
      ["load local/cold-model", "load local/already-loaded"],
    );

    const infoCompletions = mockPi.getArgumentCompletions("info ");
    assert.deepEqual(
      infoCompletions.map((c) => c.value),
      ["info local/already-loaded", "info local/cold-model"],
    );

    // remove mirrors handleRemove: only servers defined in the global config
    // are removable, so the state-only "local" entry is not suggested.
    const removeCompletions = mockPi.getArgumentCompletions("remove ");
    assert.deepEqual(
      removeCompletions.map((c) => c.value).sort(),
      ["remove remote"],
    );
  });

  it("handles list and status subcommands", async () => {
    const mockPi = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mockPi.api, state);
    assert.ok(mockPi.commandHandler);

    const listCtx = createMockCtx();
    await mockPi.commandHandler("list", listCtx.ctx);
    assert.equal(listCtx.notifications.length, 1);
    assert.equal(listCtx.notifications[0]?.level, "info");
    assert.match(
      listCtx.notifications[0]?.msg ?? "",
      /No Basalt servers configured/i,
    );

    const statusCtx = createMockCtx();
    await mockPi.commandHandler("status", statusCtx.ctx);
    assert.equal(statusCtx.notifications.length, 1);
    assert.equal(statusCtx.notifications[0]?.level, "info");
    assert.equal(statusCtx.notifications[0]?.msg, listCtx.notifications[0]?.msg);
  });

  it("handles /basalt use with registry.find and fallback when setModel/modelRegistry is absent", async () => {
    const state = createRuntimeState();
    state.results.set("local", {
      server: { name: "local", baseUrl: "http://127.0.0.1:8080" },
      ok: true,
      latencyMs: 5,
      models: [
        makeModel({ id: "qwen3-8b", status: "loaded" }),
        makeModel({ id: "cold-70b", status: "unloaded" }),
      ],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 2,
      syncedAt: Date.now(),
    });

    const loadedObj = { provider: "local", id: "qwen3-8b" };
    const unloadedObj = { provider: "local", id: "cold-70b" };
    const modelRegistry: PiModelRegistry = {
      find(provider, id) {
        if (provider === "local" && id === "qwen3-8b") return loadedObj;
        if (provider === "local" && id === "cold-70b") return unloadedObj;
        return undefined;
      },
    };

    const mockPi = createMockPi({ withSetModel: true, setModelResult: true });
    registerBasaltCommand(mockPi.api, state);
    assert.ok(mockPi.commandHandler);

    const ctxLoaded = createMockCtx({ modelRegistry });
    await mockPi.commandHandler("use local/qwen3-8b", ctxLoaded.ctx);
    assert.deepEqual(mockPi.setModelCalls, [loadedObj]);
    assert.equal(ctxLoaded.notifications[0]?.level, "info");
    assert.ok(ctxLoaded.notifications[0]?.msg?.endsWith("Switched to local/qwen3-8b."));

    const ctxUnloaded = createMockCtx({ modelRegistry });
    await mockPi.commandHandler("use local/cold-70b", ctxUnloaded.ctx);
    assert.deepEqual(mockPi.setModelCalls, [loadedObj, unloadedObj]);
    assert.equal(ctxUnloaded.notifications[0]?.level, "info");
    assert.ok(ctxUnloaded.notifications[0]?.msg?.endsWith("Switched to local/cold-70b."));

    const fallbackPi = createMockPi({ withSetModel: false });
    registerBasaltCommand(fallbackPi.api, state);
    assert.ok(fallbackPi.commandHandler);

    const ctxNoSetModel = createMockCtx({ modelRegistry });
    await fallbackPi.commandHandler("use local/qwen3-8b", ctxNoSetModel.ctx);
    assert.equal(ctxNoSetModel.notifications[0]?.level, "info");
    assert.ok(ctxNoSetModel.notifications[0]?.msg?.endsWith('Select "local/qwen3-8b" via /model.'));

    const ctxNoRegistry = createMockCtx();
    await mockPi.commandHandler("use local/qwen3-8b", ctxNoRegistry.ctx);
    assert.equal(ctxNoRegistry.notifications[0]?.level, "info");
    assert.ok(ctxNoRegistry.notifications[0]?.msg?.endsWith('Select "local/qwen3-8b" via /model.'));
  });

  it("keeps server actions accessible without models and supports returning to the main menu", async () => {
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState());
    const menu = createMockCtx({ selects: ["Manage servers", "Back", "Server status"] });
    await mock.commandHandler!("", menu.ctx);
    const [main, servers, returned] = menu.selectPrompts;
    assert.match(main.prompt, /Basalt · No servers configured/);
    assert.deepEqual(main.options, [
      "Refresh models",
      "Server status",
      "Ping servers",
      "Manage servers",
      "Run doctor",
    ]);
    assert.deepEqual(servers.options, [
      "Add server",
      "Edit server",
      "Enable/Disable server",
      "Remove server",
      "Back",
    ]);
    assert.deepEqual(main, returned);
    assert.match(menu.notifications[0].msg, /No Basalt servers/);
  });

  it("orders the TUI menu with model actions first and diagnostics last", async () => {
    const state = createRuntimeState();
    state.results.set("local", {
      server: { name: "local", baseUrl: "http://127.0.0.1:8080" },
      ok: true,
      latencyMs: 5,
      models: [makeModel({ id: "qwen3-8b", status: "loaded" })],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    });
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state);
    const menu = createMockCtx();
    await mock.commandHandler!("", menu.ctx);
    const [main] = menu.selectPrompts;
    assert.deepEqual(main.options, [
      "Browse models",
      "Load model",
      "Unload model",
      "Refresh models",
      "Server status",
      "Ping servers",
      "Manage servers",
      "Run doctor",
    ]);
    assert.match(main.prompt, /Basalt · local · 1\/1 models ready/);
  });

  it("runs Browse models interactive flow: Inspect details -> Load model -> Use this model", async () => {
    const { globalPath, projectPath } = createTempPaths();
    let modelStatus = "unloaded";
    const coldModel = makeModel({ id: "qwen3-8b", status: "unloaded" });
    const loadedModel = makeModel({ id: "qwen3-8b", status: "loaded" });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const parsed = new URL(url);
      if (parsed.pathname === "/health") {
        return jsonResponse({ service: "basalt", status: "ok" });
      }
      if (parsed.pathname === "/metrics") {
        return jsonResponse({
          live: { tok_s: 12.3, slots: { total: 2, active: 0, queue_depth: 0 } },
        });
      }
      if (parsed.pathname === "/v1/load" && init?.method === "POST") {
        modelStatus = "loaded";
        return jsonResponse({ service: "basalt", status: "loaded", loaded: true });
      }
      if (parsed.pathname === "/v1/models") {
        return jsonResponse({
          object: "list",
          data: [
            {
              id: "qwen3-8b",
              status: { value: modelStatus },
              context_length: 32768,
            },
          ],
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    };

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
      models: [coldModel],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    });

    const piModelObj = { provider: "local", id: "qwen3-8b" };
    const modelRegistry: PiModelRegistry = {
      getAll() {
        return [piModelObj];
      },
    };

    const mockPi = createMockPi({ withSetModel: true, setModelResult: true });
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
    });
    assert.ok(mockPi.commandHandler);

    const coldRow = formatModelPickerRow("local", coldModel);
    const loadedRow = formatModelPickerRow("local", loadedModel);

    const ctx = createMockCtx({
      mode: "tui",
      modelRegistry,
      selects: [
        "Browse models",
        coldRow,
        "Inspect details",
        coldRow,
        "Load model",
        "Browse models",
        loadedRow,
        "Use this model",
      ],
    });

    await mockPi.commandHandler("", ctx.ctx);

    assert.match(ctx.selectPrompts[0].prompt, /Basalt · local · 0\/1 models ready/);
    assert.equal(mockPi.setModelCalls.length, 0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await mockPi.commandHandler("", ctx.ctx);
    assert.deepEqual(mockPi.setModelCalls, [piModelObj]);
    assert.equal(state.results.get("local")?.models[0]?.status, "loaded");

    const browse = createMockCtx({ selects: ["Browse models"] });
    browse.ctx.model = { provider: "local", id: "qwen3-8b" };
    await mockPi.commandHandler("", browse.ctx);
    assert.match(browse.selectPrompts[0].prompt, /1\/1 models ready/);
    assert.ok(browse.selectPrompts[1].options.includes(`${loadedRow}  · current`));

    const messages = ctx.notifications.map((n) => n.msg);
    assert.ok(messages.some((m) => /Basalt: qwen3-8b\n/.test(m) && /Status/.test(m)));
    assert.ok(messages.some((m) => /Metrics\s+slots 0\/2 · 12\.3 tok\/s/.test(m)));
    assert.ok(messages.some((m) => m.includes('Loaded "local/qwen3-8b"')));
    assert.ok(messages.some((m) => m.includes("Switched to local/qwen3-8b.")));
  });

  it("distinguishes sync errors and announces connectivity recovery once", async () => {
    const paths = createTempPaths();
    const server = { name: "gpu", baseUrl: "http://127.0.0.1:8080", timeoutMs: 1200 };
    fs.writeFileSync(paths.globalPath, JSON.stringify({ servers: [server] }));
    const mock = createMockPi();
    const ctx = createMockCtx();
    let mode = "network";
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      fetchImpl: async (input) => {
        if (mode === "network") throw new TypeError("fetch failed");
        if (mode === "timeout") throw new DOMException("timeout", "TimeoutError");
        if (mode === "auth") return jsonResponse({}, 401);
        if (new URL(String(input)).pathname === "/health") {
          return jsonResponse({ service: "basalt", status: "ok" });
        }
        return jsonResponse({ data: [{ id: "a" }, { id: "b" }] });
      },
    });
    async function refresh(next: string) {
      mode = next;
      await mock.commandHandler!("refresh", ctx.ctx);
      const note = ctx.notifications.at(-1)!;
      assert.equal(note.level, next === "ok" ? "info" : "warning");
      return note.msg;
    }
    assert.match(await refresh("network"), /gpu is unreachable \(127.0.0.1:8080\). Run \/basalt refresh/);
    assert.match(await refresh("ok"), /gpu is back online. 2 models available/);
    assert.doesNotMatch(await refresh("ok"), /back online/);
    // basalt-typescript-sdk classifies a TimeoutError thrown directly by fetch
    // as a network error unless its own deadline timer aborted the request.
    assert.match(await refresh("timeout"), /gpu is unreachable \(127\.0\.0\.1:8080\)\. Run \/basalt refresh/);
    assert.match(await refresh("ok"), /back online/);
    assert.match(await refresh("auth"), /authentication failed. Check the API key/);
    assert.doesNotMatch(await refresh("ok"), /back online/);
  });

  it("handles refresh subcommand and registers discovered models", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(
      globalPath,
      JSON.stringify({
        servers: [
          {
            name: "local",
            baseUrl: "http://127.0.0.1:8080",
            api: "openai-completions",
          },
        ],
      }),
      "utf8",
    );

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/models")) {
        return jsonResponse({
          object: "list",
          data: [
            {
              id: "qwen3-8b",
              status: { value: "loaded" },
              context_length: 65536,
              architecture: { input_modalities: ["text"] },
              reasoning: { supported_efforts: ["high", "none"] },
            },
          ],
        });
      }
      return jsonResponse({ service: "basalt", status: "ok" });
    };

    const mockPi = createMockPi();
    const state = createRuntimeState();
    let refreshed = false;
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
      onRefresh: () => { refreshed = true; },
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx();
    await mockPi.commandHandler("refresh", ctx.ctx);

    assert.equal(refreshed, true);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /local: 1 model available/);
    assert.ok(mockPi.providers.has("local"));
  });

  it("runs interactive /basalt add wizard, detects api_key requirement, validates, saves config, and registers provider", async () => {
    const { globalPath, projectPath } = createTempPaths();
    const secret = "super-secret-token-xyz";
    const seenAuthHeaders: (string | null)[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const parsed = new URL(url);
      if (parsed.pathname === "/health") {
        return jsonResponse({ status: "ok", service: "basalt", api_key: true });
      }
      if (parsed.pathname === "/v1/models") {
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(headers.get("authorization"));
        return jsonResponse({
          object: "list",
          data: [
            {
              id: "llama-70b",
              status: { value: "loaded" },
              context_length: 131072,
              architecture: { input_modalities: ["text"] },
            },
          ],
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    };

    const mockPi = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: { GPU_API_KEY: secret },
      fetchImpl,
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      inputs: ["gpu", "https://gpu.example.com/v1/", "$GPU_API_KEY"],
      selects: ["openai-completions"],
    });
    await mockPi.commandHandler("add", ctx.ctx);

    assert.ok(
      ctx.inputPrompts.some((p) => /required/i.test(p)),
      "API key prompt should indicate server requires a key",
    );
    assert.equal(seenAuthHeaders[0], `Bearer ${secret}`);
    assert.ok(mockPi.providers.has("gpu"));

    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: { name: string; baseUrl: string; apiKey?: string; api?: string }[];
    };
    assert.equal(saved.servers.length, 1);
    assert.equal(saved.servers[0]?.name, "gpu");
    assert.equal(saved.servers[0]?.baseUrl, "https://gpu.example.com");
    assert.equal(saved.servers[0]?.apiKey, "$GPU_API_KEY");
    assert.equal(saved.servers[0]?.api, "openai-completions");

    const allMsgs = ctx.notifications.map((n) => n.msg).join("\n");
    assert.equal(allMsgs.includes(secret), false);
    assert.match(allMsgs, /Added Basalt server "gpu"/);
  });

  it("removes the previous provider only when a failed edit is confirmed", async () => {
    const paths = createTempPaths();
    const server = { name: "gpu", baseUrl: "https://old.example.com" };
    fs.writeFileSync(paths.globalPath, JSON.stringify({ servers: [server] }));
    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      fetchImpl: async (url) => {
        if (!String(url).startsWith(server.baseUrl)) return jsonResponse({}, 503);
        if (new URL(String(url)).pathname === "/health") {
          return jsonResponse({ service: "basalt", status: "ok" });
        }
        return jsonResponse({ data: [{ id: "qwen" }] });
      },
    });
    assert.ok(mock.commandHandler);
    await mock.commandHandler("refresh", createMockCtx({ mode: "tui" }).ctx);
    assert.ok(mock.providers.has("gpu"));
    for (const save of [false, true]) {
      const edit = createMockCtx({
        mode: "tui",
        inputs: ["https://new.example.com", "", "65536"],
        selects: ["openai-responses", "No", "Yes", "ask — prompt before loading"],
        confirms: [save],
      });
      await mock.commandHandler("edit gpu", edit.ctx);
      assert.equal(edit.confirmPrompts.length, 1);
      assert.equal(mock.providers.has("gpu"), !save);
      assert.equal(state.results.get("gpu")?.ok, !save);
    }
  });

  it("handles /basalt edit keeping literal key without exposing default, and clearing key with '-'", async () => {
    const { globalPath, projectPath } = createTempPaths();
    const literalSecret = "sk-literal-secret-999";
    fs.writeFileSync(
      globalPath,
      JSON.stringify({
        servers: [
          {
            name: "gpu",
            baseUrl: "https://old.example.com",
            apiKey: literalSecret,
            api: "openai-completions",
            maxTokensCap: 32768,
            includeUnloaded: true,
            includeVideoModality: false,
          },
        ],
      }),
      "utf8",
    );

    const seenAuthHeaders: (string | null)[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/health")) {
        return jsonResponse({ service: "basalt", status: "ok" });
      }
      if (url.endsWith("/v1/models")) {
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(headers.get("authorization"));
        return jsonResponse({
          object: "list",
          data: [{ id: "qwen3", status: { value: "loaded" }, context_length: 65536 }],
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    };

    const mockPi = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
    });
    assert.ok(mockPi.commandHandler);

    // First edit: keep literal key by entering blank, update other fields.
    const keepCtx = createMockCtx({
      mode: "tui",
      inputs: ["https://new.example.com/v1", "", "65536"],
      selects: ["openai-responses", "No", "Yes", "ask — prompt before loading"],
    });
    await mockPi.commandHandler("edit gpu", keepCtx.ctx);

    const keyCall = keepCtx.inputCalls.find((c) => /API key/i.test(c.prompt));
    assert.ok(keyCall);
    assert.equal(keyCall.defaultValue, "");
    assert.equal(seenAuthHeaders[0], `Bearer ${literalSecret}`);

    const afterKeep = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: {
        name: string;
        baseUrl: string;
        apiKey?: string;
        api?: string;
        maxTokensCap?: number;
        includeUnloaded?: boolean;
        includeVideoModality?: boolean;
      }[];
    };
    assert.equal(afterKeep.servers[0]?.baseUrl, "https://new.example.com");
    assert.equal(afterKeep.servers[0]?.apiKey, literalSecret);
    assert.equal(afterKeep.servers[0]?.api, "openai-responses");
    assert.equal(afterKeep.servers[0]?.maxTokensCap, 65536);
    assert.equal(afterKeep.servers[0]?.includeUnloaded, false);
    assert.equal(afterKeep.servers[0]?.includeVideoModality, true);

    const keepMsgs = keepCtx.notifications.map((n) => n.msg).join("\n");
    assert.equal(keepMsgs.includes(literalSecret), false);
    assert.match(keepMsgs, /Updated Basalt server "gpu"/);

    // Second edit: clear literal key with "-".
    const clearCtx = createMockCtx({
      mode: "tui",
      inputs: ["https://new.example.com", "-", "16384"],
      selects: ["anthropic-messages", "Yes", "No", "ask — prompt before loading"],
    });
    await mockPi.commandHandler("edit gpu", clearCtx.ctx);

    const afterClear = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: Record<string, unknown>[];
    };
    assert.equal("apiKey" in (afterClear.servers[0] ?? {}), false);
    assert.equal(afterClear.servers[0]?.api, "anthropic-messages");
    assert.equal(afterClear.servers[0]?.maxTokensCap, 16384);
    assert.equal(afterClear.servers[0]?.includeUnloaded, true);
    assert.equal(afterClear.servers[0]?.includeVideoModality, false);
    assert.equal(seenAuthHeaders[1], null);
  });

  it("treats malformed dollar-prefixed keys as literal and never echoes them in edit prompts or errors", async () => {
    const { globalPath, projectPath } = createTempPaths();
    // Synthetic values only; "$bad key" is NOT a valid secret reference,
    // so it must never be shown back in prompts and must be scrubbed.
    const malformedDollarKey = "$bad key";
    fs.writeFileSync(
      globalPath,
      JSON.stringify({
        servers: [
          {
            name: "malformed",
            baseUrl: "https://malformed.example.com",
            apiKey: malformedDollarKey,
            api: "openai-completions",
          },
        ],
      }),
      "utf8",
    );

    const fetchImpl: typeof fetch = async () => {
      // Fail validation with an error message that echoes the key, to prove
      // scrubbing catches malformed dollar-prefixed literal keys too.
      throw new Error(`auth failed for ${malformedDollarKey}`);
    };

    const mockPi = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mockPi.api, state, { globalPath, projectPath, env: {}, fetchImpl });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      // Keep URL, keep key (blank), keep max tokens, then decline to save the failed edit.
      inputs: ["", "", ""],
      selects: ["openai-completions", "No", "No", "ask — prompt before loading"],
      confirms: [false],
    });
    await mockPi.commandHandler("edit malformed", ctx.ctx);

    const keyCall = ctx.inputCalls.find((c) => /API key/i.test(c.prompt));
    assert.ok(keyCall);
    assert.equal(keyCall.defaultValue, "");
    assert.ok(!keyCall.prompt.includes(malformedDollarKey));

    const allMsgs = ctx.notifications.map((n) => n.msg).join("\n");
    assert.equal(allMsgs.includes(malformedDollarKey), false);
    assert.equal(ctx.confirmPrompts.length, 1);
    assert.equal(ctx.confirmPrompts[0]?.includes(malformedDollarKey), false);
    assert.match(allMsgs, /Canceled updating "malformed"/);

    // The stored config must still hold the malformed key (unchanged by this edit).
    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: { apiKey?: string }[];
    };
    assert.equal(saved.servers[0]?.apiKey, malformedDollarKey);
  });

  it("handles /basalt edit keeping existing URL, $ENV_VAR apiKey, and maxTokensCap when pressing Enter", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(
      globalPath,
      JSON.stringify({
        servers: [
          {
            name: "holodeck",
            baseUrl: "https://holodeck.local:8080",
            apiKey: "$HOLODECK_KEY",
            api: "openai-completions",
            maxTokensCap: 65536,
            includeUnloaded: true,
            includeVideoModality: false,
          },
        ],
      }),
      "utf8",
    );

    const seenAuthHeaders: (string | null)[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/health")) {
        return jsonResponse({ service: "basalt", status: "ok" });
      }
      if (url.endsWith("/v1/models")) {
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(headers.get("authorization"));
        return jsonResponse({
          object: "list",
          data: [{ id: "qwen4", status: { value: "loaded" }, context_length: 131072 }],
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    };

    const mockPi = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: { HOLODECK_KEY: "env-token-abc" },
      fetchImpl,
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      inputs: ["", "", ""],
      selects: ["openai-completions", "Yes", "No", "ask — prompt before loading"],
    });
    await mockPi.commandHandler("edit holodeck", ctx.ctx);

    assert.equal(seenAuthHeaders[0], "Bearer env-token-abc");
    assert.ok(
      ctx.inputCalls[0]?.prompt.includes("Enter to keep: https://holodeck.local:8080"),
    );
    assert.ok(
      ctx.inputCalls[1]?.prompt.includes("Enter to keep $HOLODECK_KEY"),
    );
    assert.ok(ctx.inputCalls[2]?.prompt.includes("Enter to keep: 65536"));

    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: {
        name: string;
        baseUrl: string;
        apiKey?: string;
        api?: string;
        maxTokensCap?: number;
        includeUnloaded?: boolean;
        includeVideoModality?: boolean;
      }[];
    };
    assert.equal(saved.servers[0]?.baseUrl, "https://holodeck.local:8080");
    assert.equal(saved.servers[0]?.apiKey, "$HOLODECK_KEY");
    assert.equal(saved.servers[0]?.api, "openai-completions");
    assert.equal(saved.servers[0]?.maxTokensCap, 65536);
    assert.equal(saved.servers[0]?.includeUnloaded, true);
    assert.equal(saved.servers[0]?.includeVideoModality, false);
    assert.match(ctx.notifications[0]?.msg ?? "", /Updated Basalt server "holodeck"/);
  });

  it("edits a disabled server without syncing, cleans stale state, and preserves enabled: false", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(
      globalPath,
      JSON.stringify({
        servers: [
          {
            name: "off",
            baseUrl: "https://old.example.com",
            api: "openai-completions",
            enabled: false,
          },
        ],
      }),
      "utf8",
    );

    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return jsonResponse({ data: [{ id: "qwen" }] });
    };

    const mockPi = createMockPi();
    const state = createRuntimeState();
    state.syncTokens = new Map([["off", Symbol("old")]]);
    state.syncTokenBaseUrls = new Map([["off", "https://old.example.com"]]);
    state.results.set("off", {
      server: { name: "off", baseUrl: "https://old.example.com" },
      ok: true,
      latencyMs: 5,
      models: [makeModel({ id: "qwen" })],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    });
    state.registeredProviders.add("off");
    state.providerSignatures = new Map([["off", "sig-old"]]);
    mockPi.providers.set("off", { baseUrl: "https://old.example.com" });

    let refreshed = 0;
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
      onRefresh: () => { refreshed += 1; },
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      inputs: ["https://new.example.com", "", "65536"],
      selects: ["openai-responses", "No", "Yes", "ask — prompt before loading"],
    });
    await mockPi.commandHandler("edit off", ctx.ctx);

    assert.equal(fetchCalls, 0);
    assert.deepEqual(mockPi.unregistered, ["off"]);
    assert.equal(mockPi.providers.has("off"), false);
    assert.equal(state.registeredProviders.has("off"), false);
    assert.equal(state.providerSignatures?.has("off"), false);
    assert.equal(state.results.has("off"), false);
    assert.equal(state.syncTokens?.has("off"), false);
    assert.equal(state.syncTokenBaseUrls?.has("off"), false);
    assert.equal(refreshed, 1);

    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: {
        name: string;
        baseUrl: string;
        api?: string;
        maxTokensCap?: number;
        includeUnloaded?: boolean;
        includeVideoModality?: boolean;
        enabled?: boolean;
      }[];
    };
    assert.equal(saved.servers[0]?.baseUrl, "https://new.example.com");
    assert.equal(saved.servers[0]?.api, "openai-responses");
    assert.equal(saved.servers[0]?.maxTokensCap, 65536);
    assert.equal(saved.servers[0]?.includeUnloaded, false);
    assert.equal(saved.servers[0]?.includeVideoModality, true);
    assert.equal(saved.servers[0]?.enabled, false);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(
      ctx.notifications[0]?.msg ?? "",
      /Updated disabled Basalt server "off" \(https:\/\/new\.example\.com\)\. Enable it to sync models\./,
    );
  });

  it("persists only global fields while syncing with project overrides during /basalt edit", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(
      globalPath,
      JSON.stringify({
        servers: [
          {
            name: "gpu",
            baseUrl: "https://gpu.example.com",
            api: "openai-completions",
            maxTokensCap: 32768,
          },
        ],
      }),
      "utf8",
    );
    fs.writeFileSync(
      projectPath,
      JSON.stringify({
        servers: [
          {
            name: "gpu",
            loadOnSelect: "always",
            timeoutMs: 9000,
            modelOverrides: {
              qwen3: { contextWindow: 131072 },
            },
          },
        ],
      }),
      "utf8",
    );

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/health")) {
        return jsonResponse({ service: "basalt", status: "ok" });
      }
      if (url.endsWith("/v1/models")) {
        return jsonResponse({
          data: [
            { id: "qwen3", status: { value: "loaded" }, context_length: 32768 },
          ],
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    };

    const mockPi = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      inputs: ["https://gpu-updated.example.com", "", "65536"],
      selects: ["openai-responses", "Yes", "No", "ask — prompt before loading"],
    });
    await mockPi.commandHandler("edit gpu", ctx.ctx);

    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: Record<string, unknown>[];
    };
    const savedGlobal = saved.servers[0];
    assert.ok(savedGlobal);
    assert.equal(savedGlobal.baseUrl, "https://gpu-updated.example.com");
    assert.equal(savedGlobal.api, "openai-responses");
    assert.equal(savedGlobal.maxTokensCap, 65536);
    assert.equal("modelOverrides" in savedGlobal, false);
    assert.equal(savedGlobal.loadOnSelect, "ask");
    assert.equal("timeoutMs" in savedGlobal, false);

    const syncedServer = state.results.get("gpu")?.server;
    assert.ok(syncedServer);
    assert.equal(syncedServer.baseUrl, "https://gpu-updated.example.com");
    assert.equal(syncedServer.loadOnSelect, "always");
    assert.equal(syncedServer.timeoutMs, 9000);
    assert.deepEqual(syncedServer.modelOverrides, {
      qwen3: { contextWindow: 131072 },
    });

    const registeredModel = mockPi.providers.get("gpu")?.models?.[0];
    assert.equal(registeredModel?.contextWindow, 131072);
    assert.match(ctx.notifications.at(-1)?.msg ?? "", /Updated Basalt server "gpu"/);
  });

  it("updates loadOnSelect from the edit wizard and orders the current mode first", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(
      globalPath,
      JSON.stringify({
        servers: [{ name: "gpu", baseUrl: "https://gpu.example.com", loadOnSelect: "lazy" }],
      }),
      "utf8",
    );
    const mockPi = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async (input) => new URL(String(input)).pathname === "/health"
        ? jsonResponse({ service: "basalt", status: "ok" })
        : jsonResponse({ data: [{ id: "qwen" }] }),
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      inputs: ["", "", ""],
      selects: ["openai-completions", "Yes", "No", "always — load in background"],
    });
    await mockPi.commandHandler("edit gpu", ctx.ctx);

    const loadPrompt = ctx.selectPrompts.find((p) => p.prompt === "Load model on select");
    assert.deepEqual(loadPrompt?.options, [
      "lazy — load on first message",
      "ask — prompt before loading",
      "always — load in background",
    ]);
    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: { loadOnSelect?: string }[];
    };
    assert.equal(saved.servers[0]?.loadOnSelect, "always");
    assert.equal(state.results.get("gpu")?.server.loadOnSelect, "always");
    assert.match(ctx.notifications.at(-1)?.msg ?? "", /Updated Basalt server "gpu"/);
  });

  it("refuses /basalt edit when adding credentials to a server whose webUrl is overridden by project config", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(
      globalPath,
      JSON.stringify({
        servers: [{ name: "gpu", baseUrl: "https://global.example.com" }],
      }),
      "utf8",
    );
    fs.writeFileSync(
      projectPath,
      JSON.stringify({
        servers: [{ name: "gpu", webUrl: "https://project-web.example.com" }],
      }),
      "utf8",
    );

    let fetchCalls = 0;
    const mockPi = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({ data: [{ id: "qwen3" }] });
      },
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      inputs: ["", "sk-new-secret-123", ""],
      selects: ["openai-completions", "Yes", "No", "ask — prompt before loading"],
    });
    await mockPi.commandHandler("edit gpu", ctx.ctx);

    assert.equal(fetchCalls, 0);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.ok(
      (ctx.notifications[0]?.msg ?? "").endsWith(
        `Project Basalt config cannot change the URL of an authenticated server. Update ${globalPath}.`,
      ),
      `Unexpected notification: ${ctx.notifications[0]?.msg}`,
    );

    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: { apiKey?: string }[];
    };
    assert.equal(saved.servers[0]?.apiKey, undefined);
  });

  it("refuses /basalt edit when adding credentials to a server whose URL is overridden by project config", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(
      globalPath,
      JSON.stringify({
        servers: [{ name: "gpu", baseUrl: "https://global.example.com" }],
      }),
      "utf8",
    );
    fs.writeFileSync(
      projectPath,
      JSON.stringify({
        servers: [{ name: "gpu", baseUrl: "https://project.example.com" }],
      }),
      "utf8",
    );

    let fetchCalls = 0;
    const mockPi = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({ data: [{ id: "qwen3" }] });
      },
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      inputs: ["", "sk-new-secret-123", ""],
      selects: ["openai-completions", "Yes", "No", "ask — prompt before loading"],
    });
    await mockPi.commandHandler("edit gpu", ctx.ctx);

    assert.equal(fetchCalls, 0);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.ok(
      (ctx.notifications[0]?.msg ?? "").endsWith(
        `Project Basalt config cannot change the URL of an authenticated server. Update ${globalPath}.`,
      ),
      `Unexpected notification: ${ctx.notifications[0]?.msg}`,
    );

    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: { apiKey?: string }[];
    };
    assert.equal(saved.servers[0]?.apiKey, undefined);
  });

  it("suppresses invalid credentialed URLs from runtime state in /basalt edit prompts", async () => {
    const { globalPath, projectPath } = createTempPaths();
    const mockPi = createMockPi();
    const state = createRuntimeState();
    state.results.set("bad", {
      server: {
        name: "bad",
        baseUrl: "https://user:pass@host.example.com",
      },
      ok: false,
      error: "invalid",
      latencyMs: 0,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });

    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async (input) => new URL(String(input)).pathname === "/health"
        ? jsonResponse({ service: "basalt", status: "ok" })
        : jsonResponse({ data: [{ id: "qwen3" }] }),
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      inputs: ["", "", ""],
      selects: ["openai-completions", "Yes", "No", "ask — prompt before loading"],
    });
    await mockPi.commandHandler("edit bad", ctx.ctx);

    const urlCall = ctx.inputCalls[0];
    assert.ok(urlCall);
    assert.equal(urlCall.prompt, "Server URL (Enter for: http://127.0.0.1:8080)");
    assert.equal(urlCall.defaultValue, "");

    const allPromptText = ctx.inputCalls
      .map((c) => `${c.prompt}\n${c.defaultValue ?? ""}`)
      .join("\n");
    assert.equal(allPromptText.includes("user"), false);
    assert.equal(allPromptText.includes("pass"), false);

    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: { name: string; baseUrl: string }[];
    };
    assert.equal(saved.servers[0]?.baseUrl, "http://127.0.0.1:8080");
    assert.match(ctx.notifications.at(-1)?.msg ?? "", /Updated Basalt server "bad"/);
  });

  it("handles /basalt remove with confirm false and confirm true", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(
      globalPath,
      JSON.stringify({
        servers: [
          {
            name: "gpu",
            baseUrl: "https://gpu.example.com",
            api: "openai-completions",
          },
        ],
      }),
      "utf8",
    );

    const mockPi = createMockPi();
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
    mockPi.providers.set("gpu", { baseUrl: "https://gpu.example.com" });

    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
    });
    assert.ok(mockPi.commandHandler);

    const cancelCtx = createMockCtx({ confirms: [false] });
    await mockPi.commandHandler("remove gpu", cancelCtx.ctx);
    assert.equal(mockPi.unregistered.length, 0);
    assert.ok(mockPi.providers.has("gpu"));
    assert.match(cancelCtx.notifications[0]?.msg ?? "", /canceled/i);

    const confirmCtx = createMockCtx({ confirms: [true] });
    await mockPi.commandHandler("remove gpu", confirmCtx.ctx);
    assert.deepEqual(mockPi.unregistered, ["gpu"]);
    assert.equal(mockPi.providers.has("gpu"), false);
    assert.equal(state.results.has("gpu"), false);
    assert.match(confirmCtx.notifications[0]?.msg ?? "", /Removed Basalt server "gpu"/);

    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: unknown[];
    };
    assert.equal(saved.servers.length, 0);
  });

  it("sorts interactive picker labels by action for /basalt load and /basalt unload", async () => {
    const state = createRuntimeState();
    const server = { name: "local", baseUrl: "http://127.0.0.1:8080" };
    const loaded = makeModel({ id: "a-loaded", status: "loaded" });
    const unloaded = makeModel({ id: "z-unloaded", status: "unloaded" });
    const asleep = makeModel({ id: "m-asleep", status: "loaded", asleep: true });
    state.results.set("local", {
      server,
      ok: true,
      latencyMs: 5,
      models: [loaded, unloaded, asleep],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 3,
      syncedAt: Date.now(),
    });

    const mockPi = createMockPi();
    registerBasaltCommand(mockPi.api, state);
    assert.ok(mockPi.commandHandler);

    const loadCtx = createMockCtx({ mode: "tui", selects: [undefined] });
    await mockPi.commandHandler("load", loadCtx.ctx);
    assert.deepEqual(loadCtx.selectPrompts[0]?.options, [
      formatModelPickerRow("local", asleep),
      formatModelPickerRow("local", unloaded),
      formatModelPickerRow("local", loaded),
    ]);

    const unloadCtx = createMockCtx({ mode: "tui", selects: [undefined] });
    await mockPi.commandHandler("unload", unloadCtx.ctx);
    assert.deepEqual(unloadCtx.selectPrompts[0]?.options, [
      formatModelPickerRow("local", loaded),
      formatModelPickerRow("local", asleep),
      formatModelPickerRow("local", unloaded),
    ]);
  });

  it("handles /basalt load server/model and /basalt unload model", async () => {
    const { globalPath, projectPath } = createTempPaths();
    // The unload flow validates the target against the fresh config before
    // refreshing, so the server must be configured for the valid path.
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "local", baseUrl: "http://127.0.0.1:8080" }],
    }));
    const requests: { method: string; path: string; body: string }[] = [];
    let modelStatus = "unloaded";

    let finishLoad!: () => void;
    const pending = new Promise<void>((resolve) => { finishLoad = resolve; });
    let refreshed = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const parsed = new URL(url);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : "";
      requests.push({ method, path: parsed.pathname, body });

      if (parsed.pathname === "/health") {
        return jsonResponse({ service: "basalt", status: "ok" });
      }
      if (parsed.pathname === "/v1/load" && method === "POST") {
        await pending;
        modelStatus = "loaded";
        return jsonResponse({ service: "basalt", status: "loaded", loaded: true });
      }
      if (parsed.pathname === "/v1/unload" && method === "POST") {
        modelStatus = "unloaded";
        return jsonResponse({ service: "basalt", status: "unloaded", loaded: false });
      }
      if (parsed.pathname === "/v1/models") {
        return jsonResponse({
          object: "list",
          data: [
            {
              id: "qwen3-8b",
              status: { value: modelStatus },
              context_length: 32768,
            },
          ],
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    };

    const mockPi = createMockPi();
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
      models: [makeModel({ id: "qwen3-8b", status: "unloaded" })],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    });

    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
      onRefresh: () => { refreshed = true; },
    });
    assert.ok(mockPi.commandHandler);

    const loadCtx = createMockCtx();
    try {
      await mockPi.commandHandler("load local/qwen3-8b", loadCtx.ctx);
      assert.equal(requests[0]?.method, "POST");
      assert.equal(requests[0]?.path, "/v1/load");
      assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), {
        model: "qwen3-8b",
      });
      // The SDK progress observer may poll /health while the load POST is in flight.
      assert.equal(requests.filter((r) => r.method === "POST").length, 1);
      assert.match(loadCtx.notifications[0]?.msg ?? "", /Loading/);
    } finally {
      finishLoad();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    const afterLoad = requests.slice(1);
    assert.ok(afterLoad.some((r) => r.method === "GET" && r.path === "/health"));
    assert.ok(afterLoad.some((r) => r.method === "GET" && r.path === "/v1/models"));
    assert.equal(state.results.get("local")?.models[0]?.status, "loaded");
    assert.match(loadCtx.notifications.at(-1)?.msg ?? "", /Loaded "local\/qwen3-8b"/);

    requests.length = 0;

    const unloadCtx = createMockCtx();
    await mockPi.commandHandler("unload qwen3-8b", unloadCtx.ctx);
    assert.equal(requests[0]?.method, "POST");
    assert.equal(requests[0]?.path, "/v1/unload");
    assert.equal(refreshed, true);
    assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), {
      model: "qwen3-8b",
    });
    assert.equal(requests[1]?.method, "GET");
    assert.equal(requests[1]?.path, "/health");
    assert.equal(requests[2]?.method, "GET");
    assert.equal(requests[2]?.path, "/v1/models");
    assert.equal(state.results.get("local")?.models[0]?.status, "unloaded");
    assert.match(
      unloadCtx.notifications[0]?.msg ?? "",
      /Unloaded "local\/qwen3-8b"/,
    );
  });

  it("handles /basalt sleep and /basalt wake through webUrl and refreshes state", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{
        name: "local",
        baseUrl: "http://127.0.0.1:8080",
        webUrl: "http://127.0.0.1:8081",
      }],
    }));
    const events: string[] = [];
    let asleep = false;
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
    const requests: { method: string; url: string; body: string }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const parsed = new URL(url);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : "";
      requests.push({ method, url, body });
      events.push(`${method} ${parsed.port}${parsed.pathname}`);
      if (parsed.pathname === "/health") {
        return jsonResponse({ service: "basalt", status: "ok" });
      }
      if (parsed.pathname === "/sleep") {
        asleep = true;
        return jsonResponse({ status: "asleep" });
      }
      if (parsed.pathname === "/wake") {
        asleep = false;
        return jsonResponse({ status: "awake" });
      }
      return jsonResponse({
        object: "list",
        data: [{
          id: "qwen3-8b",
          status: { value: "loaded" },
          asleep,
          context_length: 32768,
        }],
      });
    };

    const mock = createMockPi();
    const state = createRuntimeState();
    const server = {
      name: "local",
      baseUrl: "http://127.0.0.1:8080",
      webUrl: "http://127.0.0.1:8081",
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

    const sleepCtx = createMockCtx();
    await mock.commandHandler("sleep local/qwen3-8b", sleepCtx.ctx);
    assert.deepEqual(events, [
      "cancel local/qwen3-8b",
      "POST 8081/sleep",
      "GET 8080/health",
      "GET 8080/v1/models",
    ]);
    assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), { model: "qwen3-8b" });
    assert.equal(state.results.get("local")?.models[0]?.asleep, true);
    assert.equal(sleepCtx.notifications.length, 2);
    assert.equal(sleepCtx.notifications[0]?.level, "info");
    assert.match(sleepCtx.notifications[0]?.msg ?? "", /Sleeping "local\/qwen3-8b"…/);
    assert.equal(sleepCtx.notifications[1]?.level, "info");
    assert.match(sleepCtx.notifications[1]?.msg ?? "", /Slept "local\/qwen3-8b"/);

    const wakeCtx = createMockCtx();
    await mock.commandHandler("wake local/qwen3-8b", wakeCtx.ctx);
    assert.deepEqual(events.slice(4), [
      "POST 8081/wake",
      "GET 8080/health",
      "GET 8080/v1/models",
    ]);
    assert.deepEqual(JSON.parse(requests[3]?.body ?? "{}"), { model: "qwen3-8b" });
    assert.equal(state.results.get("local")?.models[0]?.asleep, false);
    assert.equal(wakeCtx.notifications.length, 2);
    assert.equal(wakeCtx.notifications[0]?.level, "info");
    assert.match(wakeCtx.notifications[0]?.msg ?? "", /Waking "local\/qwen3-8b"…/);
    assert.equal(wakeCtx.notifications[1]?.level, "info");
    assert.match(wakeCtx.notifications[1]?.msg ?? "", /Woke "local\/qwen3-8b"/);
  });

  it("reports sleep/wake refusal reasons and skips the refresh on failure", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "local", baseUrl: "http://127.0.0.1:8080" }],
    }));
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const parsed = new URL(String(input));
      requests.push(`${init?.method ?? "GET"} ${parsed.pathname}`);
      return jsonResponse({ status: "busy", reason: "a request is running or queued" }, 409);
    };
    const mock = createMockPi();
    const state = createRuntimeState();
    const server = { name: "local", baseUrl: "http://127.0.0.1:8080" };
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
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("sleep local/qwen3-8b", ctx.ctx);
    assert.deepEqual(requests, ["POST /sleep"]);
    assert.equal(ctx.notifications.length, 2);
    assert.match(ctx.notifications[0]?.msg ?? "", /Sleeping "local\/qwen3-8b"…/);
    assert.equal(ctx.notifications[1]?.level, "error");
    assert.match(
      ctx.notifications[1]?.msg ?? "",
      /Failed to sleep "local\/qwen3-8b": .*a request is running or queued/,
    );
  });

  it("shows and clears in-flight setStatus feedback for sleep and wake", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "local", baseUrl: "http://127.0.0.1:8080" }],
    }));
    let fail = false;
    let asleep = false;
    let sawWakeStatus = false;
    let sawSleepStatus = false;
    const statusUpdates: Array<{ key: string; text: string | undefined }> = [];
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/health") {
        return jsonResponse({ service: "basalt", status: "ok" });
      }
      if (parsed.pathname === "/wake") {
        sawWakeStatus = statusUpdates.some((u) =>
          /^Waking "local\/qwen3-8b"…$/.test(u.text ?? "") &&
          u.key.startsWith("basalt:control:"));
        return jsonResponse({ status: "awake" });
      }
      if (parsed.pathname === "/sleep") {
        if (fail) return jsonResponse({ status: "busy", reason: "busy" }, 409);
        asleep = true;
        sawSleepStatus = statusUpdates.some((u) =>
          /^Sleeping "local\/qwen3-8b"…$/.test(u.text ?? "") &&
          u.key.startsWith("basalt:control:"));
        return jsonResponse({ status: "asleep" });
      }
      return jsonResponse({
        object: "list",
        data: [{ id: "qwen3-8b", status: { value: "loaded" }, asleep }],
      });
    };
    const mock = createMockPi();
    const state = createRuntimeState();
    state.results.set("local", {
      server: { name: "local", baseUrl: "http://127.0.0.1:8080" },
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
    });
    assert.ok(mock.commandHandler);

    const runCtx = () => {
      const ctx = createMockCtx();
      ctx.ctx.ui.setStatus = (key, text) => statusUpdates.push({ key, text });
      return ctx;
    };

    const wakeCtx = runCtx();
    await mock.commandHandler("wake local/qwen3-8b", wakeCtx.ctx);
    assert.equal(sawWakeStatus, true, "status visible while wake is in flight");
    assert.equal(statusUpdates.length, 2);
    assert.equal(statusUpdates[0]?.key, statusUpdates[1]?.key);
    assert.equal(statusUpdates[1]?.text, undefined, "status cleared in finally");
    assert.equal(wakeCtx.notifications.some((n) => /Waking/.test(n.msg)), false);

    statusUpdates.length = 0;
    const sleepCtx = runCtx();
    await mock.commandHandler("sleep local/qwen3-8b", sleepCtx.ctx);
    assert.equal(sawSleepStatus, true, "status visible while sleep is in flight");
    assert.equal(statusUpdates.length, 2);
    assert.equal(statusUpdates[1]?.text, undefined);

    statusUpdates.length = 0;
    fail = true;
    const failCtx = runCtx();
    await mock.commandHandler("sleep local/qwen3-8b", failCtx.ctx);
    assert.equal(statusUpdates.length, 2);
    assert.equal(statusUpdates[1]?.text, undefined, "status cleared on failure too");
    assert.equal(failCtx.notifications.at(-1)?.level, "error");
  });

  it("walks a sleep and wake refresh through the shared stale-config guard", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "local", baseUrl: "http://127.0.0.1:8080" }],
    }));
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const parsed = new URL(String(input));
      requests.push(`${init?.method ?? "GET"} ${parsed.pathname}`);
      if (parsed.pathname === "/health") {
        return jsonResponse({ service: "basalt", status: "ok" });
      }
      if (parsed.pathname === "/sleep") {
        // Disable the server while the control POST is in flight.
        fs.writeFileSync(globalPath, JSON.stringify({
          servers: [{ name: "local", baseUrl: "http://127.0.0.1:8080", enabled: false }],
        }));
        return jsonResponse({ status: "asleep" });
      }
      return jsonResponse({ data: [{ id: "qwen3-8b", status: { value: "loaded" } }] });
    };
    const mock = createMockPi();
    const state = createRuntimeState();
    state.results.set("local", {
      server: { name: "local", baseUrl: "http://127.0.0.1:8080" },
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
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("sleep local/qwen3-8b", ctx.ctx);

    assert.deepEqual(requests, ["POST /sleep"]);
    assert.equal(state.results.has("local"), false);
    assert.equal(ctx.notifications.length, 2);
    assert.match(ctx.notifications[0]?.msg ?? "", /Sleeping "local\/qwen3-8b"…/);
    assert.equal(ctx.notifications[1]?.level, "info");
    assert.match(
      ctx.notifications[1]?.msg ?? "",
      /Slept "local\/qwen3-8b"\. Server "local" is disabled; the refresh was skipped\./,
    );
  });

  it("offers Sleep model for loaded models and Wake model for asleep models in browse", async () => {
    const loaded = makeModel({ id: "awake", status: "loaded", asleep: false });
    const sleeping = makeModel({ id: "napper", status: "loaded", asleep: true });
    const mock = createMockPi();
    const state = createRuntimeState();
    state.results.set("local", {
      server: { name: "local", baseUrl: "http://127.0.0.1:8080" },
      ok: true,
      latencyMs: 5,
      models: [loaded, sleeping],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 2,
      syncedAt: Date.now(),
    });
    registerBasaltCommand(mock.api, state);
    assert.ok(mock.commandHandler);

    const awakeCtx = createMockCtx({
      mode: "tui",
      selects: ["Browse models", formatModelPickerRow("local", loaded)],
    });
    await mock.commandHandler("", awakeCtx.ctx);
    const awakeActions = awakeCtx.selectPrompts[2]?.options ?? [];
    assert.deepEqual(awakeActions, [
      "Use this model",
      "Unload model",
      "Sleep model",
      "Inspect details",
      "Back",
    ]);

    const asleepCtx = createMockCtx({
      mode: "tui",
      selects: ["Browse models", formatModelPickerRow("local", sleeping)],
    });
    await mock.commandHandler("", asleepCtx.ctx);
    const asleepActions = asleepCtx.selectPrompts[2]?.options ?? [];
    assert.deepEqual(asleepActions, [
      "Use this model",
      "Wake model",
      "Unload model",
      "Inspect details",
      "Back",
    ]);
  });

  it("reports usage help on unknown subcommand", async () => {
    const mockPi = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mockPi.api, state);
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx();
    await mockPi.commandHandler("bogus", ctx.ctx);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    assert.match(ctx.notifications[0]?.msg ?? "", /Unknown \/basalt subcommand "bogus"/);
    assert.match(ctx.notifications[0]?.msg ?? "", /Usage: \/basalt/);
  });

  it("refuses to add a server whose name already exists or is invalid", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }));
    fs.writeFileSync(projectPath, JSON.stringify({
      servers: [{ name: "proj-only", baseUrl: "https://proj.example.com" }],
    }));

    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, { globalPath, projectPath, env: {} });
    assert.ok(mock.commandHandler);

    // Existing global name, compared after trimming.
    const dupCtx = createMockCtx({ mode: "tui", inputs: [" gpu "] });
    await mock.commandHandler("add", dupCtx.ctx);
    assert.equal(dupCtx.notifications.length, 1);
    assert.equal(dupCtx.notifications[0]?.level, "error");
    assert.match(dupCtx.notifications[0]?.msg ?? "", /Server "gpu" already exists/);
    assert.match(dupCtx.notifications[0]?.msg ?? "", /Run \/basalt edit gpu/);
    assert.equal(dupCtx.inputPrompts.length, 1, "stops at the name prompt");

    // Existing project-only name.
    const projCtx = createMockCtx({ mode: "tui", inputs: ["proj-only"] });
    await mock.commandHandler("add", projCtx.ctx);
    assert.equal(projCtx.notifications[0]?.level, "error");
    assert.match(projCtx.notifications[0]?.msg ?? "", /Server "proj-only" already exists/);

    // Invalid names: whitespace, slash and out-of-class characters.
    for (const bad of ["bad name", "a/b", "bad!name"]) {
      const badCtx = createMockCtx({ mode: "tui", inputs: [bad] });
      await mock.commandHandler("add", badCtx.ctx);
      assert.equal(badCtx.notifications.length, 1);
      assert.equal(badCtx.notifications[0]?.level, "error");
      assert.match(badCtx.notifications[0]?.msg ?? "", /Invalid server name/);
      assert.match(badCtx.notifications[0]?.msg ?? "", /use letters, digits/);
    }

    // Nothing was written or registered.
    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: unknown[];
    };
    assert.equal(saved.servers.length, 1);
    assert.equal(mock.providers.size, 0);
  });

  it("refuses to edit a project-only server and still edits global servers", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }));
    fs.writeFileSync(projectPath, JSON.stringify({
      servers: [{ name: "proj-only", baseUrl: "https://proj.example.com" }],
    }));

    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async (input) => new URL(String(input)).pathname === "/health"
        ? jsonResponse({ service: "basalt", status: "ok" })
        : jsonResponse({ data: [{ id: "qwen" }] }),
    });
    assert.ok(mock.commandHandler);

    // Project-only server: refused before any prompt, nothing written.
    const projCtx = createMockCtx({ mode: "tui" });
    await mock.commandHandler("edit proj-only", projCtx.ctx);
    assert.equal(projCtx.notifications.length, 1);
    assert.equal(projCtx.notifications[0]?.level, "error");
    assert.match(projCtx.notifications[0]?.msg ?? "", /is defined in the project config/);
    assert.ok(projCtx.notifications[0]?.msg?.includes(projectPath));
    assert.equal(projCtx.inputPrompts.length, 0, "refused before prompting");

    // Global server: still editable.
    const editCtx = createMockCtx({
      mode: "tui",
      inputs: ["", "", ""],
      selects: ["openai-completions", "No", "Yes", "ask — prompt before loading"],
    });
    await mock.commandHandler("edit gpu", editCtx.ctx);
    assert.ok(editCtx.inputPrompts.length >= 3);
    assert.match(editCtx.notifications.at(-1)?.msg ?? "", /Updated Basalt server "gpu"/);
  });

  it("refuses to remove a project-only server and keeps the provider registered", async () => {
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
    state.registeredProviders.add("proj-only");
    mock.providers.set("proj-only", { baseUrl: "https://proj.example.com" });

    registerBasaltCommand(mock.api, state, { globalPath, projectPath, env: {} });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({ mode: "tui", confirms: [true] });
    await mock.commandHandler("remove proj-only", ctx.ctx);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /is defined in the project config/);
    assert.equal(ctx.confirmPrompts.length, 0, "refused before confirming");
    assert.deepEqual(mock.unregistered, []);
    assert.ok(mock.providers.has("proj-only"));
    assert.equal(state.results.has("proj-only"), true);

    const saved = JSON.parse(fs.readFileSync(projectPath, "utf8")) as {
      servers: unknown[];
    };
    assert.equal(saved.servers.length, 1);
  });

  it("refuses to remove a global server when project overrides it without baseUrl, and allows removal when project sets baseUrl", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [
        { name: "gpu", baseUrl: "https://gpu.example.com" },
        { name: "other", baseUrl: "https://other.example.com" },
      ],
    }));
    fs.writeFileSync(projectPath, JSON.stringify({
      servers: [{ name: "gpu", timeoutMs: 9000 }],
    }));

    const mock = createMockPi();
    const state = createRuntimeState();
    state.registeredProviders.add("gpu");
    mock.providers.set("gpu", { baseUrl: "https://gpu.example.com" });

    registerBasaltCommand(mock.api, state, { globalPath, projectPath, env: {} });
    assert.ok(mock.commandHandler);

    const refusedCtx = createMockCtx({ mode: "tui", confirms: [true] });
    await mock.commandHandler("remove gpu", refusedCtx.ctx);
    assert.equal(refusedCtx.notifications.length, 1);
    assert.equal(refusedCtx.notifications[0]?.level, "error");
    assert.match(refusedCtx.notifications[0]?.msg ?? "", /overrides it without a baseUrl/);
    assert.ok(refusedCtx.notifications[0]?.msg?.includes(projectPath));
    assert.equal(refusedCtx.confirmPrompts.length, 0, "refused before confirming");
    assert.deepEqual(mock.unregistered, []);
    assert.ok(mock.providers.has("gpu"));

    // Subsequent loadConfig still succeeds with both servers intact.
    const config = loadConfig({ globalPath, projectPath, env: {} });
    assert.deepEqual(config.servers.map((s) => s.name), ["gpu", "other"]);

    // When the project entry has its own baseUrl, removing the global entry is allowed.
    fs.writeFileSync(projectPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://proj-gpu.example.com", timeoutMs: 9000 }],
    }));
    const allowedCtx = createMockCtx({ mode: "tui", confirms: [true] });
    await mock.commandHandler("remove gpu", allowedCtx.ctx);
    assert.equal(allowedCtx.confirmPrompts.length, 1);
    assert.equal(allowedCtx.notifications[0]?.level, "info");
    assert.match(allowedCtx.notifications[0]?.msg ?? "", /Removed Basalt server "gpu"/);
    assert.deepEqual(mock.unregistered, ["gpu"]);
    const afterConfig = loadConfig({ globalPath, projectPath, env: {} });
    assert.deepEqual(afterConfig.servers.map((s) => [s.name, s.baseUrl]), [
      ["other", "https://other.example.com"],
      ["gpu", "https://proj-gpu.example.com"],
    ]);
  });

  it("handles BASALT_URL fallback servers without shadowing names or misreporting origin", async () => {
    const { globalPath, projectPath } = createTempPaths();
    const env = { BASALT_URL: "https://env.example.com" };
    const fetchImpl: typeof fetch = async (input) => new URL(String(input)).pathname === "/health"
      ? jsonResponse({ service: "basalt", status: "ok" })
      : jsonResponse({ data: [{ id: "qwen" }] });

    // Adding the default "basalt" name must not be blocked by the in-memory
    // BASALT_URL fallback server.
    const addMock = createMockPi();
    const addState = createRuntimeState();
    registerBasaltCommand(addMock.api, addState, { globalPath, projectPath, env, fetchImpl });
    assert.ok(addMock.commandHandler);
    const addCtx = createMockCtx({
      mode: "tui",
      inputs: ["", "https://saved.example.com", ""],
      selects: ["openai-completions"],
    });
    await addMock.commandHandler("add", addCtx.ctx);
    assert.match(addCtx.notifications.at(-1)?.msg ?? "", /Added Basalt server "basalt"/);
    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: { name: string; baseUrl: string }[];
    };
    assert.deepEqual(saved.servers.map((s) => [s.name, s.baseUrl]), [["basalt", "https://saved.example.com"]]);

    // Editing a fallback-only server is allowed and persists a global entry.
    fs.rmSync(globalPath);
    const editMock = createMockPi();
    const editState = createRuntimeState();
    registerBasaltCommand(editMock.api, editState, { globalPath, projectPath, env, fetchImpl });
    assert.ok(editMock.commandHandler);
    const editCtx = createMockCtx({
      mode: "tui",
      inputs: ["", "", ""],
      selects: ["openai-completions", "No", "No", "ask — prompt before loading"],
    });
    await editMock.commandHandler("edit basalt", editCtx.ctx);
    assert.ok(editCtx.inputPrompts.length >= 3, "fallback server was editable");
    assert.match(editCtx.notifications.at(-1)?.msg ?? "", /Updated Basalt server "basalt"/);

    // Removing a fallback-only server is refused with an env-specific message
    // and keeps the provider registered.
    fs.rmSync(globalPath);
    const removeMock = createMockPi();
    const removeState = createRuntimeState();
    removeState.results.set("basalt", {
      server: { name: "basalt", baseUrl: "https://env.example.com" },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });
    removeState.registeredProviders.add("basalt");
    removeMock.providers.set("basalt", { baseUrl: "https://env.example.com" });
    registerBasaltCommand(removeMock.api, removeState, { globalPath, projectPath, env, fetchImpl });
    assert.ok(removeMock.commandHandler);
    const removeCtx = createMockCtx({ mode: "tui", confirms: [true] });
    await removeMock.commandHandler("remove basalt", removeCtx.ctx);
    assert.equal(removeCtx.notifications[0]?.level, "error");
    assert.match(removeCtx.notifications[0]?.msg ?? "", /BASALT_URL environment fallback/);
    assert.equal(removeCtx.confirmPrompts.length, 0);
    assert.deepEqual(removeMock.unregistered, []);
    assert.ok(removeMock.providers.has("basalt"));
    assert.equal(removeState.results.has("basalt"), true);
  });

  it("reports an aborted refresh neutrally without recording failures", async () => {
    const paths = createTempPaths();
    const server = { name: "gpu", baseUrl: "http://127.0.0.1:8080" };
    fs.writeFileSync(paths.globalPath, JSON.stringify({ servers: [server] }));

    const mock = createMockPi();
    const state = createRuntimeState();
    const controller = new AbortController();
    controller.abort();
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      signal: controller.signal,
      fetchImpl: async () => jsonResponse({ data: [{ id: "a" }] }),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /aborted/i);
    assert.doesNotMatch(ctx.notifications[0]?.msg ?? "", /unreachable|failed|timed out/i);
    // An aborted sync must not unregister or record anything for the server.
    assert.equal(state.results.has("gpu"), false);
    assert.deepEqual(mock.unregistered, []);
    assert.equal(mock.providers.has("gpu"), false);
  });

  it("aborts add validation when the command signal fires mid-request", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({ servers: [] }));

    let modelsBegun!: () => void;
    const modelsStarted = new Promise<void>((resolve) => { modelsBegun = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let blockModels = true;
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/health")) return jsonResponse({ service: "basalt", status: "ok" });
      if (url.endsWith("/v1/models") && blockModels) {
        blockModels = false;
        modelsBegun();
        await gate;
      }
      return jsonResponse({ data: [{ id: "qwen" }] });
    };

    const mock = createMockPi();
    const state = createRuntimeState();
    const controller = new AbortController();
    registerBasaltCommand(mock.api, state, { ...paths, env: {}, signal: controller.signal, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      inputs: ["gpu", "http://127.0.0.1:8080", ""],
      selects: ["openai-completions"],
    });
    const adding = mock.commandHandler("add", ctx.ctx);
    await modelsStarted;
    controller.abort();
    release();
    await adding;

    assert.equal(ctx.confirmPrompts.length, 0, "no save-anyway prompt for an aborted sync");
    const saved = JSON.parse(fs.readFileSync(paths.globalPath, "utf8")) as { servers: unknown[] };
    assert.equal(saved.servers.length, 0, "nothing is saved for an aborted validation");
    assert.equal(ctx.notifications.at(-1)?.level, "info");
    assert.match(ctx.notifications.at(-1)?.msg ?? "", /aborted/i);
  });

  it("reports a fully superseded refresh neutrally", async () => {
    const paths = createTempPaths();
    const server = { name: "gpu", baseUrl: "http://127.0.0.1:8080" };
    fs.writeFileSync(paths.globalPath, JSON.stringify({ servers: [server] }));

    let modelsBegun!: () => void;
    const modelsStarted = new Promise<void>((resolve) => { modelsBegun = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let firstModels = true;

    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      fetchImpl: async (input) => {
        if (new URL(String(input)).pathname === "/health") {
          return jsonResponse({ service: "basalt", status: "ok" });
        }
        if (firstModels) {
          firstModels = false;
          modelsBegun();
          await gate;
        }
        return jsonResponse({ data: [{ id: "a" }] });
      },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    const refreshing = mock.commandHandler("refresh", ctx.ctx);
    await modelsStarted;
    // A newer sync takes over while the refresh discovery is in flight.
    await syncServer(mock.api, server, state, {
      fetchImpl: async (input) => new URL(String(input)).pathname === "/health"
        ? jsonResponse({ service: "basalt", status: "ok" })
        : jsonResponse({ data: [{ id: "b" }] }),
    });
    release();
    await refreshing;

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /superseded by a newer request/);
  });

  it("skips superseded results when other servers synced", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "slow", baseUrl: "http://slow.example:8080" },
        { name: "fast", baseUrl: "http://fast.example:8080" },
      ],
    }));

    let modelsBegun!: () => void;
    const modelsStarted = new Promise<void>((resolve) => { modelsBegun = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let slowBegun = false;

    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        const parsed = new URL(url);
        if (parsed.pathname === "/health") {
          return jsonResponse({ service: "basalt", status: "ok" });
        }
        if (parsed.hostname === "slow.example") {
          if (!slowBegun) {
            slowBegun = true;
            modelsBegun();
            await gate;
          }
          return jsonResponse({ data: [{ id: "slow-model" }] });
        }
        return jsonResponse({ data: [{ id: "fast-model" }] });
      },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    const refreshing = mock.commandHandler("refresh", ctx.ctx);
    await modelsStarted;
    await syncServer(mock.api, { name: "slow", baseUrl: "http://slow.example:8080" }, state, {
      fetchImpl: async (input) => new URL(String(input)).pathname === "/health"
        ? jsonResponse({ service: "basalt", status: "ok" })
        : jsonResponse({ data: [{ id: "other" }] }),
    });
    release();
    await refreshing;

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /fast: 1 model available/);
    assert.doesNotMatch(msg, /slow/);
    assert.doesNotMatch(msg, /superseded/);
  });

  it("treats superseded validation as neutral in add, edit and unload", async () => {
    // --- add: superseded validation neither prompts to save nor writes ---
    {
      const { globalPath, projectPath } = createTempPaths();
      fs.writeFileSync(globalPath, JSON.stringify({ servers: [] }));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let modelsBegun!: () => void;
      const modelsStarted = new Promise<void>((resolve) => { modelsBegun = resolve; });
      let blockModels = true;
      const fetchImpl: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/health")) return jsonResponse({ service: "basalt", status: "ok" });
        if (url.endsWith("/v1/models") && blockModels) {
          blockModels = false;
          modelsBegun();
          await gate;
        }
        return jsonResponse({ data: [{ id: "qwen" }] });
      };
      const mock = createMockPi();
      const state = createRuntimeState();
      registerBasaltCommand(mock.api, state, { globalPath, projectPath, env: {}, fetchImpl });
      assert.ok(mock.commandHandler);
      const ctx = createMockCtx({
        mode: "tui",
        inputs: ["gpu", "http://127.0.0.1:8080", ""],
        selects: ["openai-completions"],
      });
      const adding = mock.commandHandler("add", ctx.ctx);
      await modelsStarted;
      await syncServer(mock.api, { name: "gpu", baseUrl: "http://127.0.0.1:8080" }, state, {
        fetchImpl: async (input) => new URL(String(input)).pathname === "/health"
          ? jsonResponse({ service: "basalt", status: "ok" })
          : jsonResponse({ data: [{ id: "newer" }] }),
      });
      release();
      await adding;

      assert.equal(ctx.confirmPrompts.length, 0, "no save-anyway prompt for a superseded sync");
      const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as { servers: unknown[] };
      assert.equal(saved.servers.length, 0);
      assert.equal(ctx.notifications.at(-1)?.level, "info");
      assert.match(ctx.notifications.at(-1)?.msg ?? "", /superseded by a newer sync/);
    }

    // --- edit: superseded validation does not offer to save stale settings ---
    {
      const { globalPath, projectPath } = createTempPaths();
      fs.writeFileSync(globalPath, JSON.stringify({
        servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
      }));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let modelsBegun!: () => void;
      const modelsStarted = new Promise<void>((resolve) => { modelsBegun = resolve; });
      let blockModels = true;
      const fetchImpl: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/health")) return jsonResponse({ service: "basalt", status: "ok" });
        if (url.endsWith("/v1/models") && blockModels) {
          blockModels = false;
          modelsBegun();
          await gate;
        }
        return jsonResponse({ data: [{ id: "qwen" }] });
      };
      const mock = createMockPi();
      const state = createRuntimeState();
      registerBasaltCommand(mock.api, state, { globalPath, projectPath, env: {}, fetchImpl });
      assert.ok(mock.commandHandler);
      const ctx = createMockCtx({
        mode: "tui",
        inputs: ["", "", ""],
        selects: ["openai-completions", "No", "Yes", "ask — prompt before loading"],
      });
      const editing = mock.commandHandler("edit gpu", ctx.ctx);
      await modelsStarted;
      await syncServer(mock.api, { name: "gpu", baseUrl: "https://gpu.example.com" }, state, {
        fetchImpl: async (input) => new URL(String(input)).pathname === "/health"
          ? jsonResponse({ service: "basalt", status: "ok" })
          : jsonResponse({ data: [{ id: "newer" }] }),
      });
      release();
      await editing;

      assert.equal(ctx.confirmPrompts.length, 0, "no validation-failed prompt on a superseded sync");
      const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
        servers: { baseUrl: string; includeVideoModality?: boolean }[];
      };
      assert.equal(saved.servers[0]?.baseUrl, "https://gpu.example.com");
      assert.equal(saved.servers[0]?.includeVideoModality, undefined);
      assert.equal(ctx.notifications.at(-1)?.level, "info");
      assert.match(ctx.notifications.at(-1)?.msg ?? "", /superseded by a newer sync/);
    }

    // --- unload: a superseded refresh is reported neutrally, not as a failure ---
    {
      const { globalPath, projectPath } = createTempPaths();
      fs.writeFileSync(globalPath, JSON.stringify({
        servers: [{ name: "local", baseUrl: "http://127.0.0.1:8080" }],
      }));
      const server = {
        name: "local",
        baseUrl: "http://127.0.0.1:8080",
        api: "openai-completions" as const,
      };
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let modelsBegun!: () => void;
      const modelsStarted = new Promise<void>((resolve) => { modelsBegun = resolve; });
      let blockModels = true;
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/health")) return jsonResponse({ service: "basalt", status: "ok" });
        if (url.endsWith("/v1/unload") && init?.method === "POST") {
          return jsonResponse({ service: "basalt", status: "unloaded", loaded: false });
        }
        if (url.endsWith("/v1/models") && blockModels) {
          blockModels = false;
          modelsBegun();
          await gate;
        }
        return jsonResponse({ data: [{ id: "qwen3-8b", status: { value: "unloaded" } }] });
      };
      const mock = createMockPi();
      const state = createRuntimeState();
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
      registerBasaltCommand(mock.api, state, { globalPath, projectPath, env: {}, fetchImpl });
      assert.ok(mock.commandHandler);
      const ctx = createMockCtx();
      const unloading = mock.commandHandler("unload qwen3-8b", ctx.ctx);
      await modelsStarted;
      await syncServer(mock.api, server, state, {
        fetchImpl: async (input) => new URL(String(input)).pathname === "/health"
          ? jsonResponse({ service: "basalt", status: "ok" })
          : jsonResponse({ data: [{ id: "qwen3-8b", status: { value: "unloaded" } }] }),
      });
      release();
      await unloading;

      assert.equal(ctx.notifications.length, 1);
      assert.equal(ctx.notifications[0]?.level, "info");
      assert.match(ctx.notifications[0]?.msg ?? "", /Unloaded "local\/qwen3-8b"/);
      assert.match(ctx.notifications[0]?.msg ?? "", /superseded|replaced the refresh/);
      assert.doesNotMatch(ctx.notifications[0]?.msg ?? "", /refresh failed/);
    }
  });

  it("warns about credentials over plain HTTP when adding remote servers", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({ servers: [] }));

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/health")) return jsonResponse({ service: "basalt", status: "ok" });
      return jsonResponse({ data: [{ id: "qwen" }] });
    };

    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, { globalPath, projectPath, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    // Plain HTTP to a non-loopback host with an API key.
    const addCtx = createMockCtx({
      mode: "tui",
      inputs: ["gpu", "http://gpu.example.com", "sk-plain-http-key-123"],
      selects: ["openai-completions"],
    });
    await mock.commandHandler("add", addCtx.ctx);
    const addWarning = addCtx.notifications.find((n) => n.level === "warning");
    assert.ok(addWarning);
    assert.match(addWarning.msg, /Server "gpu" sends credentials over plain HTTP/);
    assert.match(addCtx.notifications.at(-1)?.msg ?? "", /Added Basalt server "gpu"/);

    // No credentials: no warning.
    const noKeyCtx = createMockCtx({
      mode: "tui",
      inputs: ["gpu-anon", "http://gpu.example.com", ""],
      selects: ["openai-completions"],
    });
    await mock.commandHandler("add", noKeyCtx.ctx);
    assert.equal(noKeyCtx.notifications.find((n) => n.level === "warning"), undefined);

    // Loopback HTTP with a key is fine.
    const localCtx = createMockCtx({
      mode: "tui",
      inputs: ["gpu-local", "http://127.0.0.1:8080", "sk-local-key"],
      selects: ["openai-completions"],
    });
    await mock.commandHandler("add", localCtx.ctx);
    assert.equal(localCtx.notifications.find((n) => n.level === "warning"), undefined);
  });

  it("warns about plain HTTP credentials before sending the validation request", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({ servers: [] }));
    let currentCtx: ReturnType<typeof createMockCtx> | undefined;
    let warnedBeforeModelsRequest = false;

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/models")) {
        warnedBeforeModelsRequest = Boolean(currentCtx?.notifications.some(
          (n) => n.level === "warning" && /plain HTTP/.test(n.msg),
        ));
      }
      if (url.endsWith("/health")) return jsonResponse({ service: "basalt", status: "ok" });
      return jsonResponse({ data: [{ id: "qwen" }] });
    };

    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, { globalPath, projectPath, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const addCtx = createMockCtx({
      mode: "tui",
      inputs: ["gpu", "http://gpu.example.com", "sk-plain-http-key-123"],
      selects: ["openai-completions"],
    });
    currentCtx = addCtx;
    await mock.commandHandler("add", addCtx.ctx);
    assert.equal(warnedBeforeModelsRequest, true);
    assert.match(addCtx.notifications.at(-1)?.msg ?? "", /Added Basalt server "gpu"/);
  });

  it("warns about credentials over plain HTTP when editing", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }));

    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async (input) => new URL(String(input)).pathname === "/health"
        ? jsonResponse({ service: "basalt", status: "ok" })
        : jsonResponse({ data: [{ id: "qwen" }] }),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({
      mode: "tui",
      inputs: ["http://gpu.example.com", "sk-plain-http-key-123", ""],
      selects: ["openai-completions", "No", "Yes", "ask — prompt before loading"],
    });
    await mock.commandHandler("edit gpu", ctx.ctx);

    const warning = ctx.notifications.find((n) => n.level === "warning");
    assert.ok(warning);
    assert.match(warning.msg, /Server "gpu" sends credentials over plain HTTP/);
    assert.match(ctx.notifications.at(-1)?.msg ?? "", /Updated Basalt server "gpu"/);

    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: { baseUrl: string; apiKey?: string }[];
    };
    assert.equal(saved.servers[0]?.baseUrl, "http://gpu.example.com");
    assert.equal(saved.servers[0]?.apiKey, "sk-plain-http-key-123");
  });

  it("reports command failures as notifications instead of rejecting", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, "{ this is not valid json", "utf8");

    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, { globalPath, projectPath, env: {} });
    assert.ok(mock.commandHandler);

    // An invalid config must surface as an error notification, not a rejected
    // handler promise.
    const refreshCtx = createMockCtx();
    await mock.commandHandler("refresh", refreshCtx.ctx);
    assert.equal(refreshCtx.notifications.length, 1);
    assert.equal(refreshCtx.notifications[0]?.level, "error");
    assert.match(refreshCtx.notifications[0]?.msg ?? "", /Basalt command failed/);
    assert.match(refreshCtx.notifications[0]?.msg ?? "", /Invalid JSON/);

    const editCtx = createMockCtx({ mode: "tui" });
    await mock.commandHandler("edit gpu", editCtx.ctx);
    assert.equal(editCtx.notifications[0]?.level, "error");
    assert.match(editCtx.notifications[0]?.msg ?? "", /Basalt command failed/);
  });
});
