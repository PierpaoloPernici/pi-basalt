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
  PiCommandContext,
  PiExtensionAPI,
  PiProviderConfigInput,
  ServerSyncResult,
} from "../src/types.ts";

interface RecordedNotification {
  msg: string;
  level: "info" | "warning" | "error" | undefined;
}

interface MockPi {
  api: PiExtensionAPI;
  providers: Map<string, PiProviderConfigInput>;
  unregistered: string[];
  commandHandler:
    | ((args: string, ctx: PiCommandContext) => Promise<void> | void)
    | undefined;
}

function createMockPi(): MockPi {
  const mock: MockPi = {
    providers: new Map(),
    unregistered: [],
    commandHandler: undefined,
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
      },
      on() {
        // Not used in command tests.
      },
    },
  };
  return mock;
}

interface MockCtxOptions {
  mode?: string;
  inputs?: (string | undefined)[];
  selects?: (string | undefined)[];
  confirms?: boolean[];
}

function createMockCtx(options: MockCtxOptions = {}) {
  const notifications: RecordedNotification[] = [];
  const inputPrompts: string[] = [];
  const selectPrompts: { prompt: string; options: string[] }[] = [];
  const confirmPrompts: string[] = [];
  const inputQueue = [...(options.inputs ?? [])];
  const selectQueue = [...(options.selects ?? [])];
  const confirmQueue = [...(options.confirms ?? [])];

  const ctx: PiCommandContext = {
    mode: options.mode ?? "tui",
    ui: {
      notify(msg, level) {
        notifications.push({ msg, level });
      },
      async input(prompt, defaultValue) {
        inputPrompts.push(prompt);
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
    assert.match(out, /openai-completions/);

    assert.match(out, /qwen3-vl/);
    assert.match(out, /loaded/);
    assert.match(out, /ctx=262144 max=32768/);
    assert.match(out, /text,img,vid/);
    assert.match(out, /video off in Pi/);
    assert.match(out, /efforts=\[xhigh,high,medium,low,none\]/);
    assert.match(out, /running=2 queued=1/);

    assert.match(out, /lora-adapter/);
    assert.match(out, /unloaded/);
    assert.match(out, /no-reasoning/);
    assert.match(out, /parent=qwen3-vl/);

    assert.match(out, /sleepy-model/);
    assert.match(out, /asleep/);

    assert.match(out, /booting-model/);
    assert.match(out, /starting/);

    assert.match(out, /broken-model \(OOM\)/);
    assert.match(out, /\/basalt refresh/);
  });
});

describe("registerBasaltCommand", () => {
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
    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
    });
    assert.ok(mockPi.commandHandler);

    const ctx = createMockCtx();
    await mockPi.commandHandler("refresh", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.match(ctx.notifications[0]?.msg ?? "", /1 ok, 0 failed/);
    assert.match(ctx.notifications[0]?.msg ?? "", /1 model\(s\) registered/);
    assert.ok(mockPi.providers.has("basalt-local"));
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
    assert.ok(mockPi.providers.has("basalt-gpu"));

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
    state.registeredProviders.add("basalt-gpu");
    mockPi.providers.set("basalt-gpu", { baseUrl: "https://gpu.example.com" });

    registerBasaltCommand(mockPi.api, state, {
      globalPath,
      projectPath,
      env: {},
    });
    assert.ok(mockPi.commandHandler);

    const cancelCtx = createMockCtx({ confirms: [false] });
    await mockPi.commandHandler("remove gpu", cancelCtx.ctx);
    assert.equal(mockPi.unregistered.length, 0);
    assert.ok(mockPi.providers.has("basalt-gpu"));
    assert.match(cancelCtx.notifications[0]?.msg ?? "", /canceled/i);

    const confirmCtx = createMockCtx({ confirms: [true] });
    await mockPi.commandHandler("remove gpu", confirmCtx.ctx);
    assert.deepEqual(mockPi.unregistered, ["basalt-gpu"]);
    assert.equal(mockPi.providers.has("basalt-gpu"), false);
    assert.equal(state.results.has("gpu"), false);
    assert.match(confirmCtx.notifications[0]?.msg ?? "", /Removed Basalt server "gpu"/);

    const saved = JSON.parse(fs.readFileSync(globalPath, "utf8")) as {
      servers: unknown[];
    };
    assert.equal(saved.servers.length, 0);
  });

  it("handles /basalt load server/model and /basalt unload model", async () => {
    const { globalPath, projectPath } = createTempPaths();
    const requests: { method: string; path: string; body: string }[] = [];
    let modelStatus = "unloaded";

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const parsed = new URL(url);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : "";
      requests.push({ method, path: parsed.pathname, body });

      if (parsed.pathname === "/v1/load" && method === "POST") {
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
    });
    assert.ok(mockPi.commandHandler);

    const loadCtx = createMockCtx();
    await mockPi.commandHandler("load local/qwen3-8b", loadCtx.ctx);
    assert.equal(requests[0]?.method, "POST");
    assert.equal(requests[0]?.path, "/v1/load");
    assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), {
      model: "qwen3-8b",
    });
    assert.equal(requests[1]?.method, "GET");
    assert.equal(requests[1]?.path, "/v1/models");
    assert.equal(state.results.get("local")?.models[0]?.status, "loaded");
    assert.match(loadCtx.notifications[0]?.msg ?? "", /Loaded "local\/qwen3-8b"/);

    requests.length = 0;

    const unloadCtx = createMockCtx();
    await mockPi.commandHandler("unload qwen3-8b", unloadCtx.ctx);
    assert.equal(requests[0]?.method, "POST");
    assert.equal(requests[0]?.path, "/v1/unload");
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
