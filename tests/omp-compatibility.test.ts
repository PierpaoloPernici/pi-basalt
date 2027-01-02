import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  detectHost,
  getAgentDir,
  getProjectConfigPath,
  loadConfig,
  resolveBasaltPaths,
  resolveConfigPaths,
} from "../src/config.ts";
import { readModelCache, writeModelCache } from "../src/cache.ts";
import {
  buildProviderConfig,
  mapBasaltModel,
  mapBasaltModels,
} from "../src/mapper.ts";
import { registerBasaltCommand } from "../src/register.ts";
import { createLifecycle } from "../src/lifecycle.ts";
import { reconcileRefreshedSession } from "../src/commands/shared.ts";
import { handleInfo, handleRefresh } from "../src/commands/diagnostics.ts";
import { createStatus } from "../src/status.ts";
import { formatModelCatalog, formatServerList } from "../src/ui.ts";
import {
  createRuntimeState,
  forgetServerState,
  syncServer,
} from "../src/sync.ts";
import type {
  BasaltDiscoverySnapshot,
  BasaltHealth,
  BasaltModel,
} from "basalt-typescript-sdk";
import type {
  BasaltRuntimeState,
  BasaltServerConfig,
  HostKind,
  HostThinkingLevel,
  PiCommandContext,
  PiExtensionAPI,
  PiProviderConfigInput,
  ServerSyncResult,
} from "../src/types.ts";
import {
  cleanupTempDirs,
  createMockCtx,
  createMockPi,
  createTempPaths,
} from "./helpers/commands-harness.ts";
import { makeBasaltModel } from "./helpers/basalt-model.ts";

function healthResponse(): Response {
  return Response.json({ service: "basalt", status: "ok" });
}

function makeSnapshot(models: BasaltModel[]): BasaltDiscoverySnapshot {
  const health: BasaltHealth = {
    status: "ok",
    httpStatus: 200,
    service: "basalt",
    apiKey: null,
    model: null,
    maxContext: null,
    images: null,
    loaded: null,
    loading: null,
    percent: null,
    progress: null,
    message: null,
    contextLimited: false,
    swap: null,
    startup: null,
    loadedModels: null,
    queueLimits: null,
    paused: false,
  };
  return {
    health,
    models,
    complete: true,
    issues: [],
    observedAt: new Date().toISOString(),
  };
}

function discoveryResponse(input: string | URL | Request, body: unknown): Response {
  if (String(input).endsWith("/health")) {
    return healthResponse();
  }
  return Response.json(body);
}

let home: string;

beforeEach((t) => {
  if (!("mock" in t)) throw new Error("Expected test context");
  home = mkdtempSync(path.join(os.tmpdir(), "pi-basalt-omp-test-"));
  t.mock.method(os, "homedir", () => home);
  t.after(() => rmSync(home, { recursive: true, force: true }));
});

afterEach(cleanupTempDirs);

function emptyApi(): PiExtensionAPI {
  return {
    registerProvider() {},
    registerCommand() {},
    on() {},
  };
}

function captureConfirm(ctx: ReturnType<typeof createMockCtx>) {
  const calls: Array<{ title: string; message: string }> = [];
  const original = ctx.ctx.ui.confirm;
  ctx.ctx.ui.confirm = async (title, message) => {
    calls.push({ title, message });
    return original(title, message);
  };
  return calls;
}

function failingFetch(): typeof fetch {
  return async () => Response.json({ error: "unavailable" }, { status: 500 });
}

function statusSetup(host: HostKind) {
  const handlers = new Map<string, Parameters<PiExtensionAPI["on"]>[1]>();
  const pi: PiExtensionAPI = {
    on(event, handler) { handlers.set(event, handler); },
    registerCommand() {},
    registerProvider() {},
  };
  const state = createRuntimeState(host);
  const server: BasaltServerConfig = {
    name: "server-a",
    baseUrl: "http://localhost:9000",
    loadOnSelect: "always",
  };
  const { mapped } = mapBasaltModels([
    makeBasaltModel({ id: "model-a", state: "unloaded", stateRaw: "unloaded" }),
    makeBasaltModel({ id: "model-b", state: "unloaded", stateRaw: "unloaded" }),
  ], server, [], host);
  state.results.set(server.name, {
    ok: true,
    latencyMs: 1,
    server,
    models: mapped,
    skippedFailed: [],
    hasStarting: false,
    registeredCount: mapped.length,
    syncedAt: Date.now(),
  });
  const calls: string[] = [];
  const lifecycle = {
    isRunning: () => false,
    async load() { calls.push("load"); },
    watch(_server: BasaltServerConfig, id: string) { calls.push(`watch ${id}`); },
    cancel() {},
    cancelServer() {},
    cancelServersExcept() {},
    stop() {},
  };
  const monitor = createStatus(pi, state, lifecycle);
  monitor.install();
  const ctx: PiCommandContext = {
    mode: "tui",
    hasUI: true,
    model: { provider: server.name, id: "model-a" },
    ui: {
      notify() {},
      async input() { return undefined; },
      async confirm() { return false; },
      async select() { return undefined; },
    },
  };
  return { handlers, state, ctx, calls, monitor, server };
}

const STARTUP_ENV_KEYS = [
  "OMP_PROFILE",
  "PI_PROFILE",
  "PI_CODING_AGENT_DIR",
  "PI_CONFIG_DIR",
  "PI_BASALT_STARTUP_MS",
  "BASALT_URL",
  "BASALT_API_KEY",
] as const;

function setupStartupDir(t: { after(fn: () => void): void }): void {
  const previousCwd = process.cwd();
  const previousEnv = new Map(STARTUP_ENV_KEYS.map((key) => [key, process.env[key]]));
  t.after(() => {
    process.chdir(previousCwd);
    for (const key of STARTUP_ENV_KEYS) {
      const value = previousEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.chdir(home);
  for (const key of STARTUP_ENV_KEYS) delete process.env[key];
}

function startupApi() {
  const handlers = new Map<string, Array<Parameters<PiExtensionAPI["on"]>[1]>>();
  const providers: PiProviderConfigInput[] = [];
  const unregistered: string[] = [];
  const commands: Array<Parameters<PiExtensionAPI["registerCommand"]>[1]> = [];
  const pi = emptyApi();
  pi.zod = { object() { return {}; } };
  pi.on = (event, handler) => {
    const list = handlers.get(event) ?? [];
    list.push(handler);
    handlers.set(event, list);
  };
  pi.registerProvider = (_name, config) => { providers.push(config); };
  pi.unregisterProvider = (name) => { unregistered.push(name); };
  pi.registerCommand = (_name, definition) => { commands.push(definition); };
  return { pi, handlers, providers, unregistered, commands };
}

async function flushStartup(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function waitForCondition(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

async function emitSessionStart(
  handlers: ReturnType<typeof startupApi>["handlers"],
  ctx: PiCommandContext,
): Promise<void> {
  for (const handler of handlers.get("session_start") ?? []) {
    await handler({}, ctx);
  }
  await flushStartup();
}

function writeOmpProject(cwd: string, servers: BasaltServerConfig[]): void {
  mkdirSync(path.join(cwd, ".omp"), { recursive: true });
  writeFileSync(path.join(cwd, ".omp", "basalt.json"), JSON.stringify({ servers }));
}

function writeEmptyOmpGlobalConfig(): void {
  const agentDir = path.join(home, ".omp", "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, "basalt.json"), JSON.stringify({ servers: [] }));
}

describe("OMP host detection and paths", () => {
  it("detects omp only from the zod marker", () => {
    assert.equal(detectHost(emptyApi()), "pi");
    const omp = emptyApi();
    omp.zod = { object() { return {}; } };
    assert.equal(detectHost(omp), "omp");
  });

  it("keeps Pi defaults and resolves OMP overrides and profiles", () => {
    const project = path.join(home, "project");
    assert.equal(getAgentDir({}), path.join(home, ".pi", "agent"));
    assert.equal(getProjectConfigPath(project), path.join(project, ".pi", "basalt.json"));

    const piOverride = resolveBasaltPaths({
      host: "pi",
      env: { PI_CODING_AGENT_DIR: "~/pi-custom", PI_CONFIG_DIR: "ignored" },
      cwd: project,
    });
    assert.equal(piOverride.agentDir, path.join(home, "pi-custom"));
    assert.equal(piOverride.projectPath, path.join(project, ".pi", "basalt.json"));

    const ompDefault = resolveBasaltPaths({ host: "omp", env: {}, cwd: project });
    assert.equal(ompDefault.agentDir, path.join(home, ".omp", "agent"));
    assert.equal(ompDefault.globalPath, path.join(home, ".omp", "agent", "basalt.json"));
    assert.equal(ompDefault.projectPath, path.join(project, ".omp", "basalt.json"));
    assert.equal(ompDefault.cacheDir, path.join(home, ".omp", "agent", "basalt-cache"));

    const ompOverride = resolveBasaltPaths({
      host: "omp",
      env: { PI_CODING_AGENT_DIR: "~/omp-custom" },
      cwd: project,
    });
    assert.equal(ompOverride.agentDir, path.join(home, "omp-custom"));

    const ompConfig = resolveBasaltPaths({
      host: "omp",
      env: { PI_CONFIG_DIR: "custom-config" },
      cwd: project,
    });
    assert.equal(ompConfig.agentDir, path.join(home, "custom-config", "agent"));

    const profile = resolveBasaltPaths({
      host: "omp",
      env: {
        OMP_PROFILE: "work",
        PI_CODING_AGENT_DIR: "/ignored",
        PI_CONFIG_DIR: "custom-config",
      },
      cwd: project,
    });
    assert.equal(
      profile.agentDir,
      path.join(home, "custom-config", "profiles", "work", "agent"),
    );

    const legacyProfile = resolveBasaltPaths({
      host: "omp",
      env: { PI_PROFILE: "legacy" },
      cwd: project,
    });
    assert.equal(
      legacyProfile.agentDir,
      path.join(home, ".omp", "profiles", "legacy", "agent"),
    );

    const explicitDefault = resolveBasaltPaths({
      host: "omp",
      env: { OMP_PROFILE: "", PI_PROFILE: "legacy" },
      cwd: project,
    });
    assert.equal(explicitDefault.agentDir, path.join(home, ".omp", "agent"));
  });

  it("loads global and project config from the OMP roots", () => {
    const project = path.join(home, "project");
    const agentDir = path.join(home, ".omp", "agent");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(path.join(project, ".omp"), { recursive: true });
    writeFileSync(path.join(agentDir, "basalt.json"), JSON.stringify({
      servers: [{ name: "global-a", baseUrl: "http://localhost:9000" }],
    }));
    writeFileSync(path.join(project, ".omp", "basalt.json"), JSON.stringify({
      servers: [{ name: "project-a", baseUrl: "http://localhost:9001" }],
    }));
    const config = loadConfig({ host: "omp", env: {}, cwd: project });
    assert.deepEqual(config.servers.map((server) => server.name), ["global-a", "project-a"]);
  });

  it("writes and reads the cache under the OMP agent root", async () => {
    const server: BasaltServerConfig = { name: "server-a", baseUrl: "http://localhost:9000" };
    const mapped = mapBasaltModel(makeBasaltModel({ id: "model-a" }), server, [], "omp");
    assert.ok(mapped);
    await writeModelCache(server, makeSnapshot([mapped.raw]), [], {}, "omp");
    const ompCache = path.join(home, ".omp", "agent", "basalt-cache");
    assert.equal(readdirSync(ompCache).length, 1);
    assert.equal((await readModelCache(server, {}, "omp"))?.models[0]?.id, "model-a");
    assert.equal(await readModelCache(server, {}, "pi"), undefined);

    await writeModelCache(server, makeSnapshot([mapped.raw]), [], {}, "pi");
    const piCache = path.join(home, ".pi", "agent", "basalt-cache");
    assert.equal(readdirSync(piCache).length, 1);
    assert.equal((await readModelCache(server, {}, "pi"))?.models[0]?.id, "model-a");
  });
});

describe("OMP model mapping", () => {
  it("emits OMP thinking metadata without Pi-only fields or budgets", () => {
    const server: BasaltServerConfig = {
      name: "server-a",
      baseUrl: "http://localhost:9000",
      modelOverrides: { "model-a": { reasoningBudget: { low: 512 } } },
    };
    const row = makeBasaltModel({
      id: "model-a",
      reasoning: { supportedEfforts: ["low", "high", "custom-effort", "none"], defaultEffort: null },
    });
    const piMapped = mapBasaltModel(row, server);
    const ompMapped = mapBasaltModel(row, server, [], "omp");
    assert.ok(piMapped);
    assert.ok(ompMapped);
    assert.equal(piMapped.config.type, "chat");
    assert.ok(piMapped.config.thinkingLevelMap);
    assert.equal(ompMapped.config.type, undefined);
    assert.equal(ompMapped.config.thinkingLevelMap, undefined);
    assert.equal(ompMapped.config.samplingParamsByThinkingLevel, undefined);
    assert.equal(ompMapped.config.compat?.sendSessionAffinityHeaders, undefined);
    assert.deepEqual(ompMapped.config.thinking, {
      mode: "effort",
      efforts: ["low", "high"],
      effortMap: { low: "low", high: "high" },
    });
    assert.equal(ompMapped.config.thinking?.effortBudgets, undefined);

    const custom = mapBasaltModel(
      makeBasaltModel({ id: "model-a", reasoning: { supportedEfforts: ["custom-effort"], defaultEffort: null } }),
      server,
      [],
      "omp",
    );
    assert.deepEqual(custom?.config.thinking, {
      mode: "effort",
      efforts: ["high"],
      effortMap: { high: "custom-effort" },
    });
    const persistent = mapBasaltModel(
      makeBasaltModel({ id: "model-a", reasoning: { supportedEfforts: ["persistent"], defaultEffort: null } }),
      server,
      [],
      "omp",
    );
    assert.deepEqual(persistent?.config.thinking?.efforts, ["persistent"]);

    const provider = buildProviderConfig(server, [ompMapped], "omp");
    assert.equal(provider.name, undefined);
    assert.deepEqual(provider.headers, { "x-session-conversations": "1" });
    assert.equal(provider.models?.[0]?.type, undefined);
    assert.equal(provider.models?.[0]?.thinkingLevelMap, undefined);
    assert.equal(provider.models?.[0]?.samplingParamsByThinkingLevel, undefined);
    assert.equal(provider.models?.[0]?.compat?.sendSessionAffinityHeaders, undefined);

    const converted = buildProviderConfig(server, [piMapped], "omp");
    assert.deepEqual(converted.models?.[0]?.thinking, ompMapped.config.thinking);
    assert.equal(converted.models?.[0]?.type, undefined);
    assert.equal(converted.models?.[0]?.thinkingLevelMap, undefined);
    assert.equal(converted.models?.[0]?.samplingParamsByThinkingLevel, undefined);
    assert.deepEqual(mapBasaltModel(row, server), mapBasaltModel(row, server, [], "pi"));
  });

  it("shows the state and the model id in the OMP display name", () => {
    const server: BasaltServerConfig = {
      name: "server-a",
      baseUrl: "http://localhost:9000",
    };
    const loaded = mapBasaltModel(
      makeBasaltModel({ id: "model-a", reasoning: { supportedEfforts: ["high"], defaultEffort: null } }),
      server,
      [],
      "omp",
    );
    assert.equal(loaded?.config.name, "\u25cf model-a");
    const unloaded = mapBasaltModel(
      makeBasaltModel({ id: "model-b", state: "unloaded", stateRaw: "unloaded" }),
      server,
      [],
      "omp",
    );
    assert.equal(unloaded?.config.name, "\u25cb unloaded \u00b7 model-b");
    const cached = mapBasaltModel(
      makeBasaltModel({ id: "model-c", state: "unknown", stateRaw: "cached" }),
      server,
      [],
      "omp",
    );
    assert.equal(cached?.config.name, "? cached \u00b7 model-c");
    const pi = mapBasaltModel(
      makeBasaltModel({ id: "model-a", reasoning: { supportedEfforts: ["high"], defaultEffort: null } }),
      server,
    );
    assert.equal(pi?.config.name, "\u25cf Basalt \u00b7 32K \u00b7 think");
    const overridden = mapBasaltModel(
      makeBasaltModel({ id: "model-a" }),
      { ...server, modelOverrides: { "model-a": { name: "Custom name" } } },
      [],
      "omp",
    );
    assert.equal(overridden?.config.name, "Custom name");
  });
});

describe("OMP lifecycle and API guards", () => {
  it("skips model_select and refreshes the active model before agent start", async () => {
    const omp = statusSetup("omp");
    assert.equal(omp.handlers.has("model_select"), false);
    assert.equal(omp.handlers.has("before_agent_start"), true);
    await omp.handlers.get("session_start")!({}, omp.ctx);
    omp.ctx.model = { provider: omp.server.name, id: "model-b" };
    omp.ctx.cwd = path.join(home, "project");
    await omp.handlers.get("before_agent_start")!({}, omp.ctx);
    assert.deepEqual(omp.calls, ["watch model-b"]);
    assert.equal(omp.state.cwd, omp.ctx.cwd);

    const pi = statusSetup("pi");
    assert.equal(pi.handlers.has("model_select"), true);
  });

  it("cleans provider state when unregisterProvider is absent", () => {
    const state: BasaltRuntimeState = createRuntimeState();
    state.registeredProviders.add("server-a");
    assert.doesNotThrow(() => forgetServerState(emptyApi(), state, "server-a"));
    assert.equal(state.registeredProviders.has("server-a"), false);
  });
});

describe("review regressions", () => {
  it("treats invalid profiles as absent without throwing", () => {
    const project = path.join(home, "project");
    for (const env of [
      { OMP_PROFILE: "bad profile!" },
      { PI_PROFILE: "bad profile!" },
    ]) {
      assert.doesNotThrow(() => resolveBasaltPaths({ host: "omp", env, cwd: project }));
      const paths = resolveBasaltPaths({ host: "omp", env, cwd: project });
      assert.equal(paths.agentDir, path.join(home, ".omp", "agent"));
      assert.equal(paths.globalPath, path.join(home, ".omp", "agent", "basalt.json"));
      assert.doesNotThrow(() => resolveConfigPaths({ host: "omp", env, cwd: project }));
      assert.equal(
        getProjectConfigPath(project, "omp"),
        path.join(project, ".omp", "basalt.json"),
      );
    }
    const fallback = resolveBasaltPaths({
      host: "omp",
      env: { OMP_PROFILE: "bad profile!", PI_CODING_AGENT_DIR: "~/custom" },
      cwd: project,
    });
    assert.equal(fallback.agentDir, path.join(home, "custom"));
  });

  it("returns explicit paths without resolving profile or home", (t) => {
    t.mock.method(os, "homedir", () => {
      throw new Error("unexpected home resolution");
    });
    const globalPath = "global.json";
    const projectPath = "project.json";
    assert.deepEqual(
      resolveConfigPaths({
        host: "omp",
        env: { OMP_PROFILE: "bad profile!" },
        globalPath,
        projectPath,
      }),
      { globalPath, projectPath },
    );
  });

  it("registers the command during startup with an invalid profile", async (t) => {
    setupStartupDir(t);
    const agentDir = path.join(home, ".omp", "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(path.join(agentDir, "basalt.json"), JSON.stringify({ servers: [] }));
    process.env.PI_BASALT_STARTUP_MS = "0";
    process.env.OMP_PROFILE = "bad profile!";
    const { pi, handlers } = startupApi();
    let commandRegistered = false;
    pi.registerCommand = () => { commandRegistered = true; };
    const { default: extension } = await import("../index.ts");
    await extension(pi);
    assert.equal(commandRegistered, true);
    assert.equal(handlers.has("session_start"), true);
    assert.equal(handlers.has("session_shutdown"), true);
  });

  it("preserves recorded cwd when a handler context has no cwd", async () => {
    const recorded = path.join(home, "recorded");
    const stale = path.join(home, "stale");
    const state = createRuntimeState("omp", recorded);
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      cwd: stale,
      globalPath: path.join(home, "global.json"),
      projectPath: path.join(home, "project.json"),
      env: {},
    });
    const ctx = createMockCtx({ mode: "print" });
    await mock.commandHandler!("list", ctx.ctx);
    assert.equal(state.cwd, recorded);
  });

  it("returns an empty completion list when path resolution fails", (t) => {
    const state = createRuntimeState("omp");
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      env: { OMP_PROFILE: "bad profile!" },
    });
    t.mock.method(os, "homedir", () => {
      throw new Error("resolution failed");
    });
    assert.deepEqual(mock.getArgumentCompletions!(""), []);
  });

  it("registers cached models with OMP-shaped provider config", async (t) => {
    setupStartupDir(t);
    const agentDir = path.join(home, ".omp", "agent");
    mkdirSync(agentDir, { recursive: true });
    const server: BasaltServerConfig = {
      name: "server-a",
      baseUrl: "http://localhost:9000",
    };
    writeFileSync(path.join(agentDir, "basalt.json"), JSON.stringify({ servers: [server] }));
    const mapped = mapBasaltModel(makeBasaltModel({ id: "model-a" }), server, [], "omp");
    assert.ok(mapped);
    await writeModelCache(server, makeSnapshot([mapped.raw]), [], {}, "omp");
    process.env.PI_BASALT_STARTUP_MS = "0";
    let resolveFetch!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { resolveFetch = resolve; });
    t.mock.method(globalThis, "fetch", () => pending);
    const { pi, providers } = startupApi();
    const { default: extension } = await import("../index.ts");
    await extension(pi);
    await waitForCondition(() => providers.length === 1);
    assert.equal(providers.length, 1);
    const model = providers[0]!.models![0]!;
    assert.equal(model.name, "? cached \u00b7 model-a");
    assert.equal(model.type, undefined);
    assert.equal(model.thinkingLevelMap, undefined);
    assert.equal(model.samplingParamsByThinkingLevel, undefined);
    resolveFetch(Response.json({ data: [] }));
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it("reports config-load failure through session_start", async (t) => {
    setupStartupDir(t);
    const agentDir = path.join(home, ".omp", "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(path.join(agentDir, "basalt.json"), "{not valid json");
    process.env.PI_BASALT_STARTUP_MS = "0";
    const { pi, handlers } = startupApi();
    const { default: extension } = await import("../index.ts");
    await extension(pi);
    const ctx = createMockCtx({ mode: "print" });
    for (const handler of handlers.get("session_start") ?? []) {
      await handler({}, ctx.ctx);
    }
    assert.ok(ctx.notifications.some((notification) =>
      notification.level === "warning" && notification.msg.includes("Startup sync failed")
    ));
  });

  it("handles inherit, persistent, undefined, and auto during reconciliation", () => {
    const runReconciliation = (level: HostThinkingLevel | "auto" | undefined) => {
      const state = createRuntimeState("omp");
      const server: BasaltServerConfig = {
        name: "server-a",
        baseUrl: "http://localhost:9000",
      };
      const { mapped } = mapBasaltModels([makeBasaltModel({ id: "model-a" })], server, [], "omp");
      const result: ServerSyncResult = {
        ok: true,
        latencyMs: 1,
        server,
        models: mapped,
        skippedFailed: [],
        hasStarting: false,
        registeredCount: mapped.length,
        syncedAt: Date.now(),
      };
      state.results.set(server.name, result);
      const calls: HostThinkingLevel[] = [];
      const pi = emptyApi();
      pi.getThinkingLevel = () => level as HostThinkingLevel | undefined;
      pi.setThinkingLevel = (next) => { calls.push(next); };
      const ctx = createMockCtx({
        mode: "print",
        model: { provider: server.name, id: "model-a" },
      }).ctx;
      reconcileRefreshedSession(pi, state, ctx, [result]);
      return calls;
    };
    assert.deepEqual(runReconciliation("inherit"), ["inherit"]);
    assert.deepEqual(runReconciliation("persistent"), ["persistent"]);
    assert.deepEqual(runReconciliation(undefined), []);
    assert.deepEqual(runReconciliation("auto"), []);
  });

  it("omits thinking for empty, off-only, and none-only effort lists", () => {
    const server: BasaltServerConfig = {
      name: "server-a",
      baseUrl: "http://localhost:9000",
    };
    for (const supportedEfforts of [[], ["off"], ["none"]]) {
      const mapped = mapBasaltModel(
        makeBasaltModel({ id: "model-a", reasoning: { supportedEfforts, defaultEffort: null } }),
        server,
        [],
        "omp",
      );
      assert.equal(mapped?.config.reasoning, false);
      assert.equal(mapped?.config.thinking, undefined);
    }
    const overridden = mapBasaltModel(
      makeBasaltModel({ id: "model-a", reasoning: { supportedEfforts: ["off"], defaultEffort: null } }),
      {
        ...server,
        modelOverrides: { "model-a": { reasoning: true } },
      },
      [],
      "omp",
    );
    assert.equal(overridden?.config.reasoning, true);
    assert.equal(overridden?.config.thinking, undefined);
  });
});

describe("OMP session cwd startup", () => {
  it("reloads the project config and discovery when the session cwd changes", async (t) => {
    setupStartupDir(t);
    const cwdA = path.join(home, "project-a");
    const cwdB = path.join(home, "project-b");
    writeEmptyOmpGlobalConfig();
    writeOmpProject(cwdA, [{ name: "server-a", baseUrl: "http://localhost:9101" }]);
    writeOmpProject(cwdB, [{ name: "server-b", baseUrl: "http://localhost:9102" }]);
    process.chdir(cwdA);
    process.env.PI_BASALT_STARTUP_MS = "0";

    const urls: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/health")) return healthResponse();
      urls.push(url);
      return Response.json({ data: [{ id: url.includes("9101") ? "model-a" : "model-b" }] });
    });
    const { pi, handlers, providers } = startupApi();
    const { default: extension } = await import("../index.ts");
    await extension(pi);
    await flushStartup();
    assert.equal(urls.filter((url) => url.includes("9101")).length, 1);

    const ctx = createMockCtx({ mode: "print" }).ctx;
    ctx.cwd = cwdB;
    await emitSessionStart(handlers, ctx);

    assert.equal(urls.filter((url) => url.includes("9102")).length, 1);
    assert.equal(providers.at(-1)?.baseUrl, "http://localhost:9102/v1");
    assert.deepEqual(providers.at(-1)?.models?.map((model) => model.id), ["model-b"]);
  });

  it("does not run a second discovery for the same session cwd", async (t) => {
    setupStartupDir(t);
    const cwd = path.join(home, "project-a");
    writeEmptyOmpGlobalConfig();
    writeOmpProject(cwd, [{ name: "server-a", baseUrl: "http://localhost:9101" }]);
    process.chdir(cwd);
    process.env.PI_BASALT_STARTUP_MS = "0";

    let fetchCalls = 0;
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      if (String(input).endsWith("/health")) return healthResponse();
      fetchCalls += 1;
      return Response.json({ data: [{ id: "model-a" }] });
    });
    const { pi, handlers } = startupApi();
    const { default: extension } = await import("../index.ts");
    await extension(pi);
    await flushStartup();
    assert.equal(fetchCalls, 1);

    const ctx = createMockCtx({ mode: "print" }).ctx;
    ctx.cwd = cwd;
    await emitSessionStart(handlers, ctx);
    assert.equal(fetchCalls, 1);
  });

  it("warns for an invalid new config and recovers on a later cwd change", async (t) => {
    setupStartupDir(t);
    const cwdA = path.join(home, "project-a");
    const cwdB = path.join(home, "project-b");
    const cwdC = path.join(home, "project-c");
    writeEmptyOmpGlobalConfig();
    writeOmpProject(cwdA, [{ name: "server-a", baseUrl: "http://localhost:9101" }]);
    writeOmpProject(cwdC, [{ name: "server-c", baseUrl: "http://localhost:9103" }]);
    mkdirSync(cwdB, { recursive: true });
    mkdirSync(path.join(cwdB, ".omp"), { recursive: true });
    writeFileSync(path.join(cwdB, ".omp", "basalt.json"), "{not valid json");
    process.chdir(cwdA);
    process.env.PI_BASALT_STARTUP_MS = "0";

    const urls: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/health")) return healthResponse();
      urls.push(url);
      return Response.json({ data: [{ id: "model" }] });
    });
    const { pi, handlers, providers } = startupApi();
    const { default: extension } = await import("../index.ts");
    await extension(pi);
    await flushStartup();

    const invalidMock = createMockCtx({ mode: "print" });
    invalidMock.ctx.cwd = cwdB;
    await emitSessionStart(handlers, invalidMock.ctx);
    assert.ok(invalidMock.notifications.some((notification) =>
      notification.level === "warning" && notification.msg.includes("Startup sync failed")
    ));

    const ctxC = createMockCtx({ mode: "print" }).ctx;
    ctxC.cwd = cwdC;
    await emitSessionStart(handlers, ctxC);
    assert.equal(urls.filter((url) => url.includes("9103")).length, 1);
    assert.equal(providers.at(-1)?.baseUrl, "http://localhost:9103/v1");
  });

  it("clears the previous project when the new config is malformed", async (t) => {
    setupStartupDir(t);
    const cwdA = path.join(home, "project-a");
    const cwdB = path.join(home, "project-b");
    writeEmptyOmpGlobalConfig();
    const serverA: BasaltServerConfig = { name: "server-a", baseUrl: "http://localhost:9101" };
    const cachedServerA: BasaltServerConfig = { name: "cached-server-a", baseUrl: "http://localhost:9103" };
    writeOmpProject(cwdA, [serverA, cachedServerA]);
    mkdirSync(path.join(cwdB, ".omp"), { recursive: true });
    writeFileSync(path.join(cwdB, ".omp", "basalt.json"), "{not valid json");
    const cached = mapBasaltModel(makeBasaltModel({ id: "cached-model" }), cachedServerA, [], "omp");
    assert.ok(cached);
    await writeModelCache(cachedServerA, makeSnapshot([cached.raw]), [], {}, "omp");
    process.chdir(cwdA);
    process.env.PI_BASALT_STARTUP_MS = "0";

    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("9103")) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      }
      return discoveryResponse(input, { data: [{ id: "model-a" }] });
    });
    const { pi, handlers, providers, unregistered, commands } = startupApi();
    const { default: extension } = await import("../index.ts");
    await extension(pi);
    await waitForCondition(() => commands.length === 1 && providers.length === 2);
    await flushStartup();
    assert.equal(commands.length, 1);

    const before = createMockCtx({ mode: "print" });
    await commands[0]!.handler("list", before.ctx);
    assert.ok(before.notifications.some((notification) => notification.msg.includes("server-a")));
    assert.ok(commands[0]!.getArgumentCompletions?.("status ")?.some((entry) =>
      entry.value === "status server-a"
    ));

    const invalidMock = createMockCtx({ mode: "print" });
    invalidMock.ctx.cwd = cwdB;
    await emitSessionStart(handlers, invalidMock.ctx);
    assert.ok(invalidMock.notifications.some((notification) =>
      notification.level === "warning" && notification.msg.includes("Startup sync failed")
    ));
    assert.ok(unregistered.includes("server-a"));
    assert.ok(unregistered.includes("cached-server-a"));

    const after = createMockCtx({ mode: "print" });
    await commands[0]!.handler("list", after.ctx);
    const output = after.notifications.map((notification) => notification.msg).join("\n");
    assert.equal(output.includes("server-a"), false);
    assert.equal(output.includes("model-a"), false);
    assert.equal(commands[0]!.getArgumentCompletions?.("status ")?.some((entry) =>
      entry.value === "status server-a"
    ), false);
  });

  it("does not let an A-only discovery register after switching to valid B", async (t) => {
    setupStartupDir(t);
    const cwdA = path.join(home, "project-a");
    const cwdB = path.join(home, "project-b");
    writeEmptyOmpGlobalConfig();
    const serverA: BasaltServerConfig = { name: "server-a", baseUrl: "http://localhost:9101" };
    const serverB: BasaltServerConfig = { name: "server-b", baseUrl: "http://localhost:9102" };
    writeOmpProject(cwdA, [serverA]);
    writeOmpProject(cwdB, [serverB]);
    const cached = mapBasaltModel(makeBasaltModel({ id: "cached-a" }), serverA, [], "omp");
    assert.ok(cached);
    await writeModelCache(serverA, makeSnapshot([cached.raw]), [], {}, "omp");
    process.chdir(cwdA);
    process.env.PI_BASALT_STARTUP_MS = "0";

    let resolveA!: (response: Response) => void;
    let discoverySignal: AbortSignal | undefined;
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("9101")) {
        discoverySignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => { resolveA = resolve; });
      }
      return discoveryResponse(input, { data: [{ id: "model-b" }] });
    });
    const { pi, handlers, providers, unregistered, commands } = startupApi();
    const { default: extension } = await import("../index.ts");
    await extension(pi);
    await waitForCondition(() => providers.length === 1 && Boolean(discoverySignal));
    await flushStartup();
    assert.equal(providers.length, 1);
    assert.ok(discoverySignal);
    assert.equal(discoverySignal.aborted, false);

    const ctx = createMockCtx({ mode: "print" }).ctx;
    ctx.cwd = cwdB;
    await emitSessionStart(handlers, ctx);
    assert.equal(discoverySignal.aborted, true);
    assert.ok(unregistered.includes("server-a"));
    assert.equal(providers.length, 2);
    const registrationsAfterSwitch = providers.length;

    // Resolve the old request even though its signal was aborted. It must not
    // register a provider or recreate a result for the previous project.
    resolveA(Response.json({ data: [{ id: "model-a" }] }));
    await flushStartup();
    assert.equal(providers.length, registrationsAfterSwitch);

    const after = createMockCtx({ mode: "print" });
    await commands[0]!.handler("list", after.ctx);
    const output = after.notifications.map((notification) => notification.msg).join("\n");
    assert.equal(output.includes("server-a"), false);
    assert.equal(output.includes("model-a"), false);
    assert.ok(output.includes("server-b"));
  });

  it("does not register a cached provider twice when the cwd changes", async (t) => {
    setupStartupDir(t);
    const cwdA = path.join(home, "project-a");
    const cwdB = path.join(home, "project-b");
    writeEmptyOmpGlobalConfig();
    const serverA: BasaltServerConfig = { name: "shared", baseUrl: "http://localhost:9101" };
    const serverB: BasaltServerConfig = { name: "shared", baseUrl: "http://localhost:9102" };
    writeOmpProject(cwdA, [serverA]);
    writeOmpProject(cwdB, [serverB]);
    const cachedA = mapBasaltModel(makeBasaltModel({ id: "cached-a" }), serverA, [], "omp");
    const cachedB = mapBasaltModel(makeBasaltModel({ id: "cached-b" }), serverB, [], "omp");
    assert.ok(cachedA && cachedB);
    await writeModelCache(serverA, makeSnapshot([cachedA.raw]), [], {}, "omp");
    process.chdir(cwdA);
    process.env.PI_BASALT_STARTUP_MS = "0";

    t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }),
    );
    const { pi, handlers, providers } = startupApi();
    const { default: extension } = await import("../index.ts");
    await extension(pi);
    await waitForCondition(() => providers.length === 1);
    await flushStartup();
    assert.equal(providers.length, 1);

    // Replace the name-keyed cache with B's entry after A has registered its
    // provisional provider, then verify the cwd change does not register again.
    await writeModelCache(serverB, makeSnapshot([cachedB.raw]), [], {}, "omp");
    const ctx = createMockCtx({ mode: "print" }).ctx;
    ctx.cwd = cwdB;
    for (const handler of handlers.get("session_start") ?? []) {
      await handler({}, ctx);
    }
    await flushStartup();
    assert.equal(providers.length, 1);

    for (const handler of handlers.get("session_shutdown") ?? []) {
      await handler({}, ctx);
    }
    await flushStartup();
  });

  it("passes shutdown aborts to a cwd-change discovery without notifying", async (t) => {
    setupStartupDir(t);
    const cwdA = path.join(home, "project-a");
    const cwdB = path.join(home, "project-b");
    writeEmptyOmpGlobalConfig();
    writeOmpProject(cwdA, [{ name: "server-a", baseUrl: "http://localhost:9101" }]);
    writeOmpProject(cwdB, [{ name: "server-b", baseUrl: "http://localhost:9102" }]);
    process.chdir(cwdA);
    process.env.PI_BASALT_STARTUP_MS = "0";

    let discoverySignal: AbortSignal | undefined;
    t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
      if (!String(_input).includes("9102")) {
        return discoveryResponse(_input, { data: [{ id: "model-a" }] });
      }
      discoverySignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        discoverySignal?.addEventListener("abort", () => reject(discoverySignal?.reason));
      });
    });
    const { pi, handlers } = startupApi();
    const { default: extension } = await import("../index.ts");
    await extension(pi);
    await flushStartup();

    const ctx = createMockCtx({ mode: "print" });
    ctx.ctx.cwd = cwdB;
    for (const handler of handlers.get("session_start") ?? []) {
      await handler({}, ctx.ctx);
    }
    await flushStartup();
    assert.ok(discoverySignal);
    for (const handler of handlers.get("session_shutdown") ?? []) {
      await handler({}, ctx.ctx);
    }
    assert.equal(discoverySignal.aborted, true);
    await flushStartup();
    assert.deepEqual(ctx.notifications, []);
  });
});

describe("host and cwd propagation", () => {
  it("passes resolved host and cwd through full refresh", async () => {
    const state = createRuntimeState("pi", path.join(home, "other"));
    const project = path.join(home, "project");
    mkdirSync(path.join(project, ".omp"), { recursive: true });
    const server: BasaltServerConfig = {
      name: "server-a",
      baseUrl: "http://localhost:9000",
    };
    writeFileSync(path.join(project, ".omp", "basalt.json"), JSON.stringify({
      servers: [server],
    }));
    const globalPath = path.join(home, "global.json");
    writeFileSync(globalPath, JSON.stringify({ servers: [] }));
    let fetchCalls = 0;
    const options = {
      host: "omp" as const,
      cwd: project,
      globalPath,
      env: {},
      fetchImpl: async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/health")) return healthResponse();
        fetchCalls += 1;
        return Response.json({ data: [{ id: "model-a" }] });
      },
    };
    const ctx = createMockCtx({ mode: "print" });
    await handleRefresh(emptyApi(), state, ctx.ctx, "", options);
    assert.equal(fetchCalls, 1);
    assert.equal(state.results.get(server.name)?.ok, true);
  });

  it("uses the resolved options host for failed-model details", async () => {
    let budgetReads = 0;
    const server: BasaltServerConfig = {
      name: "server-a",
      baseUrl: "http://localhost:9000",
      modelOverrides: {
        "model-a": {
          get reasoningBudget() {
            budgetReads += 1;
            return { high: 512 };
          },
        },
      },
    };
    const state = createRuntimeState("pi");
    const result: ServerSyncResult = {
      ok: false,
      latencyMs: 1,
      server,
      models: [],
      skippedFailed: [makeBasaltModel({
        id: "model-a",
        state: "failed",
        stateRaw: "failed",
        reasoning: { supportedEfforts: ["high"], defaultEffort: null },
      })],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    };
    state.results.set(server.name, result);
    const lifecycle = {
      isRunning: () => false,
      async load() {},
      watch() {},
      cancel() {},
      cancelServer() {},
      cancelServersExcept() {},
      stop() {},
    };
    const options = {
      host: "omp" as const,
      cwd: home,
      globalPath: path.join(home, "global.json"),
      projectPath: path.join(home, "project.json"),
      env: {},
      lifecycle,
    };
    const ctx = createMockCtx({ mode: "print" });
    await handleInfo(state, ctx.ctx, "model-a", options);
    assert.equal(budgetReads, 0);
  });
});

describe("OMP live model state", () => {
  it("refreshes the active model name in place when the state changes on OMP", async () => {
    const omp = statusSetup("omp");
    await omp.handlers.get("session_start")!({}, omp.ctx);
    assert.equal(omp.ctx.model?.name, "\u25cb unloaded \u00b7 model-a");

    const model = omp.state.results.get(omp.server.name)!.models[0]!;
    model.status = "asleep";
    omp.monitor.refresh();
    assert.equal(omp.ctx.model?.name, "\u263e asleep \u00b7 model-a");
    model.status = "loaded";
    model.asleep = false;
    omp.monitor.refresh();
    assert.equal(omp.ctx.model?.name, "\u25cf model-a");

    // Pi refreshes names on re-registration, so its model objects stay untouched.
    const pi = statusSetup("pi");
    await pi.handlers.get("session_start")!({}, pi.ctx);
    assert.equal(pi.ctx.model?.name, undefined);
    pi.monitor.refresh();
    assert.equal(pi.ctx.model?.name, undefined);
  });

  it("refreshes the active model name when a load transition updates the runtime state", async () => {
    const handlers = new Map<string, Parameters<PiExtensionAPI["on"]>[1]>();
    const pi = emptyApi();
    pi.on = (event, handler) => { handlers.set(event, handler); };
    const state = createRuntimeState("omp");
    const server: BasaltServerConfig = {
      name: "server-a",
      baseUrl: "http://localhost:9000",
      timeoutMs: 5000,
    };
    const rows = (input: string | URL | Request, value: string) =>
      discoveryResponse(input, { data: [{ id: "model-a", status: { value } }] });
    await syncServer(pi, server, state, { fetchImpl: async (input) => rows(input, "unloaded") });
    let transitions = 0;
    let monitor: ReturnType<typeof createStatus> | undefined;
    const lifecycle = createLifecycle(pi, state, {
      pollIntervalMs: 5,
      onStateChange: () => {
        transitions += 1;
        monitor?.refreshModelName();
      },
      fetchImpl: async (url, init) =>
        init?.method === "POST"
          ? Response.json({ service: "basalt", status: "loaded", loaded: true })
          : rows(url, "loaded"),
    });
    monitor = createStatus(pi, state, lifecycle);
    monitor.install();
    const ctx = createMockCtx({
      mode: "print",
      model: { provider: server.name, id: "model-a" },
    }).ctx;
    await handlers.get("session_start")!({}, ctx);
    assert.equal(ctx.model?.name, "\u25cb unloaded \u00b7 model-a");
    await lifecycle.load(server, "model-a", ctx);
    assert.ok(transitions > 0);
    assert.equal(state.results.get(server.name)?.models[0]?.status, "loaded");
    assert.equal(ctx.model?.name, "\u25cf model-a");
  });

  it("labels a first-message watch as loading and settles on the final state", async () => {
    const handlers = new Map<string, Parameters<PiExtensionAPI["on"]>[1]>();
    const pi: PiExtensionAPI = {
      on(event, handler) { handlers.set(event, handler); },
      registerCommand() {},
      registerProvider() {},
      zod: { object() { return {}; } },
    };
    const state = createRuntimeState("omp");
    const server: BasaltServerConfig = {
      name: "server-a",
      baseUrl: "http://localhost:9000",
      timeoutMs: 5000,
    };
    const rows = (input: string | URL | Request, value: string) =>
      discoveryResponse(input, { data: [{ id: "model-a", status: { value } }] });
    await syncServer(pi, server, state, { fetchImpl: async (input) => rows(input, "unloaded") });
    let monitor: ReturnType<typeof createStatus> | undefined;
    const lifecycle = createLifecycle(pi, state, {
      pollIntervalMs: 5,
      fetchImpl: async (input) => rows(input, "loaded"),
      onStateChange: () => monitor?.refreshModelName(),
    });
    monitor = createStatus(pi, state, lifecycle);
    monitor.install();
    const ctx: PiCommandContext = {
      mode: "print",
      model: { provider: server.name, id: "model-a" },
      ui: {
        notify() {},
        async input() { return undefined; },
        async confirm() { return false; },
        async select() { return undefined; },
      },
    };
    await handlers.get("session_start")!({}, ctx);
    assert.equal(ctx.model?.name, "\u25cb unloaded \u00b7 model-a");
    await handlers.get("before_agent_start")!({}, ctx);
    assert.equal(ctx.model?.name, "\u25d0 loading \u00b7 model-a");
    const deadline = Date.now() + 2000;
    while (state.results.get(server.name)?.models[0]?.status !== "loaded" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(state.results.get(server.name)?.models[0]?.status, "loaded");
    assert.equal(ctx.model?.name, "\u25cf model-a");
  });

  it("does not restart a timed-out watch from the state-change hook", async (t) => {
    const handlers = new Map<string, Parameters<PiExtensionAPI["on"]>[1]>();
    const pi = emptyApi();
    pi.on = (event, handler) => { handlers.set(event, handler); };
    const state = createRuntimeState("omp");
    const server: BasaltServerConfig = {
      name: "server-a",
      baseUrl: "http://localhost:9000",
      timeoutMs: 5000,
      loadTimeoutMs: 40,
    };
    const rows = (input: string | URL | Request) =>
      discoveryResponse(input, { data: [{ id: "model-a", status: { value: "loading" } }] });
    await syncServer(pi, server, state, { fetchImpl: async (input) => rows(input) });
    let monitor: ReturnType<typeof createStatus> | undefined;
    let fetchCalls = 0;
    const lifecycle = createLifecycle(pi, state, {
      pollIntervalMs: 5,
      fetchImpl: async (input: RequestInfo | URL) => {
        fetchCalls += 1;
        return rows(input);
      },
      onStateChange: () => monitor?.refreshModelName(),
    });
    const watch = lifecycle.watch;
    let watches = 0;
    lifecycle.watch = (server, id, ctx) => {
      watches += 1;
      watch(server, id, ctx);
    };
    monitor = createStatus(pi, state, lifecycle);
    monitor.install();
    t.after(() => {
      monitor = undefined;
      lifecycle.stop();
    });
    const ctx = createMockCtx({
      mode: "print",
      model: { provider: server.name, id: "model-a" },
    }).ctx;
    await handlers.get("session_start")!({}, ctx);
    assert.equal(watches, 1);
    assert.equal(lifecycle.isRunning(server, "model-a"), true);

    const deadline = Date.now() + 1000;
    while (lifecycle.isRunning(server, "model-a") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(lifecycle.isRunning(server, "model-a"), false);
    const settledFetchCalls = fetchCalls;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(watches, 1);
    assert.equal(fetchCalls, settledFetchCalls);
    assert.equal(lifecycle.isRunning(server, "model-a"), false);
  });

  it("follows live OMP model switches without renaming another provider", async () => {
    const omp = statusSetup("omp");
    await omp.handlers.get("session_start")!({}, omp.ctx);
    const other = { provider: "other-server", id: "model-a", name: "Other model" };
    let selected: PiCommandContext["model"] = other;
    Object.defineProperty(omp.ctx, "model", {
      configurable: true,
      get: () => selected,
    });

    omp.monitor.refresh();
    assert.equal(other.name, "Other model");

    // Make the non-Basalt model the last handler selection, then switch back.
    await omp.handlers.get("session_start")!({}, omp.ctx);
    const mapped = omp.state.results.get(omp.server.name)!.models[0]!;
    mapped.status = "loaded";
    mapped.asleep = false;
    const basalt = { provider: omp.server.name, id: "model-a", name: "Basalt model" };
    selected = basalt;
    omp.monitor.refresh();
    assert.equal(basalt.name, "\u25cf model-a");

    // An initially missing model must not discard the handler context.
    const ctx = createMockCtx({ mode: "print" }).ctx;
    await omp.handlers.get("session_start")!({}, ctx);
    ctx.model = { provider: omp.server.name, id: "model-a" };
    await omp.handlers.get("before_agent_start")!({}, ctx);
    assert.equal(ctx.model.name, "\u25cf model-a");
  });

  it("keeps a configured model override name during refreshes", async () => {
    const omp = statusSetup("omp");
    omp.server.modelOverrides = { "model-a": { name: "Custom name" } };
    await omp.handlers.get("session_start")!({}, omp.ctx);
    assert.equal(omp.ctx.model?.name, "Custom name");

    const mapped = omp.state.results.get(omp.server.name)!.models[0]!;
    mapped.status = "loaded";
    mapped.asleep = false;
    omp.monitor.refresh();
    assert.equal(omp.ctx.model?.name, "Custom name");
  });

  it("labels a load that settles on failed instead of leaving it loading", async () => {
    const handlers = new Map<string, Parameters<PiExtensionAPI["on"]>[1]>();
    const pi = emptyApi();
    pi.on = (event, handler) => { handlers.set(event, handler); };
    const state = createRuntimeState("omp");
    const server: BasaltServerConfig = {
      name: "server-a",
      baseUrl: "http://localhost:9000",
      timeoutMs: 5000,
    };
    const rows = (input: string | URL | Request, value: string) =>
      discoveryResponse(input, { data: [{ id: "model-a", status: { value } }] });
    await syncServer(pi, server, state, { fetchImpl: async (input) => rows(input, "unloaded") });
    let monitor: ReturnType<typeof createStatus> | undefined;
    const lifecycle = createLifecycle(pi, state, {
      pollIntervalMs: 5,
      fetchImpl: async (url, init) =>
        init?.method === "POST"
          ? Response.json({ service: "basalt", status: "loaded", loaded: true })
          : rows(url, "failed"),
      onStateChange: () => monitor?.refreshModelName(),
    });
    monitor = createStatus(pi, state, lifecycle);
    monitor.install();
    const ctx = createMockCtx({
      mode: "print",
      model: { provider: server.name, id: "model-a" },
    }).ctx;
    await handlers.get("session_start")!({}, ctx);
    assert.equal(ctx.model?.name, "\u25cb unloaded \u00b7 model-a");
    await lifecycle.load(server, "model-a", ctx);
    assert.equal(state.results.get(server.name)?.models.length, 0);
    assert.equal(state.results.get(server.name)?.skippedFailed[0]?.id, "model-a");
    assert.equal(ctx.model?.name, "\u2715 failed \u00b7 model-a");
  });

  it("contains throwing lifecycle state-change callbacks", async () => {
    const state = createRuntimeState();
    const server: BasaltServerConfig = {
      name: "server-a",
      baseUrl: "http://localhost:9000",
      timeoutMs: 5000,
    };
    const rows = (input: string | URL | Request) =>
      discoveryResponse(input, { data: [{ id: "model-a", status: { value: "loaded" } }] });
    await syncServer(emptyApi(), server, state, { fetchImpl: async (input) => rows(input) });
    let callbacks = 0;
    const lifecycle = createLifecycle(emptyApi(), state, {
      fetchImpl: async (url, init) =>
        init?.method === "POST"
          ? Response.json({ service: "basalt", status: "loaded", loaded: true })
          : rows(url),
      onStateChange: () => {
        callbacks += 1;
        throw new Error("host callback failed");
      },
    });
    const ctx = createMockCtx({ mode: "print" }).ctx;
    await assert.doesNotReject(lifecycle.load(server, "model-a", ctx));
    assert.equal(callbacks, 2);
    assert.equal(lifecycle.isRunning(server, "model-a"), false);
  });
});

describe("OMP hidden model state", () => {
  it("renames hidden unloaded and asleep models without exposing them in views", async () => {
    const handlers = new Map<string, Parameters<PiExtensionAPI["on"]>[1]>();
    const pi = emptyApi();
    pi.on = (event, handler) => { handlers.set(event, handler); };
    const state = createRuntimeState("omp");
    const server: BasaltServerConfig = {
      name: "server-a",
      baseUrl: "http://localhost:9000",
      includeUnloaded: false,
    };
    const rows = (input: string | URL | Request, status: string, asleep = false) =>
      discoveryResponse(input, {
        data: [{
          id: "model-a",
          status: { value: status },
          ...(asleep ? { asleep: true } : {}),
        }],
      });
    await syncServer(pi, server, state, { fetchImpl: async (input) => rows(input, "loaded") });

    const lifecycle = {
      isRunning: () => false,
      async load() {},
      watch() {},
      cancel() {},
      cancelServer() {},
      cancelServersExcept() {},
      stop() {},
    };
    const monitor = createStatus(pi, state, lifecycle);
    monitor.install();
    const ctx = createMockCtx({
      mode: "print",
      model: { provider: server.name, id: "model-a" },
    }).ctx;
    await handlers.get("session_start")!({}, ctx);
    assert.equal(ctx.model?.name, "\u25cf model-a");

    await syncServer(pi, server, state, { fetchImpl: async (input) => rows(input, "unloaded") });
    monitor.refresh();
    assert.equal(ctx.model?.name, "\u25cb unloaded \u00b7 model-a");
    const unloaded = state.results.get(server.name)!;
    assert.equal(unloaded.models.length, 0);
    assert.deepEqual(unloaded.hidden?.map((row) => row.id), ["model-a"]);
    assert.equal(formatServerList(state).includes("model-a"), false);
    assert.equal(formatModelCatalog(state).includes("model-a"), false);

    await syncServer(pi, server, state, {
      fetchImpl: async (input) => rows(input, "loaded", true),
    });
    monitor.refresh();
    assert.equal(ctx.model?.name, "\u263e asleep \u00b7 model-a");
    assert.equal(state.results.get(server.name)?.models.length, 0);
    assert.equal(formatServerList(state).includes("model-a"), false);
    assert.equal(formatModelCatalog(state).includes("model-a"), false);

    server.modelOverrides = { "model-a": { name: "Custom name" } };
    await syncServer(pi, server, state, { fetchImpl: async (input) => rows(input, "unloaded") });
    monitor.refresh();
    assert.equal(ctx.model?.name, "Custom name");
  });
});

describe("OMP edit wizard", () => {
  async function runEdit(loadOnSelect?: BasaltServerConfig["loadOnSelect"]) {
    const paths = createTempPaths();
    const server: BasaltServerConfig = {
      name: "server-a",
      baseUrl: "http://localhost:9000",
      ...(loadOnSelect === undefined ? {} : { loadOnSelect }),
    };
    writeFileSync(paths.globalPath, JSON.stringify({ servers: [server] }));
    writeFileSync(paths.projectPath, JSON.stringify({ servers: [] }));
    const mock = createMockPi();
    const state = createRuntimeState("omp");
    registerBasaltCommand(mock.api, state, {
      globalPath: paths.globalPath,
      projectPath: paths.projectPath,
      env: {},
      fetchImpl: async (input) => discoveryResponse(input, {
        data: [{ id: "model-a", status: { value: "loaded" } }],
      }),
    });
    const ctx = createMockCtx({
      mode: "tui",
      inputs: ["", "", ""],
      selects: ["openai-completions", "Yes", "No"],
    });
    await mock.commandHandler!("edit server-a", ctx.ctx);
    const saved = JSON.parse(readFileSync(paths.globalPath, "utf8")) as {
      servers: Record<string, unknown>[];
    };
    return { ctx, savedServer: saved.servers[0]! };
  }

  it("skips the loadOnSelect prompt and preserves an existing lazy value", async () => {
    const { ctx, savedServer } = await runEdit("lazy");
    assert.equal(
      ctx.selectPrompts.some((prompt) => prompt.prompt === "Load model on select"),
      false,
    );
    assert.deepEqual(ctx.selectPrompts.map((prompt) => prompt.prompt), [
      "API protocol",
      "Include unloaded models",
      "Include video modality in Pi input",
    ]);
    assert.equal(savedServer.loadOnSelect, "lazy");
    assert.match(ctx.notifications.at(-1)?.msg ?? "", /Updated Basalt server/);
  });

  it("leaves loadOnSelect unset when it was unset", async () => {
    const { ctx, savedServer } = await runEdit();
    assert.equal(
      ctx.selectPrompts.some((prompt) => prompt.prompt === "Load model on select"),
      false,
    );
    assert.equal(Object.hasOwn(savedServer, "loadOnSelect"), false);
    assert.match(ctx.notifications.at(-1)?.msg ?? "", /Updated Basalt server/);
  });
});

describe("confirmation argument compatibility", () => {
  it("passes title and message when adding a server", async () => {
    const paths = createTempPaths();
    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      fetchImpl: failingFetch(),
    });
    const ctx = createMockCtx({
      mode: "tui",
      inputs: ["server-a", "http://localhost:9999", ""],
      selects: ["openai-completions"],
      confirms: [false],
    });
    const calls = captureConfirm(ctx);
    await mock.commandHandler!("add", ctx.ctx);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.message, "");
  });

  it("passes title and message when editing a server", async () => {
    const paths = createTempPaths();
    writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "server-a", baseUrl: "http://localhost:9000" }],
    }));
    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
      fetchImpl: failingFetch(),
    });
    const ctx = createMockCtx({
      mode: "tui",
      inputs: ["", "", ""],
      selects: ["openai-completions", "No", "No", "ask — prompt before loading"],
      confirms: [false],
    });
    const calls = captureConfirm(ctx);
    await mock.commandHandler!("edit server-a", ctx.ctx);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.message, "");
  });

  it("passes title and message when removing a server", async () => {
    const paths = createTempPaths();
    writeFileSync(paths.globalPath, JSON.stringify({
      servers: [{ name: "server-a", baseUrl: "http://localhost:9000" }],
    }));
    const mock = createMockPi();
    const state = createRuntimeState();
    registerBasaltCommand(mock.api, state, {
      ...paths,
      env: {},
    });
    const ctx = createMockCtx({ mode: "tui", confirms: [false] });
    const calls = captureConfirm(ctx);
    await mock.commandHandler!("remove server-a", ctx.ctx);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.message, "");
  });
});
