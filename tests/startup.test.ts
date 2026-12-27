import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  writeFileSync(".pi/agent/basalt.json", JSON.stringify({
    servers: [{ name: "test", baseUrl: "http://localhost:9000" }],
  }));
  const { default: extension } = await import("../index.ts");

  for (const budget of [undefined, "0", "10", "invalid"]) {
    await t.test(`budget ${budget}`, async (sub) => {
      if (budget === undefined) delete process.env.PI_BASALT_STARTUP_MS;
      else process.env.PI_BASALT_STARTUP_MS = budget;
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
      const startup = extension(pi).then(() => { ready = true; });
      await setImmediate();
      if (budget === "0" || budget === "10") await startup;
      assert.equal(ready, budget === "0" || budget === "10");
      assert.deepEqual(providers, []);
      resolve(Response.json({ data: [{ id: "demo" }] }));
      await startup;
      await setImmediate();
      assert.deepEqual(providers, ["test"]);
    });
  }

  await t.test("shutdown cancels background discovery", async (sub) => {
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
});
