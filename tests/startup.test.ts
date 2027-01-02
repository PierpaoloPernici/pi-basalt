import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import type {
  BasaltDiscoverySnapshot,
  BasaltHealth,
  BasaltModel,
} from "basalt-typescript-sdk";
import { removeModelCache, writeModelCache } from "../src/cache.ts";
import { makeBasaltModel } from "./helpers/basalt-model.ts";
import type { PiCommandContext, PiExtensionAPI } from "../src/types.ts";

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

async function waitForCondition(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

test("startup discovery", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-basalt-start-"));
  const cwd = process.cwd();
  const env = process.env;
  t.after(() => {
    process.chdir(cwd);
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  process.env = { ...env, HOME: dir, USERPROFILE: dir };
  t.mock.method(os, "homedir", () => dir);
  mkdirSync(".pi/agent", { recursive: true });
  const configPath = ".pi/agent/basalt.json";
  const writeConfig = async (extra?: Record<string, unknown>) => {
    // Queue behind any in-flight cache save for this server before starting a
    // fresh scenario, so an earlier write cannot repopulate the cache later.
    await removeModelCache("test", process.env, "pi");
    writeFileSync(configPath, JSON.stringify({
      ...extra,
      servers: [{ name: "test", baseUrl: "http://localhost:9000" }],
    }));
  };
  await writeConfig();
  const { default: extension } = await import("../index.ts");
  const healthResponse = () => Response.json({ service: "basalt", status: "ok" });

  for (const scenario of [
    { name: "default (300ms budget)", budget: undefined, expectImmediate: false, expectBounded: true },
    { name: "budget 0", budget: "0", expectImmediate: true, expectBounded: true },
    { name: "budget 10", budget: "10", expectImmediate: true, expectBounded: true },
    { name: "budget full", budget: "full", expectImmediate: false, expectBounded: false },
    { name: "budget invalid falls back to default", budget: "invalid", expectImmediate: false, expectBounded: true },
  ]) {
    await t.test(scenario.name, async (sub) => {
      await writeConfig();
      if (scenario.budget === undefined) delete process.env.PI_BASALT_STARTUP_MS;
      else process.env.PI_BASALT_STARTUP_MS = scenario.budget;
      let resolve!: (value: Response) => void;
      const response = new Promise<Response>((done) => { resolve = done; });
      sub.mock.method(globalThis, "fetch", (url: string) =>
        String(url).endsWith("/health") ? Promise.resolve(healthResponse()) : response);
      const providers: string[] = [];
      const pi: PiExtensionAPI = {
        registerProvider(name) { providers.push(name); },
        unregisterProvider() {},
        registerCommand() {},
        on() {},
      };
      let ready = false;
      const startedAt = Date.now();
      const startup = extension(pi).then(() => { ready = true; });
      await setImmediate();
      if (scenario.expectImmediate) {
        await startup;
        assert.equal(ready, true);
      } else if (scenario.expectBounded) {
        assert.equal(ready, false);
        await startup;
        assert.equal(ready, true);
        assert.ok(Date.now() - startedAt < 2000, "startup should unblock at the default budget");
      } else {
        assert.equal(ready, false);
      }
      assert.deepEqual(providers, []);
      resolve(Response.json({ data: [{ id: "demo" }] }));
      await startup;
      await setImmediate();
      assert.deepEqual(providers, ["test"]);
    });
  }

  for (const configBudget of [0, 10]) {
    await t.test(`config startupBudgetMs ${configBudget}`, async (sub) => {
      await writeConfig({ startupBudgetMs: configBudget });
      delete process.env.PI_BASALT_STARTUP_MS;
      let resolve!: (value: Response) => void;
      const response = new Promise<Response>((done) => { resolve = done; });
      sub.mock.method(globalThis, "fetch", (url: string) =>
        String(url).endsWith("/health") ? Promise.resolve(healthResponse()) : response);
      const providers: string[] = [];
      const pi: PiExtensionAPI = {
        registerProvider(name) { providers.push(name); },
        unregisterProvider() {},
        registerCommand() {},
        on() {},
      };
      const startup = extension(pi);
      await startup;
      assert.deepEqual(providers, []);
      resolve(Response.json({ data: [{ id: "demo" }] }));
      await setImmediate();
      await setImmediate();
      assert.deepEqual(providers, ["test"]);
    });
  }

  await t.test("PI_BASALT_STARTUP_MS overrides config startupBudgetMs", async (sub) => {
    await writeConfig({ startupBudgetMs: 0 });
    process.env.PI_BASALT_STARTUP_MS = "full";
    let resolve!: (value: Response) => void;
    const response = new Promise<Response>((done) => { resolve = done; });
    sub.mock.method(globalThis, "fetch", (url: string) =>
      String(url).endsWith("/health") ? Promise.resolve(healthResponse()) : response);
    const providers: string[] = [];
    let ready = false;
    const startup = extension({
      registerProvider(name) { providers.push(name); },
      unregisterProvider() {},
      registerCommand() {},
      on() {},
    }).then(() => { ready = true; });
    await setImmediate();
    assert.equal(ready, false);
    resolve(Response.json({ data: [{ id: "demo" }] }));
    await startup;
    assert.equal(ready, true);
    assert.deepEqual(providers, ["test"]);
  });

  await t.test("warm startup restores models before fetch and replaces them on success", async (sub) => {
    await writeConfig();
    process.env.PI_BASALT_STARTUP_MS = "full";
    const seen: string[] = [];
    const pi: PiExtensionAPI = {
      registerProvider(_, config) {
        const model = config.models![0]!;
        seen.push(model.id + " " + model.name);
      },
      unregisterProvider() {},
      registerCommand() {},
      on() {},
    };
    let respond!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { respond = resolve; });
    sub.mock.method(globalThis, "fetch", (url: string) => {
      if (String(url).endsWith("/health")) return Promise.resolve(healthResponse());
      return seen.length
        ? pending
        : Response.json({ data: [{ id: "original" }] });
    });
    await extension(pi);
    await waitForCondition(() => existsSync(".pi/agent/basalt-cache") && readdirSync(".pi/agent/basalt-cache").length === 1);
    delete process.env.PI_BASALT_STARTUP_MS;
    let ready = false;
    const startup = extension(pi).then(() => { ready = true; });
    await startup;
    assert.equal(ready, true);
    assert.match(seen[1]!, /^original .*cached/);
    respond(Response.json({ data: [{ id: "updated" }] }));
    await waitForCondition(() => seen.length >= 3);
    assert.match(seen[2]!, /^updated ●/);
  });

  await t.test("a slow cached server does not hold up an uncached server", async (sub) => {
    await writeConfig();
    delete process.env.PI_BASALT_STARTUP_MS;
    const providers: string[] = [];
    const pi: PiExtensionAPI = {
      registerProvider(name) { providers.push(name); },
      unregisterProvider() {},
      registerCommand() {},
      on() {},
    };
    let respond!: (value: Response) => void;
    const slow = new Promise<Response>(resolve => { respond = resolve; });
    const catalog = () => Response.json({ data: [{ id: "demo" }] });
    sub.mock.method(globalThis, "fetch", async (url: string) => {
      if (String(url).endsWith("/health")) return healthResponse();
      return providers.length && String(url).includes(":9000") ? slow : catalog();
    });
    await extension(pi);
    await waitForCondition(() => existsSync(".pi/agent/basalt-cache") && readdirSync(".pi/agent/basalt-cache").length === 1);
    writeFileSync(configPath, JSON.stringify({ servers: [
      { name: "test", baseUrl: "http://localhost:9000" },
      { name: "other", baseUrl: "http://localhost:9001" },
    ] }));
    let ready = false;
    const startup = extension(pi).then(() => { ready = true; });
    await startup;
    assert.equal(ready, true);
    assert.equal(providers[0], "test");
    assert.deepEqual([...providers.slice(1)].sort(), ["other", "test"]);
    respond(catalog());
    await waitForCondition(() => providers.length >= 4);
    assert.equal(providers.length, 4);
  });

  await t.test("offline discovery removes the provisional provider", async (sub) => {
    await writeConfig();
    process.env.PI_BASALT_STARTUP_MS = "full";
    const events: string[] = [];
    const pi: PiExtensionAPI = {
      registerProvider(name) { events.push(name); },
      unregisterProvider(name) { events.push("-" + name); },
      registerCommand() {},
      on() {},
    };
    let rejectOffline!: (err: Error) => void;
    const offline = new Promise<Response>((_resolve, reject) => { rejectOffline = reject; });
    sub.mock.method(globalThis, "fetch", (url: string) => {
      if (String(url).endsWith("/health")) return Promise.resolve(healthResponse());
      if (events.length) return offline;
      return Promise.resolve(Response.json({ data: [{ id: "demo" }] }));
    });
    await extension(pi);
    await waitForCondition(() => existsSync(".pi/agent/basalt-cache") && readdirSync(".pi/agent/basalt-cache").length === 1);
    delete process.env.PI_BASALT_STARTUP_MS;
    await extension(pi);
    assert.deepEqual(events, ["test", "test"]);
    rejectOffline(new Error("offline"));
    await waitForCondition(() => events.length >= 3);
    assert.deepEqual(events, ["test", "test", "-test"]);
  });

  await t.test("shutdown cancels background discovery", async (sub) => {
    await writeConfig();
    process.env.PI_BASALT_STARTUP_MS = "0";
    let signal: AbortSignal | undefined;
    sub.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal?.reason));
      });
    });
    const shutdown: Array<() => void> = [];
    await extension({
      registerProvider() { assert.fail("unexpected provider"); },
      unregisterProvider() {},
      registerCommand() {},
      on(event, handler) {
        if (event === "session_shutdown") shutdown.push(() => handler({}, {} as PiCommandContext));
      },
    });
    await setImmediate();
    assert.equal(signal?.aborted, false);
    shutdown.forEach((stop) => stop());
    assert.equal(signal?.aborted, true);
    await setImmediate();
  });

  await t.test("startup discovery and cache respect PI_CODING_AGENT_DIR", async (sub) => {
    const customAgentDir = join(dir, "custom-agent-dir");
    const customCacheDir = join(customAgentDir, "basalt-cache");
    mkdirSync(customAgentDir, { recursive: true });
    writeFileSync(
      join(customAgentDir, "basalt.json"),
      JSON.stringify({
        servers: [{ name: "override", baseUrl: "http://localhost:9001" }],
      }),
    );
    process.env.PI_CODING_AGENT_DIR = customAgentDir;
    process.env.PI_BASALT_STARTUP_MS = "full";
    sub.after(() => {
      delete process.env.PI_CODING_AGENT_DIR;
      delete process.env.PI_BASALT_STARTUP_MS;
    });
    sub.mock.method(globalThis, "fetch", async (url: string) =>
      String(url).endsWith("/health")
        ? healthResponse()
        : Response.json({ data: [{ id: "override-model" }] }),
    );
    const providers: string[] = [];
    await extension({
      registerProvider(name) { providers.push(name); },
      unregisterProvider() {},
      registerCommand() {},
      on() {},
    });
    assert.deepEqual(providers, ["override"]);
    await waitForCondition(() => existsSync(customCacheDir) && readdirSync(customCacheDir).length === 1);
    assert.equal(existsSync(customCacheDir), true);
    assert.equal(readdirSync(customCacheDir).length, 1);
  });

  await t.test("invalid global config notifies on session_start without registering providers", async () => {
    rmSync(".pi/agent/basalt-cache", { recursive: true, force: true });
    writeFileSync(configPath, "{not valid json");
    delete process.env.PI_BASALT_STARTUP_MS;
    const providers: string[] = [];
    const sessionStartHandlers: Array<(event: unknown, ctx: PiCommandContext) => Promise<void> | void> = [];
    await extension({
      registerProvider(name) { providers.push(name); },
      unregisterProvider() {},
      registerCommand() {},
      on(event, handler) {
        if (event === "session_start") sessionStartHandlers.push(handler);
      },
    });
    assert.deepEqual(providers, []);
    assert.ok(sessionStartHandlers.length >= 1);
    const notifications: Array<{ msg: string; level?: string }> = [];
    const ctx = {
      ui: {
        notify(msg: string, level?: "info" | "warning" | "error") {
          notifications.push({ msg, level });
        },
      },
    } as unknown as PiCommandContext;
    for (const handler of sessionStartHandlers) {
      await handler({}, ctx);
    }
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]!.level, "warning");
    assert.match(notifications[0]!.msg, /Startup sync failed: .* Run \/basalt refresh to retry\./);
  });

  await t.test("warm startup preserves modelOverrides name on provisional cached model", async (sub) => {
    rmSync(".pi/agent/basalt-cache", { recursive: true, force: true });
    writeFileSync(configPath, JSON.stringify({
      servers: [{
        name: "test",
        baseUrl: "http://localhost:9000",
        modelOverrides: { demo: { name: "Custom Demo" } },
      }],
    }));
    process.env.PI_BASALT_STARTUP_MS = "full";
    sub.after(() => {
      delete process.env.PI_BASALT_STARTUP_MS;
    });
    let callCount = 0;
    let resolvePending!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { resolvePending = resolve; });
    sub.mock.method(globalThis, "fetch", (url: string) => {
      if (String(url).endsWith("/health")) return Promise.resolve(healthResponse());
      callCount += 1;
      return callCount === 1 ? Response.json({ data: [{ id: "demo" }] }) : pending;
    });
    const registeredNames: string[] = [];
    const pi: PiExtensionAPI = {
      registerProvider(_, config) {
        registeredNames.push(config.models![0]!.name);
      },
      unregisterProvider() {},
      registerCommand() {},
      on() {},
    };
    await extension(pi);
    await waitForCondition(() => existsSync(".pi/agent/basalt-cache") && readdirSync(".pi/agent/basalt-cache").length === 1);
    delete process.env.PI_BASALT_STARTUP_MS;
    const startup = extension(pi);
    await startup;
    assert.equal(registeredNames[1], "? cached · Custom Demo");
    resolvePending(Response.json({ data: [{ id: "demo" }] }));
    await waitForCondition(() => registeredNames.length >= 3);
  });

  await t.test("provisional cache registration failure does not abort startup", async (sub) => {
    await writeConfig();
    process.env.PI_BASALT_STARTUP_MS = "full";
    sub.after(() => {
      delete process.env.PI_BASALT_STARTUP_MS;
    });
    let fetchCount = 0;
    let resolvePending!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { resolvePending = resolve; });
    sub.mock.method(globalThis, "fetch", (url: string) => {
      if (String(url).endsWith("/health")) return Promise.resolve(healthResponse());
      fetchCount += 1;
      return fetchCount === 1 ? Response.json({ data: [{ id: "demo" }] }) : pending;
    });
    await extension({
      registerProvider() {},
      unregisterProvider() {},
      registerCommand() {},
      on() {},
    });
    await waitForCondition(() => existsSync(".pi/agent/basalt-cache") && readdirSync(".pi/agent/basalt-cache").length === 1);
    delete process.env.PI_BASALT_STARTUP_MS;
    let attempts = 0;
    const providers: string[] = [];
    const startup = extension({
      registerProvider(name) {
        attempts += 1;
        if (attempts === 1) throw new Error("boom");
        providers.push(name);
      },
      unregisterProvider() {},
      registerCommand() {},
      on() {},
    });
    await startup;
    assert.equal(attempts, 1);
    assert.deepEqual(providers, []);
    resolvePending(Response.json({ data: [{ id: "demo" }] }));
    await waitForCondition(() => providers.length >= 1);
    assert.deepEqual(providers, ["test"]);
  });

  await t.test("session_start notifies on failed discovery and skips notification after shutdown", async (sub) => {
    sub.after(() => {
      delete process.env.PI_BASALT_STARTUP_MS;
    });

    await sub.test("notifies warning when discovery fails", async (inner) => {
      await writeConfig();
      process.env.PI_BASALT_STARTUP_MS = "0";
      inner.mock.method(globalThis, "fetch", async () => {
        throw new Error("boom");
      });
      const sessionStartHandlers: Array<(event: unknown, ctx: PiCommandContext) => Promise<void> | void> = [];
      await extension({
        registerProvider() {},
        unregisterProvider() {},
        registerCommand() {},
        on(event, handler) {
          if (event === "session_start") sessionStartHandlers.push(handler);
        },
      });
      assert.ok(sessionStartHandlers.length >= 1);
      const notifications: Array<{ msg: string; level?: string }> = [];
      const ctx = {
        ui: {
          notify(msg: string, level?: "info" | "warning" | "error") {
            notifications.push({ msg, level });
          },
        },
      } as unknown as PiCommandContext;
      for (const handler of sessionStartHandlers) {
        await handler({}, ctx);
      }
      await setImmediate();
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0]!.level, "warning");
      assert.match(notifications[0]!.msg, /test.*Run \/basalt refresh/);
    });

    await sub.test("does not notify when session_shutdown aborts discovery", async (inner) => {
      await writeConfig();
      process.env.PI_BASALT_STARTUP_MS = "0";
      let rejectFetch!: (reason?: unknown) => void;
      inner.mock.method(globalThis, "fetch", () => new Promise<Response>((_resolve, reject) => {
        rejectFetch = reject;
      }));
      const handlers = new Map<string, Array<(event: unknown, ctx: PiCommandContext) => Promise<void> | void>>();
      await extension({
        registerProvider() {},
        unregisterProvider() {},
        registerCommand() {},
        on(event, handler) {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
        },
      });
      const notifications: Array<{ msg: string; level?: string }> = [];
      const ctx = {
        ui: {
          notify(msg: string, level?: "info" | "warning" | "error") {
            notifications.push({ msg, level });
          },
        },
      } as unknown as PiCommandContext;
      for (const handler of handlers.get("session_start") ?? []) {
        await handler({}, ctx);
      }
      for (const handler of handlers.get("session_shutdown") ?? []) {
        await handler({}, ctx);
      }
      rejectFetch(new Error("boom"));
      await setImmediate();
      assert.deepEqual(notifications, []);
    });
  });

  await t.test("fast live discovery is never overwritten by a stale cached read", async (sub) => {
    await writeConfig({ startupBudgetMs: 0 });
    delete process.env.PI_BASALT_STARTUP_MS;
    const server = { name: "test", baseUrl: "http://localhost:9000" };
    await writeModelCache(server, makeSnapshot([makeBasaltModel({ id: "cached-model" })]), []);
    sub.mock.method(globalThis, "fetch", async (url: string) =>
      String(url).endsWith("/health")
        ? healthResponse()
        : Response.json({ data: [{ id: "live-model" }] }),
    );
    const registrations: string[] = [];
    const pi: PiExtensionAPI = {
      registerProvider(_name, config) {
        registrations.push(config.models?.[0]?.id ?? "");
      },
      unregisterProvider() {},
      registerCommand() {},
      on() {},
    };
    await extension(pi);
    await waitForCondition(() => registrations.includes("live-model"));
    // Give any in-flight async cache read ample time to settle and confirm it never overwrites.
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    const liveIndex = registrations.indexOf("live-model");
    assert.ok(liveIndex >= 0, "expected live-model to be registered");
    assert.equal(registrations.at(-1), "live-model");
    assert.equal(
      registrations.slice(liveIndex + 1).includes("cached-model"),
      false,
      "stale cached-model must never overwrite live-model",
    );
  });

  await t.test("uncached 5th server claims an initial discovery slot ahead of 4 slow cached servers", async (sub) => {
    rmSync(".pi/agent/basalt-cache", { recursive: true, force: true });
    delete process.env.PI_BASALT_STARTUP_MS;
    const cachedServers = [
      { name: "cached-1", baseUrl: "http://localhost:9101" },
      { name: "cached-2", baseUrl: "http://localhost:9102" },
      { name: "cached-3", baseUrl: "http://localhost:9103" },
      { name: "cached-4", baseUrl: "http://localhost:9104" },
    ];
    const coldServer = { name: "cold-5", baseUrl: "http://localhost:9105" };
    for (const server of cachedServers) {
      await writeModelCache(server, makeSnapshot([makeBasaltModel({ id: `${server.name}-model` })]), []);
    }
    writeFileSync(configPath, JSON.stringify({
      startupBudgetMs: 300,
      servers: [...cachedServers, coldServer],
    }));

    const seenOrigins: string[] = [];
    sub.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
      const target = String(url);
      const origin = new URL(target).origin;
      if (!seenOrigins.includes(origin)) {
        seenOrigins.push(origin);
      }
      if (origin === coldServer.baseUrl) {
        return Promise.resolve(
          target.endsWith("/health")
            ? healthResponse()
            : Response.json({ data: [{ id: "cold-model" }] }),
        );
      }
      const signal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason));
      });
    });

    const registrations = new Map<string, string[]>();
    const shutdownHandlers: Array<() => void> = [];
    const pi: PiExtensionAPI = {
      registerProvider(name, config) {
        registrations.set(name, (config.models ?? []).map((m) => m.id));
      },
      unregisterProvider() {},
      registerCommand() {},
      on(event, handler) {
        if (event === "session_shutdown") shutdownHandlers.push(() => handler({}, {} as PiCommandContext));
      },
    };
    sub.after(() => {
      for (const stop of shutdownHandlers) stop();
    });

    await extension(pi);
    assert.ok(
      seenOrigins.slice(0, 4).includes(coldServer.baseUrl),
      `expected cold server in first 4 discovery slots, got: ${seenOrigins.join(", ")}`,
    );
    assert.deepEqual(registrations.get("cold-5"), ["cold-model"]);
  });
});
