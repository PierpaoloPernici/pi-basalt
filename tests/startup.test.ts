import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import type { PiCommandContext, PiExtensionAPI } from "../src/types.ts";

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
  const writeConfig = (extra?: Record<string, unknown>) => {
    rmSync(".pi/agent/basalt-cache", { recursive: true, force: true });
    writeFileSync(configPath, JSON.stringify({
      ...extra,
      servers: [{ name: "test", baseUrl: "http://localhost:9000" }],
    }));
  };
  writeConfig();
  const { default: extension } = await import("../index.ts");

  for (const scenario of [
    { name: "default (300ms budget)", budget: undefined, expectImmediate: false, expectBounded: true },
    { name: "budget 0", budget: "0", expectImmediate: true, expectBounded: true },
    { name: "budget 10", budget: "10", expectImmediate: true, expectBounded: true },
    { name: "budget full", budget: "full", expectImmediate: false, expectBounded: false },
    { name: "budget invalid falls back to default", budget: "invalid", expectImmediate: false, expectBounded: true },
  ]) {
    await t.test(scenario.name, async (sub) => {
      writeConfig();
      if (scenario.budget === undefined) delete process.env.PI_BASALT_STARTUP_MS;
      else process.env.PI_BASALT_STARTUP_MS = scenario.budget;
      let resolve!: (value: Response) => void;
      const response = new Promise<Response>((done) => { resolve = done; });
      sub.mock.method(globalThis, "fetch", () => response);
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
      writeConfig({ startupBudgetMs: configBudget });
      delete process.env.PI_BASALT_STARTUP_MS;
      let resolve!: (value: Response) => void;
      const response = new Promise<Response>((done) => { resolve = done; });
      sub.mock.method(globalThis, "fetch", () => response);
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
    writeConfig({ startupBudgetMs: 0 });
    process.env.PI_BASALT_STARTUP_MS = "full";
    let resolve!: (value: Response) => void;
    const response = new Promise<Response>((done) => { resolve = done; });
    sub.mock.method(globalThis, "fetch", () => response);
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
    writeConfig();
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
    sub.mock.method(globalThis, "fetch", () => seen.length
      ? pending
      : Response.json({ data: [{ id: "original" }] }));
    await extension(pi);
    delete process.env.PI_BASALT_STARTUP_MS;
    let ready = false;
    const startup = extension(pi).then(() => { ready = true; });
    await setImmediate();
    assert.equal(ready, true);
    assert.match(seen[1]!, /^original .*cached/);
    respond(Response.json({ data: [{ id: "updated" }] }));
    await startup;
    await setImmediate();
    assert.match(seen[2]!, /^updated ●/);
  });

  await t.test("a slow cached server does not hold up an uncached server", async (sub) => {
    writeConfig();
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
    sub.mock.method(globalThis, "fetch", async (url: string) =>
      providers.length && String(url).includes(":9000") ? slow : catalog());
    await extension(pi);
    writeFileSync(configPath, JSON.stringify({ servers: [
      { name: "test", baseUrl: "http://localhost:9000" },
      { name: "other", baseUrl: "http://localhost:9001" },
    ] }));
    let ready = false;
    const startup = extension(pi).then(() => { ready = true; });
    await setImmediate();
    assert.equal(ready, true);
    assert.deepEqual(providers, ["test", "test", "other"]);
    respond(catalog());
    await startup;
    await setImmediate();
    assert.equal(providers.length, 4);
  });

  await t.test("offline discovery removes the provisional provider", async (sub) => {
    writeConfig();
    process.env.PI_BASALT_STARTUP_MS = "full";
    const events: string[] = [];
    const pi: PiExtensionAPI = {
      registerProvider(name) { events.push(name); },
      unregisterProvider(name) { events.push("-" + name); },
      registerCommand() {},
      on() {},
    };
    sub.mock.method(globalThis, "fetch", async () => {
      if (events.length) throw new Error("offline");
      return Response.json({ data: [{ id: "demo" }] });
    });
    await extension(pi);
    delete process.env.PI_BASALT_STARTUP_MS;
    await extension(pi);
    await setImmediate();
    assert.deepEqual(events, ["test", "test", "-test"]);
  });

  await t.test("shutdown cancels background discovery", async (sub) => {
    writeConfig();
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
    sub.mock.method(globalThis, "fetch", async () =>
      Response.json({ data: [{ id: "override-model" }] }),
    );
    const providers: string[] = [];
    await extension({
      registerProvider(name) { providers.push(name); },
      unregisterProvider() {},
      registerCommand() {},
      on() {},
    });
    assert.deepEqual(providers, ["override"]);
    assert.equal(existsSync(customCacheDir), true);
    assert.equal(readdirSync(customCacheDir).length, 1);
  });
});
