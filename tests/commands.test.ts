import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { formatServerList, registerBasaltCommand } from "../src/commands.ts";
import { createRuntimeState, syncServer } from "../src/sync.ts";
import type {
  BasaltRuntimeState,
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
    ...(options.modelRegistry ? { modelRegistry: options.modelRegistry } : {}),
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
  it("wires getArgumentCompletions for subcommands, sorted load models, and remove servers", () => {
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

    const loadCompletions = mockPi.getArgumentCompletions("load ");
    assert.deepEqual(
      loadCompletions.map((c) => c.value),
      ["load local/cold-model", "load local/already-loaded"],
    );

    const removeCompletions = mockPi.getArgumentCompletions("remove ");
    assert.deepEqual(
      removeCompletions.map((c) => c.value).sort(),
      ["remove local", "remove remote"],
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
    assert.deepEqual(servers.options, ["Add server", "Edit server", "Remove server", "Back"]);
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
    assert.ok(messages.some((m) => m.includes("Model: qwen3-8b") && m.includes("Status:")));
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
        selects: ["openai-responses", "No", "Yes"],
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
      selects: ["openai-responses", "No", "Yes"],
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
      selects: ["anthropic-messages", "Yes", "No"],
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
      selects: ["openai-completions", "No", "No"],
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
      selects: ["openai-completions", "Yes", "No"],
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
      selects: ["openai-completions", "No", "Yes"],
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
      selects: ["openai-completions", "No", "No"],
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
        selects: ["openai-completions", "No", "Yes"],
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
      selects: ["openai-completions", "No", "Yes"],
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
    assert.match(msg, /Global config .*: found/);
    assert.match(msg, /Project config .*: found/);
    assert.match(msg, /BASALT_URL fallback: absent/);
    assert.match(msg, /gpu \(global, enabled\): apiKey reference resolved \(env set\); header "X-Custom" literal \(hidden\)/);
    assert.match(msg, /offline \(global, enabled\): no credentials/);
    assert.match(msg, /proj \(project, enabled\): no credentials/);
    assert.match(msg, /gpu: health ok · \d+ms; 1 model discovered; provider registered/);
    assert.match(msg, /Node v[\d.]+: ok \(requires >=22\.18\)/);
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
    assert.match(ctx.notifications[0]?.msg ?? "", /gpu \(global, enabled\): apiKey reference unresolved \(env missing\)/);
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
    assert.match(msg, /off \(global, disabled\): no credentials/);
    assert.match(msg, /off: health skipped \(disabled\)/);
    // A disabled server alone must not fail doctor.
    assert.equal(ctx.notifications[0]?.level, "info");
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
    assert.match(msg, /gpu: health ok · \d+ms; not synced yet; run \/basalt refresh/);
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
    assert.match(msg, /BASALT_URL fallback: present \(invalid URL\)/);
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
    assert.match(msg, /degraded: health degraded · \d+ms/);
    assert.match(msg, /booting: health starting · \d+ms/);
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
    assert.match(ctx.notifications[0]?.msg ?? "", /booting: health loading · \d+ms/);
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
    assert.doesNotMatch(msg, /health/);
    assert.match(msg, /gpu \(global, enabled\): no credentials/);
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
    assert.match(msg, /Global config .*: invalid/);
    assert.match(msg, /Invalid JSON/);
    // The merged server list is unusable: report it and skip per-server output.
    assert.match(msg, /Server list: invalid \(Invalid JSON/);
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
    assert.match(msg, /gpu \(global, enabled\): apiKey literal \(hidden\)/);
    assert.match(msg, /Warning: "gpu" sends credentials over plain HTTP \(gpu\.example\.com\)/);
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
    assert.match(msg, /BASALT_URL fallback: present \(env\.example\.com\)/);
    assert.match(msg, /basalt \(BASALT_URL, enabled\)/);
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
      assert.match(msg, /BASALT_URL fallback: present \(invalid URL\)/, label);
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
    assert.doesNotMatch(msg, /health/);
    assert.match(msg, /gpu \(global, enabled\): no credentials/);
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
      assert.match(ctx.notifications[0]?.msg ?? "", /Node v20\.10\.0: below the required >=22\.18/);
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
});
