import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import type { BasaltCacheStore, BasaltDiscoverySnapshot, BasaltHealth, BasaltModel } from "basalt-typescript-sdk";
import { readModelCache, removeModelCache, writeModelCache } from "../src/cache.ts";
import { createRuntimeState, removeAndUnregisterServer } from "../src/sync.ts";
import type { BasaltServerConfig } from "../src/types.ts";
import { makeBasaltModel } from "./helpers/basalt-model.ts";

let tempHome: string;
beforeEach((t) => {
  if (!("mock" in t)) throw new Error("Expected test context");
  tempHome = mkdtempSync(join(tmpdir(), "pi-basalt-cache-"));
  t.mock.method(os, "homedir", () => tempHome);
  t.after(() => rmSync(tempHome, { recursive: true, force: true }));
});

function cacheDir(base = join(tempHome, ".pi", "agent")): string {
  return join(base, "basalt-cache");
}

function cachePath(base = join(tempHome, ".pi", "agent")): string {
  const dir = cacheDir(base);
  const files = readdirSync(dir);
  assert.ok(files.length > 0, "Expected at least one cache file");
  return join(dir, files[0]!);
}

function health(): BasaltHealth {
  return {
    status: "ok",
    httpStatus: 200,
    service: "basalt",
    apiKey: true,
    model: "m1",
    maxContext: 8192,
    images: true,
    loaded: true,
    loading: false,
    percent: 100,
    progress: 1,
    message: "dynamic-message",
    contextLimited: false,
    swap: null,
    startup: null,
    loadedModels: null,
    queueLimits: null,
    paused: false,
  };
}

function model(id = "m1"): BasaltModel {
  return makeBasaltModel({
    id,
    state: "loaded",
    stateRaw: "loaded",
    running: 9,
    queued: 2,
    card: { gpus: null, gpuIds: null, kv: "extra", slots: null, video: null },
    contextLength: 8192,
    contextSource: "context_length",
    inputModalities: ["text", "image"],
    reasoning: { supportedEfforts: ["high"], defaultEffort: "high" },
    parent: "base-m",
  });
}

function snapshot(
  models: BasaltModel[] = [model()],
  overrides: Partial<BasaltDiscoverySnapshot> = {},
): BasaltDiscoverySnapshot {
  return {
    health: health(),
    models,
    complete: true,
    issues: [],
    observedAt: new Date().toISOString(),
    ...overrides,
  };
}

function failingStore(): BasaltCacheStore {
  return {
    async get() {
      throw new Error("cache store read unavailable");
    },
    async set() {
      throw new Error("cache store write unavailable");
    },
    async delete() {
      throw new Error("cache store delete unavailable");
    },
  };
}

describe("model cache", () => {
  it("round trips only stable whitelisted model fields with private permissions", async () => {
    const server: BasaltServerConfig = { name: "local", baseUrl: "http://localhost", apiKey: "secret" };
    assert.equal(await writeModelCache(server, snapshot(), ["secret"]), true);
    const cachedSnapshot = await readModelCache(server);
    assert.ok(cachedSnapshot);
    assert.equal(cachedSnapshot.models.length, 1);
    assert.equal(cachedSnapshot.health.apiKey, null);
    assert.equal(cachedSnapshot.health.message, null);
    const cached = cachedSnapshot.models[0]!;
    assert.equal(cached.id, "m1");
    assert.equal(cached.state, "unknown");
    assert.equal(cached.stateRaw, null);
    assert.equal(cached.contextLength, 8192);
    assert.deepEqual(cached.inputModalities, ["text", "image"]);
    assert.deepEqual(cached.reasoning, { supportedEfforts: ["high"], defaultEffort: "high" });
    assert.equal(cached.parent, "base-m");
    assert.equal(cached.running, null);
    assert.equal(cached.queued, null);
    assert.equal(cached.card, null);

    const dir = cacheDir();
    const path = cachePath();
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const data = readFileSync(path, "utf8");
    assert.equal(data.includes("secret"), false);
    assert.equal(data.includes("health-secret"), false);
    assert.equal(data.includes("dynamic-message"), false);
    assert.equal(data.includes("extra"), false);
    assert.equal(data.includes('"running":9'), false);
  });

  it("deletes only the removed server's cache after a successful removal", async () => {
    const server = { name: "local", baseUrl: "http://localhost" };
    const other = { ...server, name: "other" };
    const configPath = join(tempHome, "basalt.json");
    writeFileSync(configPath, JSON.stringify({ servers: [server] }));
    assert.equal(await writeModelCache(server, snapshot(), []), true);
    assert.equal(await writeModelCache(other, snapshot(), []), true);

    const pendingRemovals: Promise<boolean>[] = [];
    const state = createRuntimeState();
    state.removeModels = (name, env, host) => {
      const p = removeModelCache(name, env, host);
      pendingRemovals.push(p);
      return p;
    };
    const pi = { registerProvider() {}, unregisterProvider() {}, registerCommand() {}, on() {} };

    assert.equal(removeAndUnregisterServer(pi, other.name, state, configPath), false);
    assert.equal(removeAndUnregisterServer(pi, server.name, state, configPath), true);
    await Promise.all(pendingRemovals);

    assert.equal(await readModelCache(server), undefined);
    assert.ok(await readModelCache(other));
    assert.equal(readdirSync(cacheDir()).length, 1);
  });

  it("ignores expired entries via now clock override and corrupt JSON", async () => {
    const server = { name: "local", baseUrl: "http://localhost" };
    const t0 = 1_700_000_000_000;
    const ttlMs = 24 * 60 * 60 * 1000;

    assert.equal(
      await writeModelCache(
        server,
        snapshot([model()], { observedAt: new Date(t0).toISOString() }),
        [],
        process.env,
        "pi",
        { now: () => t0 },
      ),
      true,
    );
    assert.ok(await readModelCache(server, process.env, "pi", { now: () => t0 + ttlMs - 1 }));
    assert.equal(await readModelCache(server, process.env, "pi", { now: () => t0 + ttlMs + 1 }), undefined);

    writeFileSync(cachePath(), "{");
    assert.equal(await readModelCache(server), undefined);
  });

  it("drops rows containing credentials even when JSON would escape them", async () => {
    const server = { name: "local", baseUrl: "http://localhost" };
    const secret = 'test"credential';
    assert.equal(await writeModelCache(server, snapshot([model(), model(secret)]), [secret]), true);
    const cached = await readModelCache(server);
    assert.deepEqual(cached?.models.map((row) => row.id), ["m1"]);

    assert.equal(await writeModelCache(server, snapshot([model(secret)]), [secret]), true);
    assert.equal(await readModelCache(server), undefined);
  });

  it("rejects changed configuration and invalidates on an empty complete catalog", async () => {
    const server: BasaltServerConfig = { name: "local", baseUrl: "http://localhost", headers: { Authorization: "$KEY" } };
    assert.equal(await writeModelCache(server, snapshot(), []), true);
    assert.ok(await readModelCache(server));
    assert.equal(await readModelCache({ ...server, baseUrl: "http://elsewhere" }), undefined);

    assert.equal(await writeModelCache(server, snapshot([], { complete: true }), []), true);
    assert.equal(await readModelCache(server), undefined);
  });

  it("isolates credential changes via opaque hashed namespace without storing raw secrets", async () => {
    const apiKeyA = "sk-alpha-super-secret-value";
    const apiKeyB = "sk-bravo-super-secret-value";
    const headerSecretA = "Bearer hdr-token-alpha";
    const headerSecretB = "Bearer hdr-token-bravo";

    const serverWithKey: BasaltServerConfig = { name: "auth-key", baseUrl: "http://localhost", apiKey: apiKeyA };
    assert.equal(await writeModelCache(serverWithKey, snapshot(), [apiKeyA]), true);
    assert.ok(await readModelCache(serverWithKey));
    assert.equal(await readModelCache({ ...serverWithKey, apiKey: apiKeyB }), undefined);

    const serverWithHeaders: BasaltServerConfig = {
      name: "auth-hdr",
      baseUrl: "http://localhost",
      headers: { Authorization: headerSecretA },
    };
    assert.equal(await writeModelCache(serverWithHeaders, snapshot(), [headerSecretA]), true);
    assert.ok(await readModelCache(serverWithHeaders));
    assert.equal(
      await readModelCache({ ...serverWithHeaders, headers: { Authorization: headerSecretB } }),
      undefined,
    );

    const files = readdirSync(cacheDir());
    assert.equal(files.length, 2);
    for (const file of files) {
      assert.equal(file.includes(apiKeyA), false);
      assert.equal(file.includes(headerSecretA), false);
      const raw = readFileSync(join(cacheDir(), file), "utf8");
      assert.equal(raw.includes(apiKeyA), false);
      assert.equal(raw.includes(apiKeyB), false);
      assert.equal(raw.includes(headerSecretA), false);
      assert.equal(raw.includes(headerSecretB), false);
    }
  });

  it("returns undefined/false gracefully when a custom BasaltCacheStore throws", async () => {
    const server: BasaltServerConfig = { name: "local", baseUrl: "http://localhost" };
    const store = failingStore();

    assert.equal(await readModelCache(server, process.env, "pi", { store }), undefined);
    assert.equal(await writeModelCache(server, snapshot(), [], process.env, "pi", { store }), false);
    assert.equal(
      await writeModelCache(server, snapshot([], { complete: true }), [], process.env, "pi", { store }),
      false,
    );
  });

  it("leaves no .tmp files behind after atomic writes", async () => {
    const server: BasaltServerConfig = { name: "atomic", baseUrl: "http://localhost" };
    assert.equal(await writeModelCache(server, snapshot([model("m1")]), []), true);
    assert.equal(await writeModelCache(server, snapshot([model("m2")]), []), true);
    const files = readdirSync(cacheDir());
    assert.equal(files.length, 1);
    assert.equal(files.some((f) => f.endsWith(".tmp")), false);
    assert.equal((await readModelCache(server))?.models[0]?.id, "m2");
  });

  it("does not wipe a warm cache on an incomplete empty snapshot", async () => {
    const server: BasaltServerConfig = { name: "local", baseUrl: "http://localhost" };
    assert.equal(await writeModelCache(server, snapshot([model("warm")]), []), true);
    assert.equal(await writeModelCache(server, snapshot([], { complete: false }), []), false);
    const cached = await readModelCache(server);
    assert.ok(cached);
    assert.deepEqual(cached.models.map((m) => m.id), ["warm"]);
  });

  it("uses PI_CODING_AGENT_DIR when provided via env argument or process.env", async () => {
    const server: BasaltServerConfig = { name: "local", baseUrl: "http://localhost" };
    const customDir = join(tempHome, "custom-agent");
    const env = { PI_CODING_AGENT_DIR: customDir };

    assert.equal(await writeModelCache(server, snapshot(), [], env), true);
    assert.equal(readdirSync(cacheDir(customDir)).length, 1);
    assert.equal((await readModelCache(server, env))?.models[0]?.id, "m1");
    assert.equal(await readModelCache(server, {}), undefined);

    assert.equal(await removeModelCache(server.name, env), true);
    assert.equal(await readModelCache(server, env), undefined);

    const prev = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = customDir;
    try {
      assert.equal(await writeModelCache(server, snapshot([model("m2")]), []), true);
      assert.equal((await readModelCache(server))?.models[0]?.id, "m2");
      assert.equal(await removeModelCache(server.name), true);
      assert.equal(await readModelCache(server), undefined);
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
    }
  });
});
