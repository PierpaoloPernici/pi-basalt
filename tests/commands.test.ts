import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { formatServerList, registerBasaltCommand } from "../src/commands.ts";
import { createRuntimeState } from "../src/sync.ts";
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
    assert.match(out, /video off in Pi/);
    assert.match(out, /efforts=\[xhigh,high,medium,low,none\]/);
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
    assert.deepEqual(main.options, ["Server status", "Refresh models", "Manage servers"]);
    assert.deepEqual(servers.options, ["Add server", "Edit server", "Remove server", "Back"]);
    assert.deepEqual(main, returned);
    assert.match(menu.notifications[0].msg, /No Basalt servers/);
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
});
