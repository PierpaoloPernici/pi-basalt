import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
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
import { mapBasaltModel } from "../src/mapper.ts";
import { registerBasaltCommand } from "../src/register.ts";
import { handleRefresh } from "../src/commands/diagnostics.ts";
import { createRuntimeState, forgetServerState } from "../src/sync.ts";
import type {
  BasaltRuntimeState,
  BasaltServerConfig,
  PiExtensionAPI,
  PiProviderConfigInput,
} from "../src/types.ts";
import {
  cleanupTempDirs,
  createMockCtx,
  createMockPi,
  createTempPaths,
} from "./helpers/commands-harness.ts";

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
  const pi = emptyApi();
  pi.zod = { object() { return {}; } };
  pi.on = (event, handler) => {
    const list = handlers.get(event) ?? [];
    list.push(handler);
    handlers.set(event, list);
  };
  pi.registerProvider = (_name, config) => { providers.push(config); };
  return { pi, handlers, providers };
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

  it("writes and reads the cache under the OMP agent root", () => {
    const server: BasaltServerConfig = { name: "server-a", baseUrl: "http://localhost:9000" };
    const mapped = mapBasaltModel({ id: "model-a" }, server);
    assert.ok(mapped);
    writeModelCache(server, [mapped], [], {}, "omp");
    const ompCache = path.join(home, ".omp", "agent", "basalt-cache");
    assert.equal(readdirSync(ompCache).length, 1);
    assert.equal(readModelCache(server, {}, "omp")?.[0]?.id, "model-a");
    assert.equal(readModelCache(server, {}, "pi"), undefined);

    writeModelCache(server, [mapped], [], {}, "pi");
    const piCache = path.join(home, ".pi", "agent", "basalt-cache");
    assert.equal(readdirSync(piCache).length, 1);
    assert.equal(readModelCache(server, {}, "pi")?.[0]?.id, "model-a");
  });
});

describe("OMP lifecycle and API guards", () => {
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
      fetchImpl: async () => {
        fetchCalls += 1;
        return Response.json({ data: [{ id: "model-a" }] });
      },
    };
    const ctx = createMockCtx({ mode: "print" });
    await handleRefresh(emptyApi(), state, ctx.ctx, "", options);
    assert.equal(fetchCalls, 1);
    assert.equal(state.results.get(server.name)?.ok, true);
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
