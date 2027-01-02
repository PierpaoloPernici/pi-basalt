import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { createRuntimeState, removeAndUnregisterServer } from "../src/sync.ts";
import { readModelCache, removeModelCache, writeModelCache } from "../src/cache.ts";
import type { BasaltServerConfig, MappedBasaltModel } from "../src/types.ts";
import { makeBasaltModel } from "./helpers/basalt-model.ts";

let tempHome: string;
beforeEach((t) => {
  if (!("mock" in t)) throw new Error("Expected test context");
  tempHome = mkdtempSync(join(tmpdir(), "pi-basalt-cache-"));
  t.mock.method(os, "homedir", () => tempHome);
  t.after(() => rmSync(tempHome, { recursive: true, force: true }));
});

function cachePath(): string {
  const dir = join(tempHome, ".pi", "agent", "basalt-cache");
  return join(dir, readdirSync(dir)[0]!);
}

function model(id = "m1"): MappedBasaltModel {
  return {
    raw: makeBasaltModel({
      id,
      state: "loaded",
      stateRaw: "loaded",
      running: 9,
      queued: 2,
      card: { gpus: null, gpuIds: null, kv: "extra", slots: null, video: null },
      contextLength: 8192,
      inputModalities: ["text", "image"],
      reasoning: { supportedEfforts: ["high"], defaultEffort: "high" },
      parent: "base-m",
    }),
    config: { id, name: "label", reasoning: true, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 4096 },
    hasVideo: false, hasImage: true, supportedEfforts: ["high"], defaultEffort: "high", status: "loaded", asleep: false, parent: "base-m",
  };
}

describe("model cache", () => {
  it("round trips only stable whitelisted model fields with private permissions", () => {
    const server: BasaltServerConfig = { name: "local", baseUrl: "http://localhost", apiKey: "secret" };
    writeModelCache(server, [model()], ["secret"]);
    const rows = readModelCache(server);
    assert.ok(rows);
    assert.equal(rows.length, 1);
    const cached = rows[0]!;
    assert.equal(cached.id, "m1");
    assert.equal(cached.state, "unknown");
    assert.equal(cached.stateRaw, "cached");
    assert.equal(cached.contextLength, 8192);
    assert.deepEqual(cached.inputModalities, ["text", "image"]);
    assert.deepEqual(cached.reasoning, { supportedEfforts: ["high"], defaultEffort: "high" });
    assert.equal(cached.parent, "base-m");
    assert.equal(cached.running, null);
    assert.equal(cached.queued, null);
    assert.equal(cached.card, null);
    const path = cachePath();
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const data = readFileSync(path, "utf8");
    assert.equal(data.includes("secret"), false);
    assert.equal(data.includes("extra"), false);
    assert.equal(data.includes('"running":9'), false);
  });

  it("deletes only the removed server's cache after a successful removal", () => {
    const server = { name: "local", baseUrl: "http://localhost" };
    const other = { ...server, name: "other" };
    const path = join(tempHome, "basalt.json");
    writeFileSync(path, JSON.stringify({ servers: [server] }));
    writeModelCache(server, [model()], []);
    writeModelCache(other, [model()], []);
    const state = createRuntimeState();
    state.removeModels = removeModelCache;
    const pi = { registerProvider() {}, unregisterProvider() {}, registerCommand() {}, on() {} };
    assert.equal(removeAndUnregisterServer(pi, other.name, state, path), false);
    assert.equal(removeAndUnregisterServer(pi, server.name, state, path), true);
    assert.equal(readModelCache(server), undefined);
    assert.ok(readModelCache(other));
    assert.equal(readdirSync(join(tempHome, ".pi", "agent", "basalt-cache")).length, 1);
  });

  it("ignores expired and corrupt entries", () => {
    const server = { name: "local", baseUrl: "http://localhost" };
    writeModelCache(server, [model()], []);
    const path = cachePath();
    const entry = JSON.parse(readFileSync(path, "utf8"));
    entry.savedAt -= 25 * 60 * 60 * 1000;
    writeFileSync(path, JSON.stringify(entry));
    assert.equal(readModelCache(server), undefined);
    writeFileSync(path, "{");
    assert.equal(readModelCache(server), undefined);
  });

  it("drops rows containing credentials even when JSON would escape them", () => {
    const server = { name: "local", baseUrl: "http://localhost" };
    const secret = 'test"credential';
    writeModelCache(server, [model(), model(secret)], [secret]);
    assert.deepEqual(readModelCache(server)?.map(row => row.id), ["m1"]);
    writeModelCache(server, [model(secret)], [secret]);
    assert.equal(readModelCache(server), undefined);
  });

  it("rejects changed configuration and invalidates on an empty catalog", () => {
    const server: BasaltServerConfig = { name: "local", baseUrl: "http://localhost", headers: { Authorization: "$KEY" } };
    writeModelCache(server, [model()], []);
    assert.ok(readModelCache(server));
    assert.equal(readModelCache({ ...server, baseUrl: "http://elsewhere" }), undefined);
    writeModelCache(server, [], []);
    assert.equal(readModelCache(server), undefined);
  });

  it("uses PI_CODING_AGENT_DIR when provided via env argument or process.env", () => {
    const server: BasaltServerConfig = { name: "local", baseUrl: "http://localhost" };
    const customDir = join(tempHome, "custom-agent");
    const env = { PI_CODING_AGENT_DIR: customDir };

    writeModelCache(server, [model()], [], env);
    assert.equal(readdirSync(join(customDir, "basalt-cache")).length, 1);
    assert.equal(readModelCache(server, env)?.[0]?.id, "m1");
    assert.equal(readModelCache(server, {}), undefined);

    removeModelCache(server.name, env);
    assert.equal(readModelCache(server, env), undefined);

    const prev = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = customDir;
    try {
      writeModelCache(server, [model("m2")], []);
      assert.equal(readModelCache(server)?.[0]?.id, "m2");
      removeModelCache(server.name);
      assert.equal(readModelCache(server), undefined);
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
    }
  });
});
