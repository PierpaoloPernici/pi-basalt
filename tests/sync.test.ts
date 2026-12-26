import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  createRuntimeState,
  recordSyncFailure,
  removeAndUnregisterServer,
  syncAllServers,
  syncServer,
} from "../src/sync.ts";
import type {
  BasaltConfigFile,
  BasaltServerConfig,
  PiExtensionAPI,
  PiProviderConfigInput,
} from "../src/types.ts";

function createMockPi() {
  const registered = new Map<string, PiProviderConfigInput>();
  const registerCalls: Array<{ name: string; config: PiProviderConfigInput }> = [];
  const unregisterCalls: string[] = [];

  const pi: PiExtensionAPI = {
    registerProvider(name, config) {
      registered.set(name, config);
      registerCalls.push({ name, config });
    },
    unregisterProvider(name) {
      registered.delete(name);
      unregisterCalls.push(name);
    },
    registerCommand() {},
    on() {},
  };

  return { pi, registered, registerCalls, unregisterCalls };
}

function makeTempConfigPath(): { dir: string; globalPath: string; projectPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-basalt-sync-test-"));
  return {
    dir,
    globalPath: path.join(dir, "global.json"),
    projectPath: path.join(dir, "missing-project.json"),
  };
}

function writeConfig(filePath: string, config: BasaltConfigFile): void {
  fs.writeFileSync(filePath, JSON.stringify(config, null, 2), "utf8");
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("sync", () => {
  it("syncs multiple servers when one is ok and one is offline", async () => {
    const tmp = makeTempConfigPath();
    tempDirs.push(tmp.dir);
    writeConfig(tmp.globalPath, {
      servers: [
        { name: "online", baseUrl: "http://online:8080" },
        { name: "offline", baseUrl: "http://offline:8080" },
      ],
    });

    const mock = createMockPi();
    const state = createRuntimeState();

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("http://online:8080")) {
        return jsonResponse({
          data: [
            { id: "model-a", status: { value: "loaded" } },
            { id: "model-bad", status: { value: "failed", error: "boom" } },
          ],
        });
      }
      throw new TypeError("fetch failed");
    };

    const results = await syncAllServers(mock.pi, state, {
      globalPath: tmp.globalPath,
      projectPath: tmp.projectPath,
      fetchImpl,
    });

    assert.equal(results.length, 2);
    const onlineRes = results.find((r) => r.server.name === "online");
    const offlineRes = results.find((r) => r.server.name === "offline");
    assert.ok(onlineRes?.ok);
    assert.equal(onlineRes.registeredCount, 1);
    assert.equal(onlineRes.skippedFailed.length, 1);
    assert.equal(offlineRes?.ok, false);
    assert.ok(offlineRes?.error);

    assert.equal(state.registeredProviders.has("online"), true);
    assert.equal(state.registeredProviders.has("offline"), false);
    assert.equal(mock.registered.has("online"), true);
    assert.equal(mock.registered.has("offline"), false);
    assert.deepEqual(mock.unregisterCalls, []);
  });

  it("refreshes models on subsequent sync and removes stale models until recovery", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const server: BasaltServerConfig = { name: "gpu", baseUrl: "http://gpu:8080" };

    const first = await syncServer(mock.pi, server, state, {
      fetchImpl: async () => jsonResponse({ data: [{ id: "m1" }] }),
    });
    assert.equal(first.ok, true);
    assert.deepEqual(
      mock.registered.get("gpu")?.models?.map((m) => m.id),
      ["m1"],
    );

    const second = await syncServer(mock.pi, server, state, {
      fetchImpl: async () => jsonResponse({ data: [{ id: "m1" }, { id: "m2" }] }),
    });
    assert.equal(second.ok, true);
    assert.deepEqual(
      mock.registered.get("gpu")?.models?.map((m) => m.id),
      ["m1", "m2"],
    );

    const third = await syncServer(mock.pi, server, state, {
      fetchImpl: async () => {
        throw new Error("connection reset");
      },
    });
    assert.equal(third.ok, false);
    assert.match(third.error ?? "", /connection reset/);
    assert.equal(state.results.get("gpu"), third);
    assert.deepEqual(mock.unregisterCalls, ["gpu"]);
    assert.equal(state.registeredProviders.has("gpu"), false);
    assert.equal(mock.registered.has("gpu"), false);

    const recovered = await syncServer(mock.pi, server, state, {
      fetchImpl: async () => jsonResponse({ data: [{ id: "m3" }] }),
    });
    assert.equal(recovered.ok, true);
    assert.equal(state.registeredProviders.has("gpu"), true);
    assert.deepEqual(mock.registered.get("gpu")?.models?.map((m) => m.id), ["m3"]);
  });

  it("preserves the active provider until a failed edit is saved", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const current = await syncServer(mock.pi, { name: "gpu", baseUrl: "http://gpu" }, state, {
      fetchImpl: async () => jsonResponse({ data: [{ id: "m1" }] }),
    });
    const candidate = await syncServer(mock.pi, { name: "gpu", baseUrl: "http://new" }, state, {
      fetchImpl: async () => jsonResponse({}, 503),
      deferFailure: true,
    });
    assert.equal(candidate.ok, false);
    assert.equal(state.results.get("gpu"), current);
    assert.equal(mock.registered.has("gpu"), true);

    recordSyncFailure(mock.pi, state, candidate);
    assert.equal(state.results.get("gpu"), candidate);
    assert.equal(mock.registered.has("gpu"), false);
    assert.deepEqual(mock.unregisterCalls, ["gpu"]);
  });

  it("unregisters removed and disabled servers on syncAllServers", async () => {
    const tmp = makeTempConfigPath();
    tempDirs.push(tmp.dir);
    writeConfig(tmp.globalPath, {
      servers: [
        { name: "keep", baseUrl: "http://keep:8080" },
        { name: "disable-me", baseUrl: "http://disable:8080" },
        { name: "remove-me", baseUrl: "http://remove:8080" },
      ],
    });

    const mock = createMockPi();
    const state = createRuntimeState();
    const fetchImpl: typeof fetch = async () => jsonResponse({ data: [{ id: "m" }] });

    await syncAllServers(mock.pi, state, {
      globalPath: tmp.globalPath,
      projectPath: tmp.projectPath,
      fetchImpl,
    });
    assert.equal(state.registeredProviders.size, 3);

    writeConfig(tmp.globalPath, {
      servers: [
        { name: "keep", baseUrl: "http://keep:8080" },
        { name: "disable-me", baseUrl: "http://disable:8080", enabled: false },
      ],
    });

    await syncAllServers(mock.pi, state, {
      globalPath: tmp.globalPath,
      projectPath: tmp.projectPath,
      fetchImpl,
    });

    assert.deepEqual(Array.from(state.registeredProviders), ["keep"]);
    assert.equal(state.results.has("disable-me"), false);
    assert.equal(state.results.has("remove-me"), false);
    assert.deepEqual(mock.unregisterCalls.sort(), [
      "disable-me",
      "remove-me",
    ]);
  });

  it("removeAndUnregisterServer deletes server from config and unregisters it", async () => {
    const tmp = makeTempConfigPath();
    tempDirs.push(tmp.dir);
    writeConfig(tmp.globalPath, {
      servers: [{ name: "ephemeral", baseUrl: "http://eph:8080" }],
    });

    const mock = createMockPi();
    const state = createRuntimeState();

    await syncAllServers(mock.pi, state, {
      globalPath: tmp.globalPath,
      projectPath: tmp.projectPath,
      fetchImpl: async () => jsonResponse({ data: [{ id: "m1" }] }),
    });
    assert.equal(state.registeredProviders.has("ephemeral"), true);

    const removed = removeAndUnregisterServer(mock.pi, "ephemeral", state, tmp.globalPath);
    assert.equal(removed, true);
    assert.equal(state.registeredProviders.has("ephemeral"), false);
    assert.equal(state.results.has("ephemeral"), false);
    assert.deepEqual(mock.unregisterCalls, ["ephemeral"]);

    const saved = JSON.parse(fs.readFileSync(tmp.globalPath, "utf8")) as BasaltConfigFile;
    assert.equal(saved.servers.length, 0);

    const removedAgain = removeAndUnregisterServer(
      mock.pi,
      "ephemeral",
      state,
      tmp.globalPath,
    );
    assert.equal(removedAgain, false);
  });
});

describe("overlapping syncs", () => {
  const server = { name: "gpu", baseUrl: "http://localhost" };

  it("marks a stale discovery as superseded instead of failing", async () => {
    const { pi, registered, unregisterCalls } = createMockPi();
    const state = createRuntimeState();
    let finish!: (response: Response) => void;
    const pending = syncServer(pi, server, state, {
      fetchImpl: () => new Promise<Response>((resolve) => { finish = resolve; }),
    });
    const latest = await syncServer(pi, server, state, {
      fetchImpl: async () => jsonResponse({ data: [{ id: "new" }] }),
    });
    finish(jsonResponse({ data: [{ id: "old" }] }));
    const stale = await pending;

    assert.equal(stale.ok, false);
    assert.equal(stale.superseded, true);
    assert.equal(stale.error, "Sync superseded");
    assert.equal(state.results.get(server.name), latest);

    // A superseded result must never unregister the newer provider or
    // replace its result.
    recordSyncFailure(pi, state, stale);
    assert.equal(state.results.get(server.name), latest);
    assert.deepEqual(unregisterCalls, []);
    assert.ok(registered.has(server.name));
  });

  it("marks a stale failure as superseded too", async () => {
    const { pi, registered } = createMockPi();
    const state = createRuntimeState();
    let fail!: (error: unknown) => void;
    const pending = syncServer(pi, server, state, {
      fetchImpl: () => new Promise<Response>((_resolve, reject) => { fail = reject; }),
    });
    const latest = await syncServer(pi, server, state, {
      fetchImpl: async () => jsonResponse({ data: [{ id: "new" }] }),
    });
    fail(new TypeError("fetch failed"));
    const stale = await pending;

    assert.equal(stale.ok, false);
    assert.equal(stale.superseded, true);
    assert.equal(stale.error, "Sync superseded");
    assert.equal(state.results.get(server.name), latest);
    recordSyncFailure(pi, state, stale);
    assert.equal(state.results.get(server.name), latest);
    assert.ok(registered.has(server.name));
  });

  it("ignores an older failure after a successful refresh", async () => {
    const { pi, registered } = createMockPi();
    const state = createRuntimeState();
    let finish!: (response: Response) => void;
    const pending = syncServer(pi, server, state, {
      fetchImpl: () => new Promise<Response>((resolve) => { finish = resolve; }),
    });
    const latest = await syncServer(pi, server, state, {
      fetchImpl: async () => jsonResponse({ data: [{ id: "new" }] }),
    });
    finish(new Response(null, { status: 503 }));
    await pending;
    assert.equal(state.results.get(server.name), latest);
    assert.ok(registered.has(server.name));
  });

  for (const action of ["remove", "disable"]) {
    it(`ignores pending discovery after ${action}`, async () => {
      const { pi, registerCalls } = createMockPi();
      const state = createRuntimeState();
      const paths = makeTempConfigPath();
      tempDirs.push(paths.dir);
      writeConfig(paths.globalPath, { servers: [server] });
      const pending = syncServer(pi, server, state, {
        fetchImpl: async () => jsonResponse({ data: [{ id: "old" }] }),
      });
      if (action === "remove") {
        removeAndUnregisterServer(pi, server.name, state, paths.globalPath);
      } else {
        writeConfig(paths.globalPath, { servers: [{ ...server, enabled: false }] });
        await syncAllServers(pi, state, paths);
      }
      await pending;
      assert.equal(registerCalls.length, 0);
      assert.equal(state.results.size, 0);
    });
  }
});

describe("provider registration signatures", () => {
  it("skips registerProvider when the server config and models are unchanged", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const gpu: BasaltServerConfig = { name: "gpu", baseUrl: "http://gpu:8080" };
    const sameModels = async () => jsonResponse({ data: [{ id: "m1" }] });

    const first = await syncServer(mock.pi, gpu, state, { fetchImpl: sameModels });
    assert.equal(first.ok, true);
    assert.equal(mock.registerCalls.length, 1);

    // Identical config and models: registration is skipped.
    const second = await syncServer(mock.pi, gpu, state, { fetchImpl: sameModels });
    assert.equal(second.ok, true);
    assert.equal(mock.registerCalls.length, 1);

    // Changed models: the provider is registered again.
    await syncServer(mock.pi, gpu, state, {
      fetchImpl: async () => jsonResponse({ data: [{ id: "m1" }, { id: "m2" }] }),
    });
    assert.equal(mock.registerCalls.length, 2);

    // Changed server fields with identical models: registered again.
    await syncServer(mock.pi, { ...gpu, baseUrl: "http://gpu2:8080" }, state, {
      fetchImpl: sameModels,
    });
    assert.equal(mock.registerCalls.length, 3);
  });

  it("stores only a digest of the provider config, never credentials", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const gpu: BasaltServerConfig = {
      name: "gpu",
      baseUrl: "http://gpu:8080",
      apiKey: "super-secret-api-key",
      headers: { "X-Token": "super-secret-header" },
    };
    await syncServer(mock.pi, gpu, state, {
      fetchImpl: async () => jsonResponse({ data: [{ id: "m1" }] }),
    });
    const signature = state.providerSignatures?.get("gpu") ?? "";
    assert.match(signature, /^[0-9a-f]{64}$/);
    assert.equal(signature.includes("super-secret"), false);
  });

  it("re-registers after a failure even when the discovered models are unchanged", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const gpu: BasaltServerConfig = { name: "gpu", baseUrl: "http://gpu:8080" };
    const models = async () => jsonResponse({ data: [{ id: "m1" }] });

    await syncServer(mock.pi, gpu, state, { fetchImpl: models });
    assert.equal(mock.registerCalls.length, 1);

    await syncServer(mock.pi, gpu, state, {
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    });
    assert.deepEqual(mock.unregisterCalls, ["gpu"]);
    assert.equal(state.providerSignatures?.has("gpu"), false);

    // The stored signature was dropped on failure, so recovery registers again.
    await syncServer(mock.pi, gpu, state, { fetchImpl: models });
    assert.equal(mock.registerCalls.length, 2);
    assert.ok(mock.registered.has("gpu"));
  });

  it("drops stored signatures when providers are removed or disabled", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const tmp = makeTempConfigPath();
    tempDirs.push(tmp.dir);
    writeConfig(tmp.globalPath, {
      servers: [
        { name: "keep", baseUrl: "http://keep:8080" },
        { name: "drop", baseUrl: "http://drop:8080" },
      ],
    });
    const fetchImpl: typeof fetch = async () => jsonResponse({ data: [{ id: "m" }] });

    await syncAllServers(mock.pi, state, {
      globalPath: tmp.globalPath,
      projectPath: tmp.projectPath,
      fetchImpl,
    });
    assert.equal(state.providerSignatures?.size, 2);

    // Removal drops the signature.
    removeAndUnregisterServer(mock.pi, "drop", state, tmp.globalPath);
    assert.equal(state.providerSignatures?.has("drop"), false);

    // Stale cleanup drops signatures of removed servers.
    writeConfig(tmp.globalPath, {
      servers: [{ name: "keep", baseUrl: "http://keep:8080" }],
    });
    await syncAllServers(mock.pi, state, {
      globalPath: tmp.globalPath,
      projectPath: tmp.projectPath,
      fetchImpl,
    });
    assert.deepEqual(Array.from(state.providerSignatures?.keys() ?? []), ["keep"]);
  });
});
