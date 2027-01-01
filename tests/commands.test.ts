import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { readModelCache, removeModelCache, writeModelCache } from "../src/cache.ts";
import { formatServerList, registerBasaltCommand } from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { createRuntimeState, syncServer } from "../src/sync.ts";
import type {
  BasaltRuntimeState,
  BasaltServerConfig,
  MappedBasaltModel,
  PiArgumentCompletion,
  PiCommandContext,
  PiExtensionAPI,
  PiModelRegistry,
  PiProviderConfigInput,
  ServerSyncResult,
} from "../src/types.ts";
import { formatModelPickerRow } from "../src/ui.ts";

interface RecordedNotification {
  msg: string;
  level: "info" | "warning" | "error" | undefined;
}

interface MockPi {
  api: PiExtensionAPI;
  providers: Map<string, PiProviderConfigInput>;
  unregistered: string[];
  setModelCalls: unknown[];
  commandHandler:
    | ((args: string, ctx: PiCommandContext) => Promise<void> | void)
    | undefined;
  getArgumentCompletions:
    | ((prefix: string) => PiArgumentCompletion[])
    | undefined;
}

interface MockPiOptions {
  withSetModel?: boolean;
  setModelResult?: boolean;
}

function createMockPi(options: MockPiOptions = {}): MockPi {
  const withSetModel = options.withSetModel ?? true;
  const setModelResult = options.setModelResult ?? true;
  const mock: MockPi = {
    providers: new Map(),
    unregistered: [],
    setModelCalls: [],
    commandHandler: undefined,
    getArgumentCompletions: undefined,
    api: {
      registerProvider(name, config) {
        mock.providers.set(name, config);
      },
      unregisterProvider(name) {
        mock.unregistered.push(name);
        mock.providers.delete(name);
      },
      registerCommand(_name, def) {
        mock.commandHandler = def.handler;
        mock.getArgumentCompletions = def.getArgumentCompletions;
      },
      on() {
        // Not used in command tests.
      },
    },
  };
  if (withSetModel) {
    mock.api.setModel = async (model) => {
      mock.setModelCalls.push(model);
      return setModelResult;
    };
  }
  return mock;
}

interface MockCtxOptions {
  mode?: string;
  inputs?: (string | undefined)[];
  selects?: (string | undefined)[];
  confirms?: boolean[];
  modelRegistry?: PiModelRegistry;
  model?: { provider: string; id: string };
  sessionManager?: { getSessionId(): string };
}

function createMockCtx(options: MockCtxOptions = {}) {
  const notifications: RecordedNotification[] = [];
  const inputPrompts: string[] = [];
  const inputCalls: { prompt: string; defaultValue: string | undefined }[] = [];
  const selectPrompts: { prompt: string; options: string[] }[] = [];
  const confirmPrompts: string[] = [];
  const inputQueue = [...(options.inputs ?? [])];
  const selectQueue = [...(options.selects ?? [])];
  const confirmQueue = [...(options.confirms ?? [])];

  const ctx: PiCommandContext = {
    mode: options.mode ?? "tui",
    ...(options.model ? { model: options.model } : {}),
    ...(options.modelRegistry ? { modelRegistry: options.modelRegistry } : {}),
    ...(options.sessionManager ? { sessionManager: options.sessionManager } : {}),
    ui: {
      notify(msg, level) {
        notifications.push({ msg, level });
      },
      async input(prompt, defaultValue) {
        inputPrompts.push(prompt);
        inputCalls.push({ prompt, defaultValue });
        if (inputQueue.length === 0) return defaultValue;
        return inputQueue.shift();
      },
      async select(prompt, opts) {
        selectPrompts.push({ prompt, options: opts });
        if (selectQueue.length === 0) return undefined;
        return selectQueue.shift();
      },
      async confirm(prompt) {
        confirmPrompts.push(prompt);
        if (confirmQueue.length === 0) return false;
        return confirmQueue.shift() ?? false;
      },
    },
  };

  return {
    ctx,
    notifications,
    inputPrompts,
    inputCalls,
    selectPrompts,
    confirmPrompts,
  };
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeModel(
  overrides: Partial<MappedBasaltModel> & { id: string },
): MappedBasaltModel {
  const { id, ...rest } = overrides;
  return {
    raw: { id },
    config: {
      id,
      name: id,
      type: "chat",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32768,
      maxTokens: 16384,
    },
    hasVideo: false,
    hasImage: false,
    supportedEfforts: [],
    defaultEffort: null,
    status: "loaded",
    asleep: false,
    ...rest,
  };
}

const tempDirs: string[] = [];

function createTempPaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-basalt-cmd-test-"));
  tempDirs.push(dir);
  return {
    dir,
    globalPath: path.join(dir, "basalt.json"),
    projectPath: path.join(dir, "project-basalt.json"),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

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
          raw: { id: "qwen3-vl", running: 2, queued: 1 },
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
        { id: "broken-model", status: { value: "failed", error: "OOM" } },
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
      if (parsed.pathname === "/metrics") {
        return jsonResponse({
          live: { tok_s: 12.3, slots: { total: 2, active: 0, queue_depth: 0 } },
        });
      }
      if (parsed.pathname === "/v1/load" && init?.method === "POST") {
        modelStatus = "loaded";
        return jsonResponse({ status: "loaded" });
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
      fetchImpl: async () => {
        if (mode === "network") throw new TypeError("fetch failed");
        if (mode === "timeout") throw new DOMException("timeout", "TimeoutError");
        if (mode === "auth") return jsonResponse({}, 401);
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
    assert.match(await refresh("timeout"), /timed out after 1200 ms/);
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
      return jsonResponse({ status: "ok" });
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
        return jsonResponse({ status: "ok", api_key: true });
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
      fetchImpl: async (url) => String(url).startsWith(server.baseUrl)
        ? jsonResponse({ data: [{ id: "qwen" }] })
        : jsonResponse({}, 503),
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
    assert.ok(ctx.confirmPrompts[0]?.includes("[REDACTED]"));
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
      fetchImpl: async () => jsonResponse({ data: [{ id: "qwen" }] }),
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
      fetchImpl: async () => jsonResponse({ data: [{ id: "qwen3" }] }),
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

      if (parsed.pathname === "/v1/load" && method === "POST") {
        await pending;
        modelStatus = "loaded";
        return jsonResponse({ status: "loaded" });
      }
      if (parsed.pathname === "/v1/unload" && method === "POST") {
        modelStatus = "unloaded";
        return jsonResponse({ status: "unloaded" });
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
    await mockPi.commandHandler("load local/qwen3-8b", loadCtx.ctx);
    assert.equal(requests[0]?.method, "POST");
    assert.equal(requests[0]?.path, "/v1/load");
    assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), {
      model: "qwen3-8b",
    });
    assert.equal(requests.length, 1);
    assert.match(loadCtx.notifications[0]?.msg ?? "", /Loading/);
    finishLoad();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(requests[1]?.method, "GET");
    assert.equal(requests[1]?.path, "/v1/models");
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
    assert.equal(requests[1]?.path, "/v1/models");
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
    assert.deepEqual(events.slice(3), [
      "POST 8081/wake",
      "GET 8080/v1/models",
    ]);
    assert.deepEqual(JSON.parse(requests[2]?.body ?? "{}"), { model: "qwen3-8b" });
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
      fetchImpl: async () => jsonResponse({ data: [{ id: "qwen" }] }),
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
    const fetchImpl: typeof fetch = async () => jsonResponse({ data: [{ id: "qwen" }] });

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
      if (url.endsWith("/health")) return jsonResponse({ status: "ok" });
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
      fetchImpl: async () => {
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
      fetchImpl: async () => jsonResponse({ data: [{ id: "b" }] }),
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
        if (new URL(url).hostname === "slow.example") {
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
      fetchImpl: async () => jsonResponse({ data: [{ id: "other" }] }),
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
        if (url.endsWith("/health")) return jsonResponse({ status: "ok" });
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
        fetchImpl: async () => jsonResponse({ data: [{ id: "newer" }] }),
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
        fetchImpl: async () => jsonResponse({ data: [{ id: "newer" }] }),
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
        if (url.endsWith("/v1/unload") && init?.method === "POST") {
          return jsonResponse({ status: "unloaded" });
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
        fetchImpl: async () => jsonResponse({ data: [{ id: "qwen3-8b", status: { value: "unloaded" } }] }),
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
      if (url.endsWith("/health")) return jsonResponse({ status: "ok" });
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
      if (url.endsWith("/health")) return jsonResponse({ status: "ok" });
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
      fetchImpl: async () => jsonResponse({ data: [{ id: "qwen" }] }),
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

describe("/basalt ping", () => {
  it("probes configured servers in order and reports one line per server", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "alpha", baseUrl: "http://alpha.example:8080" },
        { name: "beta", baseUrl: "http://beta.example:8080" },
        { name: "gamma", baseUrl: "http://gamma.example:8080" },
      ],
    }));

    const healthPaths: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      healthPaths.push(parsed.pathname);
      if (parsed.hostname === "alpha.example") {
        return jsonResponse({ status: "ok", model: "Qwen4-pi", loaded: true });
      }
      if (parsed.hostname === "beta.example") {
        return jsonResponse({ loading: true });
      }
      return jsonResponse({}, 401);
    };

    const mock = createMockPi();
    // Empty runtime state: ping must fall back to the loaded config.
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    // gamma failed but not every server did, so the report stays info-level.
    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    const idxAlpha = msg.indexOf("alpha:");
    const idxBeta = msg.indexOf("beta:");
    const idxGamma = msg.indexOf("gamma:");
    assert.ok(idxAlpha >= 0 && idxAlpha < idxBeta && idxBeta < idxGamma, "configured order preserved");
    assert.match(msg, /alpha: ok · \d+ms · model Qwen4-pi · loaded/);
    assert.match(msg, /beta: ok · \d+ms · loading/);
    assert.match(msg, /gamma: HTTP 401/);
    assert.deepEqual(healthPaths, ["/health", "/health", "/health"]);
  });

  it("reports an HTTP 503 starting health payload as starting, not an error", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "booting", baseUrl: "http://booting.example:8080" }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: async () => jsonResponse({ status: "starting", service: "basalt" }, 503),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /booting: starting · \d+ms/);
  });

  it("classifies failures and warns when every server fails", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "slow", baseUrl: "http://slow.example:8080", timeoutMs: 100 },
        { name: "down", baseUrl: "http://down.example:8080" },
        { name: "denied", baseUrl: "http://denied.example:8080" },
      ],
    }));

    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "slow.example") throw new DOMException("timed out", "TimeoutError");
      if (host === "down.example") throw new TypeError("fetch failed");
      return jsonResponse({}, 403);
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /slow: timeout/);
    assert.match(msg, /down: network error/);
    assert.match(msg, /denied: HTTP 403/);
  });

  it("reports aborted probes neutrally when the command signal is aborted", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "http://gpu.example:8080" }],
    }));

    const controller = new AbortController();
    controller.abort();
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      signal: controller.signal,
      fetchImpl: async () => jsonResponse({ status: "ok" }),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /gpu: aborted/);
    assert.doesNotMatch(ctx.notifications[0]?.msg ?? "", /timeout|failed|error/i);
  });

  it("reports no servers when nothing is configured", async () => {
    const paths = createTempPaths();
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {} });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(
      ctx.notifications[0]?.msg ?? "",
      /No Basalt servers configured\. Run \/basalt add or set BASALT_URL\./,
    );
  });

  it("prefers the loaded config and excludes disabled servers", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "alpha", baseUrl: "http://alpha.example:8080" },
        { name: "off", baseUrl: "http://off.example:8080", enabled: false },
      ],
    }));
    // Runtime state must not shadow the config.
    const state = createRuntimeState();
    state.results.set("stale", {
      server: { name: "stale", baseUrl: "http://stale.example:8080" },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });

    const probedHosts: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      probedHosts.push(new URL(String(input)).hostname);
      return jsonResponse({ status: "ok" });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.deepEqual(probedHosts, ["alpha.example"], "only enabled config servers are probed");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /alpha: ok · \d+ms/);
    assert.doesNotMatch(msg, /off|stale/);
  });

  it("falls back to runtime state only when the config cannot be loaded, excluding disabled servers and api keys", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "cfg", baseUrl: "http://cfg.example:8080" }],
    }));
    // A project entry with credentials makes loadConfig throw.
    fs.writeFileSync(paths.projectPath, JSON.stringify({
      servers: [{ name: "proj", baseUrl: "https://proj.example.com", apiKey: "nope" }],
    }));

    const secret = "sk-ping-secret-123456";
    const state = createRuntimeState();
    state.results.set("local", {
      server: { name: "local", baseUrl: "http://127.0.0.1:8080", apiKey: secret },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });
    state.results.set("off", {
      server: { name: "off", baseUrl: "http://off.example:8080", enabled: false },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });

    const probedHosts: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      probedHosts.push(new URL(String(input)).hostname);
      return jsonResponse({ status: "ok", model: "m1", loaded: true });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    // Only the enabled runtime-state server is probed: disabled entries and
    // config-only servers are excluded.
    assert.deepEqual(probedHosts, ["127.0.0.1"]);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /local: ok · \d+ms · model m1 · loaded/);
    assert.doesNotMatch(msg, /off|cfg/);
    assert.equal(msg.includes(secret), false, "api keys are never echoed");
  });

  it("clamps and sanitizes malformed health bodies without throwing", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "weird", baseUrl: "http://weird.example:8080" },
        { name: "junk", baseUrl: "http://junk.example:8080" },
      ],
    }));

    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "weird.example") {
        // Control characters, an overlong status, and non-string model/flags.
        return jsonResponse({
          status: `ok\r\n${"x".repeat(200)}\u0000tail`,
          model: 42,
          loaded: "yes",
        });
      }
      // Non-string status falls back to "ok".
      return jsonResponse({ status: 123, model: null });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    const msg = ctx.notifications[0]?.msg ?? "";
    // Exactly one line per server: no control characters or newlines leak.
    assert.equal(msg.split("\n").length, 2);
    assert.equal(/[\x00-\x08\x0b-\x1f\x7f\t\r]/.test(msg), false);
    // The echoed status is capped and the non-string model is dropped.
    assert.match(msg, /weird: ok x+ · \d+ms/);
    assert.equal(msg.includes("x".repeat(100)), false, "status capped to 80 chars");
    assert.doesNotMatch(msg, /model|loaded/);
    assert.match(msg, /junk: ok · \d+ms/);
  });

  it("collapses C1 controls and keeps echoed health text surrogate-safe", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "weird", baseUrl: "http://weird.example:8080" }],
    }));
    const longModel = "x" + "🤖".repeat(45);
    const fetchImpl: typeof fetch = async () =>
      jsonResponse({ status: "ok\u009b", model: longModel });

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);
    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.equal(/[\u0080-\u009f]/.test(msg), false);
    assert.equal(hasLoneSurrogate(msg), false);
  });

  it("does not repeat loading when the health status is already loading", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "booting", baseUrl: "http://booting.example:8080" }],
    }));
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: async () => jsonResponse({ status: "loading", loading: true }, 503),
    });
    assert.ok(mock.commandHandler);
    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /booting: loading · \d+ms$/m);
    assert.equal((msg.match(/loading/g) ?? []).length, 1);
  });

  it("surfaces paused, active swap, loaded_models and startup/message details", async () => {
    const paths = createTempPaths();
    const servers = [
      { name: "busy", baseUrl: "http://busy.example:8080" },
      { name: "multi", baseUrl: "http://multi.example:8080" },
      { name: "single", baseUrl: "http://single.example:8080" },
      { name: "starting", baseUrl: "http://starting.example:8080" },
      { name: "loading", baseUrl: "http://loading.example:8080" },
    ];
    fs.writeFileSync(paths.globalPath, JSON.stringify({ servers }));

    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      switch (host) {
        case "busy.example":
          return jsonResponse({
            status: "ok",
            paused: true,
            swap: { from: "old", to: "new", phase: "loading", elapsed_s: 1.2, waiting: 0 },
          });
        case "multi.example":
          return jsonResponse({ status: "ok", loaded_models: ["alpha", "beta"], loaded: true });
        case "single.example":
          return jsonResponse({ status: "ok", loaded_models: [{ id: "one" }] });
        case "starting.example":
          return jsonResponse({
            status: "starting",
            startup: {
              state: "starting",
              total: 3,
              checked: 1,
              failed: [{ model: "bad", error: "boom" }],
            },
          });
        default:
          return jsonResponse({
            status: "loading",
            progress: 0.3,
            message: "loading the model's\nweights",
          }, 503);
      }
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /busy: ok · \d+ms · paused · swapping/);
    assert.match(msg, /multi: ok · \d+ms · 2 loaded/);
    assert.match(msg, /single: ok · \d+ms · model one/);
    assert.match(msg, /starting: starting · \d+ms · checking 1\/3 · 1 failed/);
    assert.match(msg, /loading: loading · \d+ms · loading the model's weights/);
  });

  it("ignores idle swap values and sanitizes malformed health details", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "idle", baseUrl: "http://idle.example:8080" },
        { name: "junk", baseUrl: "http://junk.example:8080" },
      ],
    }));

    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "idle.example") {
        return jsonResponse({
          status: "ok",
          paused: "true",
          swap: { from: null, to: null, phase: "idle" },
          loaded_models: "not-an-array",
          startup: 42,
        });
      }
      return jsonResponse({
        status: "ok",
        loaded_models: ["\u0000", 42, { id: "valid\nname" }, { name: "\u0000" }],
        swap: { phase: "static" },
      });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /idle: ok · \d+ms$/m);
    assert.match(msg, /junk: ok · \d+ms · model valid name$/m);
    assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(msg), false);
  });

  it("bounds probe concurrency to 4", async () => {
    const paths = createTempPaths();
    const servers = ["s1", "s2", "s3", "s4", "s5", "s6", "s7"].map((name) => ({
      name,
      baseUrl: `http://${name}.example:8080`,
    }));
    fs.writeFileSync(paths.globalPath, JSON.stringify({ servers }));

    let inFlight = 0;
    let maxInFlight = 0;
    const fetchImpl: typeof fetch = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return jsonResponse({ status: "ok" });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("ping", ctx.ctx);

    assert.ok(maxInFlight <= 4, `concurrency bounded to 4 (saw ${maxInFlight})`);
    assert.equal((ctx.notifications[0]?.msg ?? "").split("\n").length, 7);
  });
});

describe("/basalt doctor", () => {
  function healthyFetch(): typeof fetch {
    return async () => jsonResponse({ status: "ok", model: "qwen", loaded: true });
  }

  it("reports an empty server list without failing", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({ servers: [] }));
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);
    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /\n\n  Servers\n    · none configured\n/);
  });

  it("reports config files, BASALT_URL, servers, credentials and health", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        {
          name: "gpu",
          baseUrl: "https://gpu.example.com",
          apiKey: "$GPU_KEY",
          headers: { "X-Custom": "literal-header-value" },
        },
        { name: "offline", baseUrl: "http://127.0.0.1:9" },
      ],
    }));
    fs.writeFileSync(paths.projectPath, JSON.stringify({
      servers: [{ name: "proj", baseUrl: "https://proj.example.com" }],
    }));

    const gpuServer = { name: "gpu", baseUrl: "https://gpu.example.com" };
    const state = createRuntimeState();
    state.results.set("gpu", {
      server: gpuServer,
      ok: true,
      latencyMs: 5,
      models: [makeModel({ id: "qwen", status: "loaded" })],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    });
    state.registeredProviders.add("gpu");

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: { GPU_KEY: "env-secret-value" },
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.ok(msg.includes(paths.globalPath), "global config path reported");
    assert.ok(msg.includes(paths.projectPath), "project config path reported");
    // Pin the aligned doctor layout: 4-space indent, label padded to 15
    // columns plus one space, state column padded to 12 columns plus two.
    const expectedGlobalRow =
      `    ${"Global config".padEnd(15)} ${"✓ found".padEnd(12)}  ${paths.globalPath}`;
    const expectedProjectRow =
      `    ${"Project config".padEnd(15)} ${"✓ found".padEnd(12)}  ${paths.projectPath}`;
    assert.ok(msg.includes(expectedGlobalRow), "aligned global config row present");
    assert.ok(msg.includes(expectedProjectRow), "aligned project config row present");
    // The state column aligns: both paths start at the same column.
    assert.equal(
      expectedGlobalRow.indexOf(paths.globalPath),
      expectedProjectRow.indexOf(paths.projectPath),
    );
    assert.match(msg, /\n\n  Servers\n/);
    assert.match(msg, /\n\n  Runtime\n/);
    assert.match(msg, /Global config\s+.*✓ found/);
    assert.match(msg, /Project config\s+.*✓ found/);
    assert.match(msg, /BASALT_URL\s+· absent/);
    // Server blocks: 4-space heading, 6-space detail rows with labels padded
    // to 12 columns plus one space, so values align at least two spaces after
    // the longest label.
    assert.ok(msg.includes("    gpu  global · enabled"), "server heading indented 4");
    const credLine = msg.split("\n").find((l) => l.startsWith("      Credentials")) ?? "";
    assert.ok(
      credLine.startsWith("      Credentials  apiKey reference resolved (env set)"),
      "credentials value starts two spaces after the label",
    );
    const healthLine = msg.split("\n").find((l) => l.startsWith("      Health")) ?? "";
    assert.match(healthLine, /^      Health\s+✓ ok · \d+ms$/);
    assert.equal(healthLine.indexOf("✓"), credLine.indexOf("apiKey"), "detail values align");
    assert.match(msg, /Credentials\s+apiKey reference resolved \(env set\); header "X-Custom" literal \(hidden\)/);
    assert.match(msg, /gpu\s+global · enabled/);
    assert.match(msg, /Credentials\s+none/);
    assert.match(msg, /proj\s+project · enabled/);
    assert.match(msg, /Health\s+✓ ok · \d+ms/);
    assert.match(msg, /Models\s+1 model discovered · provider registered/);
    assert.match(msg, /Node\s+v[\d.]+\s+✓ ok \(requires >=22\.18\)/);
    // Grouped sections: title at column 0, indented headers, blank lines kept
    // but never load-bearing.
    assert.match(msg, /Basalt: Diagnostics\n  Config\n/);
    assert.match(msg, /^  Servers$/m);
    assert.match(msg, /^  Runtime$/m);
    assert.match(msg, /\n\n  Servers\n/);
    assert.match(msg, /    Global config\s+ /);
    assert.match(msg, /    BASALT_URL\s+ /);
    // Secret values and reference syntax must never be echoed.
    assert.equal(msg.includes("env-secret-value"), false);
    assert.equal(msg.includes("literal-header-value"), false);
    assert.equal(msg.includes("$GPU_KEY"), false);
  });

  it("flags unresolved secret references with a warning level", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com", apiKey: "$MISSING_KEY" }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    assert.match(ctx.notifications[0]?.msg ?? "", /Credentials\s+apiKey reference unresolved \(env missing\)/);
  });

  it("never executes !command secret references", async () => {
    const paths = createTempPaths();
    const marker = path.join(paths.dir, "doctor-executed-marker.txt");
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        apiKey: `!echo executed > ${marker}`,
        headers: { "X-Token": `!echo executed2 > ${marker}` },
      }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    // The marker file must never appear: doctor classifies references only.
    assert.equal(fs.existsSync(marker), false, "!command secrets are never run");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /apiKey command reference \(not run\)/);
    assert.match(msg, /header "X-Token" command reference \(not run\)/);
    // Command references are not failures on their own.
    assert.equal(ctx.notifications[0]?.level, "info");
  });

  it("labels env-set vs env-missing references", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        apiKey: "$SET_KEY",
        headers: { "X-Tok": "$MISSING_TOK" },
      }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: { SET_KEY: "present-value" },
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "warning", "an unresolved reference fails doctor");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /apiKey reference resolved \(env set\)/);
    assert.match(msg, /header "X-Tok" reference unresolved \(env missing\)/);
    assert.equal(msg.includes("present-value"), false, "resolved values are never printed");
  });

  it("does not probe disabled servers and skips their health", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "gpu", baseUrl: "https://gpu.example.com" },
        { name: "off", baseUrl: "http://off.example:8080", enabled: false },
      ],
    }));

    const probedHosts: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      probedHosts.push(new URL(String(input)).hostname);
      return jsonResponse({ status: "ok" });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.deepEqual(probedHosts, ["gpu.example.com"], "disabled servers are never probed");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /off\s+global · disabled/);
    assert.match(msg, /Health\s+skipped \(disabled\)/);
    assert.match(msg, /Models\s+skipped \(disabled\)/);
    // A disabled server alone must not fail doctor.
    assert.equal(ctx.notifications[0]?.level, "info");
  });

  it("flags a discovery authentication failure as a warning in the Models row", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }));
    const state = createRuntimeState();
    state.results.set("gpu", {
      server: { name: "gpu", baseUrl: "https://gpu.example.com" },
      ok: false,
      error: "Authentication failed (HTTP 401)",
      errorCode: "auth",
      latencyMs: 2,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Health\s+✓ ok · \d+ms/);
    assert.match(msg, /Models\s+✕ authentication failed · provider not registered/);
    assert.doesNotMatch(msg, /0 models discovered/);
  });

  it("reports servers that were never synced", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Health\s+✓ ok · \d+ms/);
    assert.match(msg, /Models\s+not synced yet · run \/basalt refresh/);
  });

  it("flags an invalid BASALT_URL without echoing the value", async () => {
    const paths = createTempPaths();
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: { BASALT_URL: "not a url at all" },
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /BASALT_URL\s+✕ present \(invalid URL\)/);
    assert.equal(msg.includes("not a url"), false, "the raw value is never echoed");
  });

  it("fails on unexpected health statuses but tolerates loading/starting", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "degraded", baseUrl: "http://degraded.example:8080" },
        { name: "booting", baseUrl: "http://booting.example:8080" },
      ],
    }));

    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "degraded.example") return jsonResponse({ status: "degraded" });
      return jsonResponse({ status: "starting" });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "warning", "a non-ok status fails doctor");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Health\s+✕ degraded · \d+ms/);
    assert.match(msg, /Health\s+◐ starting · \d+ms/);
  });

  it("treats HTTP 503 starting health payloads as healthy", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "booting", baseUrl: "http://booting.example:8080" }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: async () => jsonResponse({ status: "starting", service: "basalt" }, 503),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /Health\s+◐ starting · \d+ms/);
  });

  it("treats loading health statuses as healthy", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "booting", baseUrl: "http://booting.example:8080" }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: async () => jsonResponse({ status: "loading" }),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /Health\s+◐ loading · \d+ms/);
  });

  it("stays neutral when the command signal is aborted", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }));

    const controller = new AbortController();
    controller.abort();
    let healthCalls = 0;
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      signal: controller.signal,
      fetchImpl: async () => {
        healthCalls += 1;
        return jsonResponse({ status: "ok" });
      },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(healthCalls, 0, "aborted doctor performs no probes");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info", "aborted work is neutral");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.doesNotMatch(msg, /[Hh]ealth/);
    assert.match(msg, /gpu\s+global · enabled/);
    assert.match(msg, /Credentials\s+none/);
  });

  it("reports invalid config files without throwing", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, "{ this is not valid json", "utf8");

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Global config\s+.*✕ invalid/);
    assert.match(msg, /Invalid JSON/);
    // The merged server list is unusable: report it and skip per-server output.
    assert.match(msg, /    ✕ server list invalid \(Invalid JSON/);
    // Runtime reporting still runs when the server list is unusable.
    assert.match(msg, /^  Runtime$/m);
    assert.match(msg, /Node\s+v[\d.]+/);
  });

  it("warns about literal credentials over plain HTTP without echoing them", async () => {
    const paths = createTempPaths();
    const secret = "sk-literal-doctor-key";
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "http://gpu.example.com", apiKey: secret }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Credentials\s+apiKey literal \(hidden\)/);
    assert.match(msg, /Warning\s+gpu sends credentials over plain HTTP \(gpu\.example\.com\)\. Use HTTPS\./);
    assert.ok(
      msg.indexOf("Models") < msg.indexOf("Warning"),
      "Warning row follows Models in the server block",
    );
    assert.equal(msg.includes(secret), false);
  });

  it("shows paused, swapping and starting/loading details in health rows", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "paused", baseUrl: "http://paused.example:8080" },
        { name: "swapping", baseUrl: "http://swapping.example:8080" },
        { name: "starting", baseUrl: "http://starting.example:8080" },
        { name: "loading", baseUrl: "http://loading.example:8080" },
      ],
    }));

    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      switch (host) {
        case "paused.example":
          return jsonResponse({ status: "ok", paused: true });
        case "swapping.example":
          return jsonResponse({
            status: "ok",
            swap: { from: "old", to: "new", phase: "unloading", elapsed_s: 0.4, waiting: 1 },
          });
        case "starting.example":
          return jsonResponse({
            status: "starting",
            startup: { state: "starting", total: 4, checked: 2, failed: [] },
          }, 503);
        default:
          return jsonResponse({ status: "loading", message: "waking\nmodel" }, 503);
      }
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Health\s+◐ ok · \d+ms · paused/);
    assert.match(msg, /Health\s+◐ ok · \d+ms · swapping/);
    assert.match(msg, /Health\s+◐ starting · \d+ms · checking 2\/4/);
    assert.match(msg, /Health\s+◐ loading · \d+ms · waking model/);
  });

  it("ignores idle swap values and sanitizes malformed doctor health details", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "idle", baseUrl: "http://idle.example:8080" },
        { name: "weird", baseUrl: "http://weird.example:8080" },
      ],
    }));

    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "idle.example") {
        return jsonResponse({
          status: "ok",
          paused: false,
          swap: { phase: "idle" },
          startup: { checked: "1", total: null, failed: "no" },
        });
      }
      return jsonResponse({
        status: "starting",
        message: "loading\u0000\nweights\u009b" + "x".repeat(200),
        startup: { checked: 1, total: 2 },
      });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), { ...paths, env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Health\s+✓ ok · \d+ms$/m);
    assert.match(msg, /Health\s+◐ starting · \d+ms · loading weights x+/);
    assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(msg), false);
    assert.equal(msg.includes("x".repeat(100)), false, "health detail capped");
  });

  it("shows a Controls row only when webUrl differs from baseUrl", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        {
          name: "split",
          baseUrl: "http://127.0.0.1:8080",
          webUrl: "http://127.0.0.1:8081/v1/",
        },
        {
          name: "same",
          baseUrl: "http://127.0.0.1:8082",
          webUrl: "http://127.0.0.1:8082/v1/",
        },
        { name: "single", baseUrl: "http://127.0.0.1:8083" },
      ],
    }));
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);
    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /      Controls     http:\/\/127\.0\.0\.1:8081$/m);
    assert.equal((msg.match(/^\s*Controls\s+/gm) ?? []).length, 1);
    assert.equal(msg.includes("8082/v1"), false);
    assert.equal(msg.includes("8083"), false);
  });

  it("warns about credentials over plain HTTP on a separate webUrl", async () => {
    const paths = createTempPaths();
    const secret = "sk-literal-doctor-web-key";
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        webUrl: "http://web.example.com:9000",
        apiKey: secret,
      }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications[0]?.level, "warning");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Warning\s+gpu sends credentials over plain HTTP \(web\.example\.com:9000\)\. Use HTTPS\./);
    assert.equal(msg.includes(secret), false);
  });

  it("shows only the BASALT_URL host and the fallback server origin", async () => {
    const paths = createTempPaths();
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: { BASALT_URL: "https://env.example.com" },
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /BASALT_URL\s+✓ present \(env\.example\.com\)/);
    assert.match(msg, /basalt\s+BASALT_URL · enabled/);
  });

  it("flags BASALT_URL values that normalizeBaseUrl refuses without echoing them", async () => {
    const cases: Array<[string, string]> = [
      ["http://user:pass@env.example.com", "embedded credentials"],
      ["https://env.example.com/v1?token=abc", "query parameters"],
      ["ftp://env.example.com", "non-HTTP protocol"],
    ];
    for (const [value, label] of cases) {
      const paths = createTempPaths();
      const mock = createMockPi();
      registerBasaltCommand(mock.api, createRuntimeState(), {
        ...paths,
        env: { BASALT_URL: value },
        fetchImpl: healthyFetch(),
      });
      assert.ok(mock.commandHandler);

      const ctx = createMockCtx();
      await mock.commandHandler("doctor", ctx.ctx);

      assert.equal(ctx.notifications.length, 1, label);
      assert.equal(ctx.notifications[0]?.level, "warning", label);
      const msg = ctx.notifications[0]?.msg ?? "";
      assert.match(msg, /BASALT_URL\s+✕ present \(invalid URL\)/, label);
      assert.equal(msg.includes(value), false, `${label}: raw value never echoed`);
      assert.equal(msg.includes("user:pass"), false, label);
      assert.equal(msg.includes("token=abc"), false, label);
    }
  });

  it("classifies malformed env references and a bare ! as literals", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        apiKey: "${UNBALANCED",
        headers: {
          "X-Open": "$UNBALANCED}",
          "X-Bare": "!",
        },
      }],
    }));

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: { UNBALANCED: "env-secret-value" },
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /apiKey literal \(hidden\)/);
    assert.match(msg, /header "X-Open" literal \(hidden\)/);
    assert.match(msg, /header "X-Bare" literal \(hidden\)/);
    assert.doesNotMatch(msg, /reference resolved|reference unresolved/);
    assert.doesNotMatch(msg, /command reference/);
    assert.equal(msg.includes("env-secret-value"), false);
    assert.equal(ctx.notifications[0]?.level, "info", "literals never fail doctor");
  });

  it("stays neutral when the signal aborts during health probes", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "https://gpu.example.com" }],
    }));

    const controller = new AbortController();
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      signal: controller.signal,
      fetchImpl: async () => {
        // Abort while the probe is in flight: the request rejects and the run
        // must stay neutral instead of reporting health timeout.
        controller.abort();
        throw new Error("aborted");
      },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("doctor", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info", "mid-flight abort is neutral");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.doesNotMatch(msg, /[Hh]ealth/);
    assert.match(msg, /gpu\s+global · enabled/);
  });

  it("warns when the Node version is below the requirement", async () => {
    const paths = createTempPaths();
    const originalNodeVersion = process.versions.node;
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl: healthyFetch(),
    });
    assert.ok(mock.commandHandler);

    try {
      // process.versions.node is read-only but configurable on supported runtimes.
      Object.defineProperty(process.versions, "node", {
        value: "20.10.0",
        configurable: true,
        writable: false,
      });
      const ctx = createMockCtx();
      await mock.commandHandler("doctor", ctx.ctx);
      assert.equal(ctx.notifications[0]?.level, "warning");
      assert.match(ctx.notifications[0]?.msg ?? "", /Node\s+v20\.10\.0\s+✕ below the required >=22\.18/);
    } finally {
      Object.defineProperty(process.versions, "node", {
        value: originalNodeVersion,
        configurable: true,
        writable: false,
      });
    }
  });
});

describe("/basalt status metrics", () => {
  function makeStatusState(names: string[], disabledNames: string[] = []): BasaltRuntimeState {
    const state = createRuntimeState();
    for (const name of [...names, ...disabledNames]) {
      state.results.set(name, {
        server: {
          name,
          baseUrl: `http://${name}.example:8080`,
          ...(disabledNames.includes(name) ? { enabled: false } : {}),
        },
        ok: true,
        latencyMs: 5,
        models: [makeModel({ id: `${name}-m`, status: "loaded" })],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 1,
        syncedAt: Date.now(),
      });
    }
    return state;
  }

  it("fetches metrics for enabled servers with bounded concurrency", async () => {
    const state = makeStatusState(["s1", "s2", "s3", "s4", "s5", "s6"], ["off"]);

    let inFlight = 0;
    let maxInFlight = 0;
    const metricsHosts: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/metrics") {
        metricsHosts.push(parsed.hostname);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return jsonResponse({
          machine: { gpu: { used_mib: 18432, total_mib: 24576, temp_c: 43, util_pct: 12 } },
        });
      }
      return jsonResponse({ status: "ok" });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("status", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.equal(metricsHosts.length, 6, "disabled servers are skipped");
    assert.equal(metricsHosts.includes("off.example"), false);
    assert.ok(maxInFlight <= 4, `concurrency bounded to 4 (saw ${maxInFlight})`);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /VRAM \[████████░░\] 75% · 18\.0\/24\.0 GiB/);
    assert.match(msg, /43°C/);
    assert.doesNotMatch(msg, /VRAM unavailable/);
  });

  it("renders the list gracefully when metrics fail without extra notifications", async () => {
    const state = makeStatusState(["ok-server", "bad-server"]);

    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/metrics") {
        if (parsed.hostname === "bad-server.example") {
          return jsonResponse({}, 401);
        }
        return jsonResponse({ machine: { gpu: { used_mib: 1024, total_mib: 2048 } } });
      }
      return jsonResponse({ status: "ok" });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("status", ctx.ctx);

    // Exactly one notification: metrics failures never emit their own.
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /VRAM \[█████░░░░░\] 50% · 1\.0\/2\.0 GiB/);
    assert.match(msg, /VRAM unavailable \(HTTP 401\)/);
  });

  it("humanizes metrics failures into short secret-free reasons", async () => {
    const state = makeStatusState(["http500", "neterr", "timedout", "badsecret"]);

    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname !== "/metrics") return jsonResponse({ status: "ok" });
      switch (parsed.hostname) {
        case "http500.example":
          return jsonResponse({}, 500);
        case "neterr.example":
          throw new TypeError("boom-socket-detail");
        case "timedout.example":
          throw new DOMException("timed out", "TimeoutError");
        default:
          return jsonResponse({});
      }
    };

    // A failing !command secret resolution never reaches fetch and must
    // become the generic "error" reason.
    const server = state.results.get("badsecret");
    if (server) {
      server.server.apiKey = "!exit 1";
    }

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("status", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /VRAM unavailable \(HTTP 500\)/);
    assert.match(msg, /VRAM unavailable \(network error\)/);
    assert.match(msg, /VRAM unavailable \(timeout\)/);
    assert.match(msg, /VRAM unavailable \(error\)/);
    // Internal failure details must never leak into the rendered reason.
    assert.equal(msg.includes("boom-socket-detail"), false);
  });

  it("renders no VRAM lines when the command signal is aborted", async () => {
    const state = makeStatusState(["gpu"]);
    const controller = new AbortController();
    controller.abort();

    let metricsCalls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/metrics") metricsCalls += 1;
      return jsonResponse({ machine: { gpu: { used_mib: 100, total_mib: 200 } } });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl, signal: controller.signal });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("status", ctx.ctx);

    assert.equal(metricsCalls, 0, "aborted status performs no metrics requests");
    assert.equal(ctx.notifications.length, 1);
    assert.doesNotMatch(ctx.notifications[0]?.msg ?? "", /VRAM/);
    assert.match(ctx.notifications[0]?.msg ?? "", /\[gpu\]/);
  });

  it("caps the metrics request timeout at 5 seconds", async (t) => {
    const state = makeStatusState(["slow"]);
    const slowServer = state.results.get("slow");
    if (slowServer) {
      slowServer.server.timeoutMs = 600_000;
    }

    const observedTimeouts: number[] = [];
    const originalTimeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, "timeout", (ms?: number) => {
      observedTimeouts.push(ms ?? -1);
      return originalTimeout.call(AbortSignal, ms ?? 5000);
    });

    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/metrics") {
        return jsonResponse({ machine: { gpu: { used_mib: 100, total_mib: 200 } } });
      }
      return jsonResponse({ status: "ok" });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("status", ctx.ctx);

    assert.ok(
      observedTimeouts.includes(5000),
      "the metrics request runs with the capped 5000ms timeout",
    );
    assert.equal(
      observedTimeouts.includes(600_000),
      false,
      "a long server timeout never reaches the request",
    );
    assert.match(ctx.notifications[0]?.msg ?? "", /VRAM \[█████░░░░░\] 50% · 0\.1\/0\.2 GiB/);
  });

  it("renders no VRAM lines when the signal aborts during metrics requests", async () => {
    const state = makeStatusState(["gpu"]);
    const controller = new AbortController();

    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/metrics") {
        // Abort while the metrics request is in flight: its failure must not
        // surface as a VRAM error line.
        controller.abort();
        throw new Error("aborted");
      }
      return jsonResponse({ status: "ok" });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl, signal: controller.signal });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("status", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.doesNotMatch(msg, /VRAM/);
    assert.match(msg, /\[gpu\]/);
  });

  it("shows the compact catalog for list while status keeps the rich view", async () => {
    const state = makeStatusState(["gpu"]);
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/metrics") {
        return jsonResponse({ machine: { gpu: { used_mib: 1024, total_mib: 2048 } } });
      }
      return jsonResponse({ status: "ok" });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const listCtx = createMockCtx();
    await mock.commandHandler("list", listCtx.ctx);
    const listMsg = listCtx.notifications[0]?.msg ?? "";
    assert.match(listMsg, /\[gpu\] · 1 model/);
    assert.doesNotMatch(listMsg, /VRAM/);
    assert.doesNotMatch(listMsg, /api=openai-completions/);

    const statusCtx = createMockCtx();
    await mock.commandHandler("status", statusCtx.ctx);
    const statusMsg = statusCtx.notifications[0]?.msg ?? "";
    assert.match(statusMsg, /\[gpu\] http:\/\/gpu\.example:8080/);
    assert.match(statusMsg, /VRAM/);
    assert.match(statusMsg, /no-reasoning/);
  });

  it("keeps list fast without fetching metrics", async () => {
    const state = makeStatusState(["fast"]);
    let metricsCalls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/metrics") metricsCalls += 1;
      return jsonResponse({ status: "ok" });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("list", ctx.ctx);

    assert.equal(metricsCalls, 0);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /\[fast\]/);
  });

  it("marks the active model in both list and status", async () => {
    const state = createRuntimeState();
    state.results.set("local", {
      server: { name: "local", baseUrl: "http://127.0.0.1:8080" },
      ok: true,
      latencyMs: 5,
      models: [
        makeModel({ id: "qwen3-8b", status: "loaded" }),
        makeModel({ id: "other-model", status: "unloaded" }),
      ],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 2,
      syncedAt: Date.now(),
    });

    const fetchImpl: typeof fetch = async () =>
      jsonResponse({ machine: { gpu: { used_mib: 100, total_mib: 200 } } });
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const model = { provider: "local", id: "qwen3-8b" };

    const listCtx = createMockCtx({ model });
    await mock.commandHandler("list", listCtx.ctx);
    const listLines = (listCtx.notifications[0]?.msg ?? "").split("\n");
    const activeListLine = listLines.find((l) => l.includes("qwen3-8b"));
    const otherListLine = listLines.find((l) => l.includes("other-model"));
    assert.ok(activeListLine?.startsWith("▸ "), "active list row is marked");
    assert.ok(otherListLine !== undefined && !otherListLine.includes("▸"),
      "inactive list rows are not marked");

    const statusCtx = createMockCtx({ model });
    await mock.commandHandler("status", statusCtx.ctx);
    const statusLines = (statusCtx.notifications[0]?.msg ?? "").split("\n");
    const activeStatusLine = statusLines.find((l) => l.includes("qwen3-8b"));
    const otherStatusLine = statusLines.find((l) => l.includes("other-model"));
    assert.ok(activeStatusLine?.startsWith("▸ "), "active status row is marked");
    assert.ok(otherStatusLine !== undefined && !otherStatusLine.includes("▸"),
      "inactive status rows are not marked");
  });

  it("status with a server argument renders only that server and fetches only its metrics", async () => {
    const state = createRuntimeState();
    for (const name of ["gpu", "cpu"]) {
      state.results.set(name, {
        server: { name, baseUrl: `http://${name}.example:8080` },
        ok: true,
        latencyMs: 5,
        models: [makeModel({ id: `${name}-m`, status: "loaded" })],
        skippedFailed: [],
        hasStarting: false,
        registeredCount: 1,
        syncedAt: Date.now(),
      });
    }

    const metricsHosts: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/metrics") metricsHosts.push(parsed.hostname);
      return jsonResponse({ machine: { gpu: { used_mib: 100, total_mib: 200 } } });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, { env: {}, fetchImpl });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("status gpu", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.deepEqual(metricsHosts, ["gpu.example"], "only the target server is queried");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /\[gpu\]/);
    assert.match(msg, /gpu-m/);
    assert.doesNotMatch(msg, /\[cpu\]/);
    assert.doesNotMatch(msg, /cpu-m/);
  });

  it("status explains unknown and not-yet-synced servers without metrics requests", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "gpu", baseUrl: "http://gpu.example:8080" }],
    }));

    let metricsCalls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      if (new URL(String(input)).pathname === "/metrics") metricsCalls += 1;
      return jsonResponse({});
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
    });
    assert.ok(mock.commandHandler);

    // Configured but never synced: point at refresh instead of erroring.
    const unsyncedCtx = createMockCtx();
    await mock.commandHandler("status gpu", unsyncedCtx.ctx);
    assert.equal(unsyncedCtx.notifications.length, 1);
    assert.equal(unsyncedCtx.notifications[0]?.level, "warning");
    assert.match(
      unsyncedCtx.notifications[0]?.msg ?? "",
      /Server "gpu" has not been synced yet\. Run \/basalt refresh gpu\./,
    );

    // Unknown name: a plain not-found error.
    const unknownCtx = createMockCtx();
    await mock.commandHandler("status ghost", unknownCtx.ctx);
    assert.equal(unknownCtx.notifications.length, 1);
    assert.equal(unknownCtx.notifications[0]?.level, "error");
    assert.match(unknownCtx.notifications[0]?.msg ?? "", /Server "ghost" was not found\./);

    assert.equal(metricsCalls, 0, "missing servers never trigger metrics requests");
  });

  it("reports disabled servers without metrics or a refresh suggestion", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "off", baseUrl: "http://off.example:8080", enabled: false }],
    }));

    let metricsCalls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      if (new URL(String(input)).pathname === "/metrics") metricsCalls += 1;
      return jsonResponse({});
    };

    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
    });
    assert.ok(mock.commandHandler);

    // Configured but disabled and never synced: a plain disabled notice,
    // without the refresh hint a syncable server would get.
    const disabledCtx = createMockCtx();
    await mock.commandHandler("status off", disabledCtx.ctx);
    assert.equal(disabledCtx.notifications.length, 1);
    assert.equal(disabledCtx.notifications[0]?.level, "warning");
    assert.match(disabledCtx.notifications[0]?.msg ?? "", /Server "off" is disabled\./);
    assert.doesNotMatch(disabledCtx.notifications[0]?.msg ?? "", /refresh/);

    // Disabled with a stale runtime result: still disabled, no metrics.
    state.results.set("off", {
      server: { name: "off", baseUrl: "http://off.example:8080", enabled: false },
      ok: true,
      latencyMs: 5,
      models: [makeModel({ id: "stale-m", status: "loaded" })],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    });
    const staleCtx = createMockCtx();
    await mock.commandHandler("status off", staleCtx.ctx);
    assert.equal(staleCtx.notifications.length, 1);
    assert.equal(staleCtx.notifications[0]?.level, "warning");
    assert.match(staleCtx.notifications[0]?.msg ?? "", /Server "off" is disabled\./);
    assert.doesNotMatch(staleCtx.notifications[0]?.msg ?? "", /stale-m/);

    // Enabled in config but disabled in the runtime result: disabled too.
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "off", baseUrl: "http://off.example:8080" }],
    }));
    const enabledCtx = createMockCtx();
    await mock.commandHandler("status off", enabledCtx.ctx);
    assert.equal(enabledCtx.notifications.length, 1);
    assert.equal(enabledCtx.notifications[0]?.level, "warning");
    assert.match(enabledCtx.notifications[0]?.msg ?? "", /Server "off" is disabled\./);

    assert.equal(metricsCalls, 0, "disabled servers never trigger metrics requests");
  });
});

describe("/basalt refresh with a server argument", () => {
  function twoServerConfig(): { globalPath: string; projectPath: string } {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [
        { name: "local", baseUrl: "http://127.0.0.1:8080" },
        { name: "remote", baseUrl: "http://remote.example:8080" },
      ],
    }));
    return paths;
  }

  for (const command of ["refresh local", "refresh"]) {
    it(`${command} reapplies the active session level against the updated model`, async () => {
      const mock = createMockPi();
      const { ctx } = createMockCtx({ model: { provider: "local", id: "m" } });
      let efforts = ["low", "high"];
      registerBasaltCommand(mock.api, createRuntimeState(), {
        ...twoServerConfig(), env: {}, fetchImpl: async () => jsonResponse({
          data: [{ id: "m", reasoning: { supported_efforts: efforts } }],
        }),
      });
      await mock.commandHandler!("refresh local", ctx);
      let level: "high" | "xhigh" = "high";
      Object.defineProperty(ctx, "thinkingLevel", { get: () => level });
      const reapplied: string[] = [];
      mock.api.setThinkingLevel = (requested) => {
        reapplied.push(requested);
        // Stand in for Pi's setter, using the newly registered capabilities.
        const map = mock.providers.get("local")?.models?.[0]?.thinkingLevelMap;
        if (requested === "high" && map?.high === null && map.xhigh === "xhigh") level = "xhigh";
      };
      efforts = ["low", "xhigh"];
      await mock.commandHandler!("refresh remote", ctx);
      assert.deepEqual(reapplied, [], "same model ID on another provider is irrelevant");
      await mock.commandHandler!(command, ctx);
      assert.deepEqual(reapplied, ["high"]);
      assert.equal(ctx.thinkingLevel, "xhigh");
      assert.deepEqual(mock.setModelCalls, [], "no model reselection");
    });
  }

  it("reads the live session level from pi.getThinkingLevel when ctx omits it", async () => {
    const mock = createMockPi();
    const { ctx } = createMockCtx({ model: { provider: "local", id: "m" } });
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...twoServerConfig(),
      env: {},
      fetchImpl: async () => jsonResponse({
        data: [{ id: "m", reasoning: { supported_efforts: ["low", "high"] } }],
      }),
    });
    assert.equal(ctx.thinkingLevel, undefined);
    const reapplied: string[] = [];
    mock.api.getThinkingLevel = () => "high";
    mock.api.setThinkingLevel = (requested) => {
      reapplied.push(requested);
    };
    await mock.commandHandler!("refresh local", ctx);
    assert.deepEqual(reapplied, ["high"]);
  });

  it("refreshes only the target server and updates its state", async () => {
    const paths = twoServerConfig();
    const fetchedHosts: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      fetchedHosts.push(new URL(String(input)).host);
      return jsonResponse({
        object: "list",
        data: [{ id: "qwen3-8b", status: { value: "loaded" }, context_length: 32768 }],
      });
    };

    const mock = createMockPi();
    const state = createRuntimeState();
    let refreshed = false;
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      fetchImpl,
      onRefresh: () => { refreshed = true; },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh local", ctx.ctx);

    assert.deepEqual(fetchedHosts, ["127.0.0.1:8080"], "only the target server is fetched");
    assert.equal(refreshed, true);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /local: 1 model available/);
    assert.equal(state.results.has("local"), true);
    assert.equal(state.results.has("remote"), false, "the other server is untouched");
    assert.ok(mock.providers.has("local"));
    assert.equal(mock.providers.has("remote"), false);
  });

  it("reports a single refresh failure as a warning via formatSyncFailure", async () => {
    const paths = twoServerConfig();
    const fetchImpl: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl,
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh local", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    assert.match(ctx.notifications[0]?.msg ?? "", /local is unreachable/);
  });

  it("errors for an unknown server without any network call", async () => {
    const paths = twoServerConfig();
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return jsonResponse({ object: "list", data: [] });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl,
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh ghost", ctx.ctx);

    assert.equal(fetchCalls, 0);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /Server "ghost" was not found\./);
  });

  it("skips a disabled server without any network call", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "off", baseUrl: "http://off.example:8080", enabled: false }],
    }));
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return jsonResponse({ object: "list", data: [] });
    };

    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      ...paths,
      env: {},
      fetchImpl,
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh off", ctx.ctx);

    assert.equal(fetchCalls, 0);
    assert.equal(ctx.notifications.length, 1);
    assert.match(ctx.notifications[0]?.msg ?? "", /Server "off" is disabled\./);
    assert.ok(["warning", "error"].includes(ctx.notifications[0]?.level ?? ""));
  });

  it("cleans stale state for a targeted refresh of a disabled server", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "off", baseUrl: "http://off.example:8080", enabled: false }],
    }));
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return jsonResponse({ object: "list", data: [] });
    };

    const mock = createMockPi();
    const state = createRuntimeState();
    // Stale runtime state left behind before the server was disabled.
    const stale: ServerSyncResult = {
      server: { name: "off", baseUrl: "http://off.example:8080" },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    };
    state.results.set("off", stale);
    state.registeredProviders.add("off");
    mock.providers.set("off", { baseUrl: "http://off.example:8080" });
    state.syncTokens = new Map([["off", Symbol("pending")]]);

    let refreshed = false;
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      fetchImpl,
      onRefresh: () => { refreshed = true; },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh off", ctx.ctx);

    assert.equal(fetchCalls, 0, "a disabled server is never refreshed over the network");
    assert.equal(mock.providers.has("off"), false, "provider unregistered");
    assert.deepEqual(mock.unregistered, ["off"]);
    assert.equal(state.results.has("off"), false, "stale result deleted");
    assert.equal(state.syncTokens?.has("off"), false, "pending sync token removed");
    assert.equal(refreshed, true, "onRefresh fires after real cleanup");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "warning");
    assert.match(ctx.notifications[0]?.msg ?? "", /Server "off" is disabled\./);
  });

  it("cleans stale state for a targeted refresh of a server removed from config", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "local", baseUrl: "http://127.0.0.1:8080" }],
    }));
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return jsonResponse({ object: "list", data: [] });
    };

    const mock = createMockPi();
    const state = createRuntimeState();
    // Stale runtime state for a server that no longer exists in any config.
    const stale: ServerSyncResult = {
      server: { name: "ghost", baseUrl: "http://ghost.example:8080" },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    };
    state.results.set("ghost", stale);
    state.registeredProviders.add("ghost");
    mock.providers.set("ghost", { baseUrl: "http://ghost.example:8080" });
    state.syncTokens = new Map([["ghost", Symbol("pending")]]);

    let refreshed = false;
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      fetchImpl,
      onRefresh: () => { refreshed = true; },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh ghost", ctx.ctx);

    assert.equal(fetchCalls, 0, "an unknown server is never refreshed over the network");
    assert.equal(mock.providers.has("ghost"), false, "provider unregistered");
    assert.deepEqual(mock.unregistered, ["ghost"]);
    assert.equal(state.results.has("ghost"), false, "stale result deleted");
    assert.equal(state.syncTokens?.has("ghost"), false, "pending sync token removed");
    assert.equal(refreshed, true, "onRefresh fires after real cleanup");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /Server "ghost" was not found\./);
  });

  it("keeps a plain unknown targeted refresh free of cleanup side effects", async () => {
    const paths = createTempPaths();
    fs.writeFileSync(paths.globalPath, JSON.stringify({ servers: [] }));
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return jsonResponse({ object: "list", data: [] });
    };

    const mock = createMockPi();
    const state = createRuntimeState();
    let refreshed = false;
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      fetchImpl,
      onRefresh: () => { refreshed = true; },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh ghost", ctx.ctx);

    assert.equal(fetchCalls, 0);
    assert.equal(refreshed, false, "no refresh callback when nothing was cleaned");
    assert.deepEqual(mock.unregistered, []);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /Server "ghost" was not found\./);
  });

  it("reports an aborted single refresh neutrally", async () => {
    const paths = twoServerConfig();
    const controller = new AbortController();
    controller.abort();

    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      signal: controller.signal,
      fetchImpl: async () => jsonResponse({ object: "list", data: [{ id: "a" }] }),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("refresh local", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /aborted/i);
    assert.doesNotMatch(ctx.notifications[0]?.msg ?? "", /unreachable|failed|timed out/i);
    assert.equal(state.results.has("local"), false);
  });
});

describe("/basalt info", () => {
  function infoState(): BasaltRuntimeState {
    const state = createRuntimeState();
    state.results.set("local", {
      server: { name: "local", baseUrl: "http://127.0.0.1:8080" },
      ok: true,
      latencyMs: 5,
      models: [
        makeModel({ id: "qwen3-8b", status: "loaded" }),
        makeModel({ id: "broken", status: "failed", statusError: "CUDA out of memory" }),
      ],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 2,
      syncedAt: Date.now(),
    });
    state.results.set("remote", {
      server: { name: "remote", baseUrl: "http://remote.example:8080" },
      ok: true,
      latencyMs: 7,
      models: [makeModel({ id: "qwen3-8b", status: "unloaded" })],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    });
    return state;
  }

  it("shows details for server/model and for a bare unique id", async () => {
    const mock = createMockPi();
    registerBasaltCommand(mock.api, infoState(), {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    const directCtx = createMockCtx();
    await mock.commandHandler("info local/qwen3-8b", directCtx.ctx);
    assert.equal(directCtx.notifications.length, 1);
    assert.equal(directCtx.notifications[0]?.level, "info");
    const directMsg = directCtx.notifications[0]?.msg ?? "";
    // The title line is the sanitized model id alone, so the notification
    // prefix never shifts the indented rows below.
    assert.match(directMsg, /Basalt: qwen3-8b\n/);
    assert.match(directMsg, /  Provider\s+local · http:\/\/127\.0\.0\.1:8080/);
    assert.match(directMsg, /  Status\s+●/);

    // A bare id unique across servers resolves without the server prefix.
    const bareCtx = createMockCtx();
    await mock.commandHandler("info broken", bareCtx.ctx);
    assert.equal(bareCtx.notifications.length, 1);
    assert.equal(bareCtx.notifications[0]?.level, "info");
    assert.match(bareCtx.notifications[0]?.msg ?? "", /Basalt: broken\n/);
    assert.match(bareCtx.notifications[0]?.msg ?? "", /  Provider\s+local/);
  });

  it("shows usage without a target instead of opening a picker", async () => {
    const mock = createMockPi();
    registerBasaltCommand(mock.api, infoState(), {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({ mode: "tui" });
    await mock.commandHandler("info", ctx.ctx);

    assert.equal(ctx.selectPrompts.length, 0, "info never opens the interactive picker");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /Usage: \/basalt info <server\/model>/);
  });

  it("errors for unknown models", async () => {
    const mock = createMockPi();
    registerBasaltCommand(mock.api, infoState(), {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    // Known server, unknown model id.
    const ctx = createMockCtx();
    await mock.commandHandler("info local/nonexistent", ctx.ctx);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /Model "local\/nonexistent" not found/);

    // Unknown server prefix falls through to the shared resolver.
    const unknownCtx = createMockCtx();
    await mock.commandHandler("info ghost/model", unknownCtx.ctx);
    assert.equal(unknownCtx.notifications.length, 1);
    assert.equal(unknownCtx.notifications[0]?.level, "error");
    assert.match(unknownCtx.notifications[0]?.msg ?? "", /not found/i);
  });

  it("includes the failure cause when the model statusError is set", async () => {
    const mock = createMockPi();
    registerBasaltCommand(mock.api, infoState(), {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("info local/broken", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Status\s+✕ failed \(CUDA out of memory\)/);
  });

  it("adds per-model metrics to info details and tolerates failures", async (t) => {
    const requested: string[] = [];
    const mock = createMockPi();
    registerBasaltCommand(mock.api, infoState(), {
      env: {},
      fetchImpl: async (input) => {
        const parsed = new URL(String(input));
        requested.push(`${parsed.pathname}${parsed.search}`);
        return jsonResponse({
          live: {
            tok_s: 25.4,
            prefill_tok_s_mean: 0,
            slots: { total: 2, active: 1, queue_depth: 0 },
          },
          hardware: {
            ram_used: 2 * 1024 ** 3,
            ram_total: 8 * 1024 ** 3,
          },
          engine: { ram_experts_mib: 512 },
        });
      },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("info local/qwen3-8b", ctx.ctx);
    assert.deepEqual(requested, ["/metrics?model=qwen3-8b"]);
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Metrics\s+slots 1\/2 · 25\.4 tok\/s/);
    assert.match(msg, /Memory\s+RAM 2\.0\/8\.0 GiB · experts 0\.5 GiB/);

    // A failing metrics endpoint never blocks or breaks info details.
    const failing = createMockPi();
    registerBasaltCommand(failing.api, infoState(), {
      env: {},
      fetchImpl: async () => jsonResponse({}, 500),
    });
    assert.ok(failing.commandHandler);
    const failingCtx = createMockCtx();
    await failing.commandHandler("info local/qwen3-8b", failingCtx.ctx);
    assert.equal(failingCtx.notifications.length, 1);
    assert.equal(failingCtx.notifications[0]?.level, "info");
    const failingMsg = failingCtx.notifications[0]?.msg ?? "";
    assert.match(failingMsg, /  Status\s+● loaded/);
    assert.equal(failingMsg.includes("Metrics"), false);
    assert.equal(failingMsg.includes("Memory"), false);

    // The best-effort metrics request is capped at 3 seconds.
    const observedTimeouts: number[] = [];
    const originalTimeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, "timeout", (ms?: number) => {
      observedTimeouts.push(ms ?? -1);
      return originalTimeout.call(AbortSignal, ms ?? 5000);
    });
    const slowState = infoState();
    const slowServer = slowState.results.get("local");
    if (slowServer) slowServer.server.timeoutMs = 600_000;
    const timed = createMockPi();
    registerBasaltCommand(timed.api, slowState, {
      env: {},
      fetchImpl: async () => jsonResponse({}),
    });
    assert.ok(timed.commandHandler);
    await timed.commandHandler("info local/qwen3-8b", createMockCtx().ctx);
    assert.ok(observedTimeouts.includes(3000), "per-model info metrics use a 3000ms cap");
    assert.equal(observedTimeouts.includes(600_000), false);
  });

  it("reports an ambiguous bare id as an error instead of opening a picker", async () => {
    const mock = createMockPi();
    registerBasaltCommand(mock.api, infoState(), {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    // qwen3-8b exists on both local and remote: even in TUI mode info must
    // stay non-interactive and demand a server/model target.
    const ctx = createMockCtx({ mode: "tui" });
    await mock.commandHandler("info qwen3-8b", ctx.ctx);
    assert.equal(ctx.selectPrompts.length, 0, "info never opens the interactive picker");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(
      ctx.notifications[0]?.msg ?? "",
      /Model "qwen3-8b" exists on multiple servers\. Specify server\/model\./,
    );
  });

  it("resolves server/model targets by raw id as well as config id", async () => {
    const state = infoState();
    // An adapter entry whose raw id differs from its server-facing id.
    state.results.get("local")?.models.push(
      makeModel({ id: "adapter-alias", raw: { id: "adapter-real" }, parent: "qwen3-8b" }),
    );
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx();
    await mock.commandHandler("info local/adapter-real", ctx.ctx);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.match(msg, /Basalt: adapter-alias\n/);
    assert.match(msg, /  Provider\s+local/);
    assert.match(msg, /  Parent\s+qwen3-8b/);
  });

  it("errors for an unknown server/model without opening a picker", async () => {
    const mock = createMockPi();
    registerBasaltCommand(mock.api, infoState(), {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({ mode: "tui" });
    await mock.commandHandler("info ghost/nonexistent", ctx.ctx);
    assert.equal(ctx.selectPrompts.length, 0);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /not found/i);
  });

  it("shows failed models from skippedFailed with their cause", async () => {
    const state = createRuntimeState();
    state.results.set("demo", {
      server: { name: "demo", baseUrl: "http://demo.example:8080" },
      ok: true,
      latencyMs: 5,
      models: [makeModel({ id: "one", status: "loaded" })],
      skippedFailed: [
        { id: "two", status: { value: "failed", error: "CUDA out of memory" } },
      ],
      hasStarting: false,
      registeredCount: 1,
      syncedAt: Date.now(),
    });
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    // A server/model target resolves the failed row and shows its cause.
    const directCtx = createMockCtx();
    await mock.commandHandler("info demo/two", directCtx.ctx);
    assert.equal(directCtx.notifications.length, 1);
    assert.equal(directCtx.notifications[0]?.level, "info");
    const directMsg = directCtx.notifications[0]?.msg ?? "";
    assert.match(directMsg, /Basalt: two\n/);
    assert.match(directMsg, /  Provider\s+demo/);
    assert.match(directMsg, /  Status\s+✕ failed \(CUDA out of memory\)/);

    // A bare unique id resolves the failed row as well.
    const bareCtx = createMockCtx();
    await mock.commandHandler("info two", bareCtx.ctx);
    assert.equal(bareCtx.notifications.length, 1);
    assert.equal(bareCtx.notifications[0]?.level, "info");
    const bareMsg = bareCtx.notifications[0]?.msg ?? "";
    assert.match(bareMsg, /Basalt: two\n/);
    assert.match(bareMsg, /  Provider\s+demo/);
    assert.match(bareMsg, /  Status\s+✕ failed \(CUDA out of memory\)/);

    // Unknown ids still report not found.
    const missingCtx = createMockCtx();
    await mock.commandHandler("info demo/three", missingCtx.ctx);
    assert.equal(missingCtx.notifications.length, 1);
    assert.equal(missingCtx.notifications[0]?.level, "error");
    assert.match(missingCtx.notifications[0]?.msg ?? "", /not found/);
  });

  it("keeps failed models in the ambiguity check for bare ids", async () => {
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
    state.results.set("remote", {
      server: { name: "remote", baseUrl: "http://remote.example:8080" },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [
        { id: "qwen3-8b", status: { value: "failed", error: "OOM" } },
      ],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      env: {},
      fetchImpl: async () => jsonResponse({}, 404),
    });
    assert.ok(mock.commandHandler);

    // Loaded on local AND failed on remote: ambiguous even in TUI mode.
    const ctx = createMockCtx({ mode: "tui" });
    await mock.commandHandler("info qwen3-8b", ctx.ctx);
    assert.equal(ctx.selectPrompts.length, 0, "info never opens the interactive picker");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(
      ctx.notifications[0]?.msg ?? "",
      /Model "qwen3-8b" exists on multiple servers\. Specify server\/model\./,
    );
  });
});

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
      events.push(`${method} ${parsed.pathname}`);
      if (parsed.pathname === "/v1/unload") {
        return jsonResponse({ status: "unloaded" });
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
      requests.push(`${method} ${parsed.pathname}`);
      if (parsed.pathname === "/v1/unload" && method === "POST") {
        // The configuration changes while the unload POST is in flight.
        rewriteDuringUnload();
        return jsonResponse({ status: "unloaded" });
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
      fetchImpl: async () =>
        jsonResponse({ data: [{ id: "one", status: { value: "loaded" } }] }),
    });
    assert.ok(initial.ok);
    const oldToken = state.syncTokens?.get("demo");
    assert.ok(oldToken);

    const requests: string[] = [];
    let newToken: symbol | undefined;
    const fetchImpl: typeof fetch = async (input, init) => {
      const parsed = new URL(String(input));
      const method = init?.method ?? "GET";
      requests.push(`${method} ${parsed.pathname}`);
      if (parsed.pathname === "/v1/unload" && method === "POST") {
        // The configuration changes while the unload POST is in flight and a
        // refresh registers the new configuration before the unload finishes.
        fs.writeFileSync(globalPath, JSON.stringify({ servers: [newServer] }));
        const refreshed = await syncServer(mock.api, newServer, state, {
          env: {},
          fetchImpl: async () =>
            jsonResponse({ data: [{ id: "one", status: { value: "unloaded" } }] }),
        });
        assert.ok(refreshed.ok);
        newToken = state.syncTokens?.get("demo");
        return jsonResponse({ status: "unloaded" });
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
      fetchImpl: async () =>
        jsonResponse({ data: [{ id: "one", status: { value: "loaded" } }] }),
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
      if (parsed.pathname === "/v1/unload" && method === "POST") {
        // The configuration changes while the unload POST is in flight and a
        // new sync for the fresh configuration starts but is still pending.
        fs.writeFileSync(globalPath, JSON.stringify({ servers: [newServer] }));
        syncing = syncServer(mock.api, newServer, state, {
          env: {},
          fetchImpl: async () => {
            await gate;
            return jsonResponse({ data: [{ id: "one", status: { value: "unloaded" } }] });
          },
        });
        return jsonResponse({ status: "unloaded" });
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

describe("/basalt answer-now", () => {
  it("posts the active session to the active server's API listener", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [
        {
          name: "local",
          baseUrl: "http://127.0.0.1:8080",
          webUrl: "http://127.0.0.1:8081",
          apiKey: "secret-now",
        },
        { name: "remote", baseUrl: "https://remote.example.com" },
      ],
    }));
    const calls: { url: string; method: string; headers: Headers; body: unknown }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "",
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return jsonResponse({
        object: "answer_now",
        request_id: "chatcmpl-1",
        state: "thinking",
      });
    };
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({
      model: { provider: "local", id: "qwen" },
      sessionManager: { getSessionId: () => "sess-1" },
    });
    await mock.commandHandler("answer-now", ctx.ctx);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, "http://127.0.0.1:8080/v1/answer_now");
    assert.equal(calls[0]?.method, "POST");
    assert.equal(calls[0]?.headers.get("authorization"), "Bearer secret-now");
    assert.deepEqual(calls[0]?.body, { session_id: "sess-1" });
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.ok(
      ctx.notifications[0]?.msg?.endsWith(
        'Requested answer now on "local" (request chatcmpl-1, state thinking).',
      ),
    );
  });

  it("requires an active Basalt model and a session id", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "local", baseUrl: "http://127.0.0.1:8080" }],
    }));
    let fetchCalls = 0;
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({});
      },
    });
    assert.ok(mock.commandHandler);

    const noModel = createMockCtx({
      sessionManager: { getSessionId: () => "sess-1" },
    });
    await mock.commandHandler("answer-now", noModel.ctx);
    assert.equal(noModel.notifications[0]?.level, "error");
    assert.match(noModel.notifications[0]?.msg ?? "", /No active Basalt model/);

    const otherProvider = createMockCtx({
      model: { provider: "anthropic", id: "claude" },
      sessionManager: { getSessionId: () => "sess-1" },
    });
    await mock.commandHandler("answer-now", otherProvider.ctx);
    assert.equal(otherProvider.notifications[0]?.level, "error");
    assert.match(otherProvider.notifications[0]?.msg ?? "", /not a configured Basalt server/);

    const noSession = createMockCtx({ model: { provider: "local", id: "qwen" } });
    await mock.commandHandler("answer-now", noSession.ctx);
    assert.equal(noSession.notifications[0]?.level, "error");
    assert.match(noSession.notifications[0]?.msg ?? "", /Cannot determine the current session id/);
    assert.equal(fetchCalls, 0);
  });

  it("does not use stale runtime state when a readable config no longer defines the server", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({ servers: [] }));
    const state = createRuntimeState();
    state.results.set("local", {
      server: { name: "local", baseUrl: "http://stale.example:8080" },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });
    let fetchCalls = 0;
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({});
      },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({
      model: { provider: "local", id: "qwen" },
      sessionManager: { getSessionId: () => "sess-1" },
    });
    await mock.commandHandler("answer-now", ctx.ctx);
    assert.equal(fetchCalls, 0);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /not a configured Basalt server/);
  });

  it("redacts secrets reflected in successful response fields", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{
        name: "local",
        baseUrl: "http://127.0.0.1:8080",
        apiKey: "sk-success-secret",
      }],
    }));
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async () => jsonResponse({
        object: "answer_now",
        request_id: "chatcmpl-sk-success-secret",
        state: "thinking sk-success-secret",
      }),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({
      model: { provider: "local", id: "qwen" },
      sessionManager: { getSessionId: () => "sess-1" },
    });
    await mock.commandHandler("answer-now", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.equal(msg.includes("sk-success-secret"), false);
    assert.match(msg, /\[REDACTED\]/);
  });

  it("warns for a disabled active server without calling the endpoint", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "local", baseUrl: "http://127.0.0.1:8080", enabled: false }],
    }));
    let fetchCalls = 0;
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({});
      },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({
      model: { provider: "local", id: "qwen" },
      sessionManager: { getSessionId: () => "sess-1" },
    });
    await mock.commandHandler("answer-now", ctx.ctx);
    assert.equal(fetchCalls, 0);
    assert.equal(ctx.notifications[0]?.level, "warning");
    assert.ok(ctx.notifications[0]?.msg?.endsWith('Server "local" is disabled.'));
  });

  it("falls back to runtime state when the config cannot be loaded and redacts refusal details", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, "{ invalid json");
    const state = createRuntimeState();
    state.results.set("local", {
      server: {
        name: "local",
        baseUrl: "http://runtime.example:8080",
        apiKey: "sk-runtime-secret",
      },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });
    let calledUrl = "";
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async (input) => {
        calledUrl = String(input);
        return jsonResponse({
          error: {
            code: "not_thinking",
            message: "request chatcmpl-9 is already answering (sk-runtime-secret)",
            state: "answering",
          },
        }, 409);
      },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({
      model: { provider: "local", id: "qwen" },
      sessionManager: { getSessionId: () => "sess-1" },
    });
    await mock.commandHandler("answer-now", ctx.ctx);

    assert.equal(calledUrl, "http://runtime.example:8080/v1/answer_now");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /Failed to request answer now on "local"/);
    assert.match(ctx.notifications[0]?.msg ?? "", /HTTP 409/);
    assert.match(ctx.notifications[0]?.msg ?? "", /already answering/);
    assert.equal((ctx.notifications[0]?.msg ?? "").includes("sk-runtime-secret"), false);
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
      fetchImpl: async () => jsonResponse({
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
      fetchImpl: async () => jsonResponse({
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
      assert.ok(fs.existsSync(customCacheDir));
      assert.equal(fs.readdirSync(customCacheDir).length, 1);
      assert.ok(readModelCache(saved.servers[0], injectedEnv));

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
