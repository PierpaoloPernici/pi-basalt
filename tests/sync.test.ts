import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  createRuntimeState,
  forgetServerState,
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

function healthResponse(): Response {
  return jsonResponse({ service: "basalt", status: "ok" });
}

function discoveryResponse(input: RequestInfo | URL, body: unknown, status = 200): Response {
  if (String(input).endsWith("/health")) {
    return healthResponse();
  }
  return jsonResponse(body, status);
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
  it("forgetServerState can preserve a pending sync token while cleaning the rest", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const server: BasaltServerConfig = { name: "gpu", baseUrl: "http://gpu:8080" };
    const result = await syncServer(mock.pi, server, state, {
      fetchImpl: async (input) =>
        discoveryResponse(input, { data: [{ id: "m", status: { value: "loaded" } }] }),
    });
    assert.ok(result.ok);
    const token = state.syncTokens?.get("gpu");
    assert.ok(token);
    assert.equal(state.syncTokenBaseUrls?.get("gpu"), "http://gpu:8080");

    // Preserve mode keeps the token and its ownership record but still
    // cleans provider, signature and result.
    const cleanedPreserve = forgetServerState(mock.pi, state, "gpu", {
      preserveSyncToken: true,
    });
    assert.equal(cleanedPreserve, true);
    assert.equal(state.syncTokens?.get("gpu"), token, "token preserved");
    assert.equal(state.syncTokenBaseUrls?.get("gpu"), "http://gpu:8080",
      "token ownership preserved");
    assert.equal(mock.registered.has("gpu"), false, "provider unregistered");
    assert.equal(state.registeredProviders.has("gpu"), false);
    assert.equal(state.providerSignatures?.has("gpu"), false);
    assert.equal(state.results.has("gpu"), false);

    // Default mode deletes the token and its ownership record.
    const cleanedDefault = forgetServerState(mock.pi, state, "gpu");
    assert.equal(cleanedDefault, true, "token deletion alone counts as cleaned");
    assert.equal(state.syncTokens?.has("gpu"), false);
    assert.equal(state.syncTokenBaseUrls?.has("gpu"), false);

    // A preserve call with nothing left to clean reports no cleanup.
    assert.equal(
      forgetServerState(mock.pi, state, "gpu", { preserveSyncToken: true }),
      false,
    );
  });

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
        return discoveryResponse(input, {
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

  it("redacts server secrets echoed in failed-row status errors", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const server: BasaltServerConfig = {
      name: "gpu",
      baseUrl: "http://gpu:8080",
      // apiKey resolves via env; the header value is a literal.
      apiKey: "$GPU_KEY",
      headers: { "X-Token": "hdr-secret-value" },
    };

    const result = await syncServer(mock.pi, server, state, {
      env: { GPU_KEY: "resolved-api-key" },
      fetchImpl: async (input) =>
        discoveryResponse(input, {
          data: [
            { id: "ready", status: { value: "loaded" } },
            {
              id: "dead",
              status: {
                value: "failed",
                error: "auth failed: resolved-api-key and hdr-secret-value",
              },
            },
          ],
        }),
    });

    assert.equal(result.ok, true);
    assert.equal(result.skippedFailed.length, 1);
    assert.equal(
      result.skippedFailed[0]?.stateError,
      "auth failed: [REDACTED] and [REDACTED]",
    );
    // Neither the resolved apiKey nor the literal header value survives in
    // any mapped or failed row.
    const rowsText = JSON.stringify({
      models: result.models,
      skippedFailed: result.skippedFailed,
    });
    assert.equal(rowsText.includes("resolved-api-key"), false);
    assert.equal(rowsText.includes("hdr-secret-value"), false);
    // The rendered list stays secret-free as well (the server config itself
    // keeps its configured values by design; only rows are redacted).
    const { formatServerList } = await import("../src/ui.ts");
    const rendered = formatServerList(state);
    assert.equal(rendered.includes("resolved-api-key"), false);
    assert.equal(rendered.includes("hdr-secret-value"), false);
    assert.match(rendered, /\[REDACTED\]/);
  });

  it("redacts a literal apiKey echoed in failed rows and tolerates unresolved references", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const server: BasaltServerConfig = {
      name: "gpu",
      baseUrl: "http://gpu:8080",
      // A literal key is redacted at any length (even two characters); an
      // env reference whose variable is missing resolves to nothing and
      // never blocks the sync.
      apiKey: "xy",
      headers: { "X-Ref": "$MISSING_VAR" },
    };

    const result = await syncServer(mock.pi, server, state, {
      env: {},
      fetchImpl: async (input) =>
        discoveryResponse(input, {
          data: [
            {
              id: "dead",
              status: { value: "failed", error: "token xy expired" },
            },
          ],
        }),
    });

    assert.equal(result.ok, true);
    assert.equal(result.skippedFailed[0]?.stateError, "token [REDACTED] expired");
  });

  it("redacts the credential sent with the request even if env changes mid-flight", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const env: NodeJS.ProcessEnv = { GPU_KEY: "sent-api-key" };
    const server: BasaltServerConfig = {
      name: "gpu",
      baseUrl: "http://gpu:8080",
      apiKey: "$GPU_KEY",
    };

    const result = await syncServer(mock.pi, server, state, {
      env,
      fetchImpl: async (input) => {
        if (String(input).endsWith("/health")) {
          return healthResponse();
        }
        // The credential rotates while the request is in flight: redaction
        // must keep using the value that was actually resolved and sent,
        // never the newer env value.
        env.GPU_KEY = "rotated-api-key";
        return jsonResponse({
          data: [
            {
              id: "dead",
              status: {
                value: "failed",
                error: "auth failed: sent-api-key",
              },
            },
          ],
        });
      },
    });

    assert.equal(result.ok, true);
    assert.equal(
      result.skippedFailed[0]?.stateError,
      "auth failed: [REDACTED]",
    );
    const rowsText = JSON.stringify({
      models: result.models,
      skippedFailed: result.skippedFailed,
    });
    // The sent secret is redacted and the later rotation never leaks.
    assert.equal(rowsText.includes("sent-api-key"), false);
    assert.equal(rowsText.includes("rotated-api-key"), false);
    // The rendered /basalt status-style list stays secret-free too.
    const { formatServerList } = await import("../src/ui.ts");
    const rendered = formatServerList(state);
    assert.equal(rendered.includes("sent-api-key"), false);
    assert.equal(rendered.includes("rotated-api-key"), false);
    assert.match(rendered, /\[REDACTED\]/);
  });

  it("redacts a short header value echoed in a failed row", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const server: BasaltServerConfig = {
      name: "gpu",
      baseUrl: "http://gpu:8080",
      // A header value below the old 4-character guard is redacted too.
      headers: { "X-Short": "ab" },
    };

    const result = await syncServer(mock.pi, server, state, {
      fetchImpl: async (input) =>
        discoveryResponse(input, {
          data: [
            {
              id: "dead",
              status: { value: "failed", error: "token ab expired" },
            },
          ],
        }),
    });

    assert.equal(result.ok, true);
    assert.equal(
      result.skippedFailed[0]?.stateError,
      "token [REDACTED] expired",
    );
    // The rendered /basalt status-style list contains no secret.
    const { formatServerList } = await import("../src/ui.ts");
    const rendered = formatServerList(state);
    assert.equal(rendered.includes("token ab expired"), false);
    assert.match(rendered, /\[REDACTED\]/);
  });

  it("refreshes models on subsequent sync and removes stale models until recovery", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const server: BasaltServerConfig = { name: "gpu", baseUrl: "http://gpu:8080" };

    const first = await syncServer(mock.pi, server, state, {
      fetchImpl: async (input) => discoveryResponse(input, { data: [{ id: "m1" }] }),
    });
    assert.equal(first.ok, true);
    assert.deepEqual(
      mock.registered.get("gpu")?.models?.map((m) => m.id),
      ["m1"],
    );

    const second = await syncServer(mock.pi, server, state, {
      fetchImpl: async (input) => discoveryResponse(input, { data: [{ id: "m1" }, { id: "m2" }] }),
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
    // SDK sanitizes network error messages without echoing raw exception text.
    assert.match(third.error ?? "", /Network error reaching Basalt server/);
    assert.equal(state.results.get("gpu"), third);
    assert.deepEqual(mock.unregisterCalls, ["gpu"]);
    assert.equal(state.registeredProviders.has("gpu"), false);
    assert.equal(mock.registered.has("gpu"), false);

    const recovered = await syncServer(mock.pi, server, state, {
      fetchImpl: async (input) => discoveryResponse(input, { data: [{ id: "m3" }] }),
    });
    assert.equal(recovered.ok, true);
    assert.equal(state.registeredProviders.has("gpu"), true);
    assert.deepEqual(mock.registered.get("gpu")?.models?.map((m) => m.id), ["m3"]);
  });

  it("preserves the active provider until a failed edit is saved", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const current = await syncServer(mock.pi, { name: "gpu", baseUrl: "http://gpu" }, state, {
      fetchImpl: async (input) => discoveryResponse(input, { data: [{ id: "m1" }] }),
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
    const fetchImpl: typeof fetch = async (input) =>
      discoveryResponse(input, { data: [{ id: "m" }] });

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
      fetchImpl: async (input) => discoveryResponse(input, { data: [{ id: "m1" }] }),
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
      fetchImpl: (input) =>
        String(input).endsWith("/health")
          ? Promise.resolve(healthResponse())
          : new Promise<Response>((resolve) => { finish = resolve; }),
    });
    const latest = await syncServer(pi, server, state, {
      fetchImpl: async (input) => discoveryResponse(input, { data: [{ id: "new" }] }),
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
      fetchImpl: (input) =>
        String(input).endsWith("/health")
          ? Promise.resolve(healthResponse())
          : new Promise<Response>((_resolve, reject) => { fail = reject; }),
    });
    const latest = await syncServer(pi, server, state, {
      fetchImpl: async (input) => discoveryResponse(input, { data: [{ id: "new" }] }),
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
      fetchImpl: (input) =>
        String(input).endsWith("/health")
          ? Promise.resolve(healthResponse())
          : new Promise<Response>((resolve) => { finish = resolve; }),
    });
    const latest = await syncServer(pi, server, state, {
      fetchImpl: async (input) => discoveryResponse(input, { data: [{ id: "new" }] }),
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
        fetchImpl: async (input) => discoveryResponse(input, { data: [{ id: "old" }] }),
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

describe("abort-aware sync", () => {
  it("marks a pre-aborted sync as aborted without fetching or recording failures", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const controller = new AbortController();
    controller.abort();
    let fetchCalls = 0;

    const result = await syncServer(mock.pi, { name: "gpu", baseUrl: "http://gpu:8080" }, state, {
      signal: controller.signal,
      fetchImpl: async () => {
        fetchCalls++;
        return jsonResponse({ data: [{ id: "m" }] });
      },
    });

    assert.equal(fetchCalls, 0);
    assert.equal(result.ok, false);
    assert.equal(result.aborted, true);
    assert.equal(result.superseded, undefined);
    assert.equal(result.error, "Sync aborted");
    assert.equal(result.errorCode, undefined);
    assert.equal(state.results.has("gpu"), false);
    assert.equal(mock.registerCalls.length, 0);
    // Aborted results must never be recorded as failures.
    recordSyncFailure(mock.pi, state, result);
    assert.equal(state.results.has("gpu"), false);
  });

  it("marks an in-flight sync aborted when its signal fires mid-request", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const controller = new AbortController();
    let modelsBegun!: () => void;
    const modelsStarted = new Promise<void>((resolve) => { modelsBegun = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const pending = syncServer(mock.pi, { name: "gpu", baseUrl: "http://gpu:8080" }, state, {
      signal: controller.signal,
      fetchImpl: async () => {
        modelsBegun();
        await gate;
        return jsonResponse({ data: [{ id: "m" }] });
      },
    });
    await modelsStarted;
    controller.abort();
    release();
    const result = await pending;

    assert.equal(result.ok, false);
    assert.equal(result.aborted, true);
    assert.equal(result.error, "Sync aborted");
    assert.equal(result.errorCode, undefined);
    assert.equal(state.results.has("gpu"), false);
    assert.equal(mock.registerCalls.length, 0);
  });

  it("keeps superseded taking precedence over aborted", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const controller = new AbortController();
    let modelsBegun!: () => void;
    const modelsStarted = new Promise<void>((resolve) => { modelsBegun = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const pending = syncServer(mock.pi, { name: "gpu", baseUrl: "http://gpu:8080" }, state, {
      signal: controller.signal,
      fetchImpl: async () => {
        modelsBegun();
        await gate;
        return jsonResponse({ data: [{ id: "stale" }] });
      },
    });
    await modelsStarted;
    // A newer sync takes over, then the signal aborts: superseded wins.
    await syncServer(mock.pi, { name: "gpu", baseUrl: "http://gpu:8080" }, state, {
      fetchImpl: async () => jsonResponse({ data: [{ id: "fresh" }] }),
    });
    controller.abort();
    release();
    const stale = await pending;

    assert.equal(stale.ok, false);
    assert.equal(stale.superseded, true);
    assert.equal(stale.aborted, undefined);
    assert.equal(stale.error, "Sync superseded");
  });

  it("aborts every server sync when the syncAllServers signal is already aborted", async () => {
    const tmp = makeTempConfigPath();
    tempDirs.push(tmp.dir);
    writeConfig(tmp.globalPath, {
      servers: [
        { name: "a", baseUrl: "http://a:8080" },
        { name: "b", baseUrl: "http://b:8080" },
      ],
    });
    const mock = createMockPi();
    const state = createRuntimeState();
    const controller = new AbortController();
    controller.abort();

    const results = await syncAllServers(mock.pi, state, {
      globalPath: tmp.globalPath,
      projectPath: tmp.projectPath,
      signal: controller.signal,
      fetchImpl: async () => jsonResponse({ data: [] }),
    });

    assert.equal(results.length, 2);
    assert.ok(results.every((r) => r.aborted === true && r.ok === false));
    assert.equal(state.results.size, 0);
  });

  it("caps discovery concurrency at 4 workers and keeps the enabled server order", async () => {
    const tmp = makeTempConfigPath();
    tempDirs.push(tmp.dir);
    const names = ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"];
    writeConfig(tmp.globalPath, {
      servers: names.map((name, i) => ({
        name,
        baseUrl: `http://${name}:8080`,
        ...(i === 3 ? { enabled: false } : {}),
      })),
    });

    const mock = createMockPi();
    const state = createRuntimeState();
    let active = 0;
    let peak = 0;
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input).endsWith("/health")) {
        return healthResponse();
      }
      active++;
      peak = Math.max(peak, active);
      // Yield so overlapping requests can accumulate and expose the real peak.
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      const name = String(input).match(/http:\/\/([a-z0-9]+):8080/)?.[1] ?? "?";
      return jsonResponse({ data: [{ id: `${name}-model` }] });
    };

    const results = await syncAllServers(mock.pi, state, {
      globalPath: tmp.globalPath,
      projectPath: tmp.projectPath,
      fetchImpl,
    });

    // Disabled server skipped; order matches the enabled server order.
    assert.deepEqual(results.map((r) => r.server.name), names.filter((n) => n !== "s3"));
    assert.ok(results.every((r) => r.ok));
    assert.ok(peak <= 4, `peak concurrency ${peak} exceeds the cap of 4`);
    assert.ok(peak >= 2, "discovery should actually run in parallel");
  });

  it("does not block other servers while resolving a slow command apiKey", async () => {
    const tmp = makeTempConfigPath();
    tempDirs.push(tmp.dir);
    writeConfig(tmp.globalPath, {
      servers: [
        { name: "slow-key", baseUrl: "http://slow-key:8080", apiKey: "!sleep 0.25 && printf key1" },
        { name: "fast", baseUrl: "http://fast:8080" },
      ],
    });

    const mock = createMockPi();
    const state = createRuntimeState();
    const events: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      const serverName = url.includes("slow-key") ? "slow-key" : "fast";
      const kind = url.endsWith("/health") ? "health" : "models";
      events.push(`start:${serverName}:${kind}`);
      const response = discoveryResponse(input, { data: [{ id: `${serverName}-model` }] });
      events.push(`done:${serverName}:${kind}`);
      return response;
    };

    const results = await syncAllServers(mock.pi, state, {
      globalPath: tmp.globalPath,
      projectPath: tmp.projectPath,
      fetchImpl,
    });

    assert.deepEqual(results.map((r) => r.server.name), ["slow-key", "fast"]);
    assert.ok(results.every((r) => r.ok));
    const fastDoneIndex = events.indexOf("done:fast:models");
    const slowStartIndex = events.findIndex((event) => event.startsWith("start:slow-key:"));
    assert.ok(fastDoneIndex >= 0, `expected fast models discovery to finish, got: ${events.join(", ")}`);
    assert.ok(slowStartIndex >= 0, `expected slow-key discovery to start, got: ${events.join(", ")}`);
    assert.ok(
      fastDoneIndex < slowStartIndex,
      `expected fast discovery to finish before slow-key started, got: ${events.join(", ")}`,
    );
  });

  it("does not register servers from an outdated snapshot after a newer refresh removes them", async () => {
    const tmp = makeTempConfigPath();
    tempDirs.push(tmp.dir);
    const names = ["s0", "s1", "s2", "s3", "s4"];
    writeConfig(tmp.globalPath, {
      servers: names.map((name) => ({ name, baseUrl: `http://${name}:8080` })),
    });

    const mock = createMockPi();
    const state = createRuntimeState();
    const fetched: string[] = [];
    let releaseFirstFour!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirstFour = resolve;
    });
    let firstFourStarted!: () => void;
    const allInFlight = new Promise<void>((resolve) => {
      firstFourStarted = resolve;
    });
    let started = 0;

    const fetchImpl: typeof fetch = async (input) => {
      if (String(input).endsWith("/health")) {
        return healthResponse();
      }
      const name = String(input).match(/http:\/\/([a-z0-9]+):8080/)?.[1] ?? "?";
      fetched.push(name);
      started += 1;
      if (started === 4) firstFourStarted();
      await gate;
      return jsonResponse({ data: [{ id: `${name}-model` }] });
    };

    const firstRefresh = syncAllServers(mock.pi, state, {
      globalPath: tmp.globalPath,
      projectPath: tmp.projectPath,
      fetchImpl,
    });

    await allInFlight;
    // A newer refresh sees an empty configuration and removes every server
    // while the first refresh still has its fifth server queued.
    writeConfig(tmp.globalPath, { servers: [] });
    await syncAllServers(mock.pi, state, {
      globalPath: tmp.globalPath,
      projectPath: tmp.projectPath,
      fetchImpl,
    });
    releaseFirstFour();
    const results = await firstRefresh;

    // createDiscoveryCoordinator does not observe external syncTokens, so the
    // queued fifth server may still be fetched once the first four release,
    // but none of the stale results may register or mutate runtime state.
    assert.deepEqual(fetched.slice(0, 4), names.slice(0, 4));
    assert.equal(results.length, names.length);
    assert.ok(results.every((r) => r.ok === false && r.superseded === true));
    assert.equal(mock.registered.size, 0);
    assert.equal(mock.registerCalls.length, 0);
    assert.equal(state.results.size, 0);
    assert.equal(state.syncTokens?.size, 0);
  });
});

describe("provider registration signatures", () => {
  it("skips registerProvider when the server config and models are unchanged", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const gpu: BasaltServerConfig = { name: "gpu", baseUrl: "http://gpu:8080" };
    const sameModels: typeof fetch = async (input) =>
      discoveryResponse(input, { data: [{ id: "m1" }] });

    const first = await syncServer(mock.pi, gpu, state, { fetchImpl: sameModels });
    assert.equal(first.ok, true);
    assert.equal(mock.registerCalls.length, 1);

    // Identical config and models: registration is skipped.
    const second = await syncServer(mock.pi, gpu, state, { fetchImpl: sameModels });
    assert.equal(second.ok, true);
    assert.equal(mock.registerCalls.length, 1);

    // Changed models: the provider is registered again.
    await syncServer(mock.pi, gpu, state, {
      fetchImpl: async (input) => discoveryResponse(input, { data: [{ id: "m1" }, { id: "m2" }] }),
    });
    assert.equal(mock.registerCalls.length, 2);

    // Changed server fields with identical models: registered again.
    await syncServer(mock.pi, { ...gpu, baseUrl: "http://gpu2:8080" }, state, {
      fetchImpl: sameModels,
    });
    assert.equal(mock.registerCalls.length, 3);
  });

  it("updates thinking levels when only the advertised efforts change", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const gpu: BasaltServerConfig = { name: "gpu", baseUrl: "http://gpu:8080" };
    let efforts = ["max", "high", "low"];
    const fetchImpl: typeof fetch = async (input) => discoveryResponse(input, {
      data: [{ id: "m1", reasoning: { supported_efforts: efforts } }],
    });
    const getThinkingLevels = () => mock.registered.get("gpu")?.models?.[0]?.thinkingLevelMap;

    assert.equal((await syncServer(mock.pi, gpu, state, { fetchImpl })).ok, true);
    assert.deepEqual(getThinkingLevels(), {
      off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max",
    });

    efforts = ["xhigh", "medium", "low", "none"];
    assert.equal((await syncServer(mock.pi, gpu, state, { fetchImpl })).ok, true);
    assert.equal(mock.registerCalls.length, 2);
    assert.deepEqual(getThinkingLevels(), {
      off: "none", minimal: null, low: "low", medium: "medium", high: null, xhigh: "xhigh", max: null,
    });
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
      fetchImpl: async (input) => discoveryResponse(input, { data: [{ id: "m1" }] }),
    });
    const signature = state.providerSignatures?.get("gpu") ?? "";
    assert.match(signature, /^[0-9a-f]{64}$/);
    assert.equal(signature.includes("super-secret"), false);
  });

  it("re-registers after a failure even when the discovered models are unchanged", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const gpu: BasaltServerConfig = { name: "gpu", baseUrl: "http://gpu:8080" };
    const models: typeof fetch = async (input) =>
      discoveryResponse(input, { data: [{ id: "m1" }] });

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
    const fetchImpl: typeof fetch = async (input) =>
      discoveryResponse(input, { data: [{ id: "m" }] });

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

describe("discovery snapshot reconciliation and error isolation", () => {
  it("removes previous models and updates provider on complete empty list", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const gpu: BasaltServerConfig = { name: "gpu", baseUrl: "http://gpu:8080" };

    const first = await syncServer(mock.pi, gpu, state, {
      fetchImpl: async (input) =>
        discoveryResponse(input, {
          data: [{ id: "m1", status: { value: "loaded" }, meta: { n_ctx: 32768 } }],
        }),
    });
    assert.equal(first.ok, true);
    assert.equal(first.complete, true);
    assert.deepEqual(
      mock.registered.get("gpu")?.models?.map((m) => m.id),
      ["m1"],
    );

    const second = await syncServer(mock.pi, gpu, state, {
      fetchImpl: async (input) => discoveryResponse(input, { data: [] }),
    });
    assert.equal(second.ok, true);
    assert.equal(second.complete, true);
    assert.equal(second.registeredCount, 0);
    assert.deepEqual(mock.registered.get("gpu")?.models, []);
    assert.equal(state.registeredProviders.has("gpu"), true);
  });

  it("preserves unconfirmed previously known models on incomplete list for same baseUrl", async () => {
    const mock = createMockPi();
    const state = createRuntimeState();
    const gpu: BasaltServerConfig = { name: "gpu", baseUrl: "http://gpu:8080" };

    const first = await syncServer(mock.pi, gpu, state, {
      fetchImpl: async (input) =>
        discoveryResponse(input, {
          data: [
            { id: "m1", status: { value: "loaded" }, meta: { n_ctx: 32768 } },
            { id: "m2", status: { value: "loaded" }, meta: { n_ctx: 65536 } },
          ],
        }),
    });
    assert.equal(first.ok, true);
    assert.equal(first.complete, true);
    assert.deepEqual(
      mock.registered.get("gpu")?.models?.map((m) => m.id),
      ["m1", "m2"],
    );

    // m1 is updated to a new context length; m2 is absent; an invalid row marks
    // the snapshot incomplete, so m2 must be preserved.
    const second = await syncServer(mock.pi, gpu, state, {
      fetchImpl: async (input) =>
        discoveryResponse(input, {
          data: [
            { id: "m1", status: { value: "loaded" }, meta: { n_ctx: 16384 } },
            { id: "" },
          ],
        }),
    });
    assert.equal(second.ok, true);
    assert.equal(second.complete, false);
    assert.ok((second.issues?.length ?? 0) > 0);
    const models = mock.registered.get("gpu")?.models ?? [];
    assert.deepEqual(models.map((m) => m.id), ["m1", "m2"]);
    assert.equal(models.find((m) => m.id === "m1")?.contextWindow, 16384);
    assert.equal(models.find((m) => m.id === "m2")?.contextWindow, 65536);
  });

  it("suspends publication on HTTP 401 and 403", async () => {
    for (const status of [401, 403]) {
      const mock = createMockPi();
      const state = createRuntimeState();
      const gpu: BasaltServerConfig = {
        name: "gpu",
        baseUrl: "http://gpu:8080",
        apiKey: "tok-1",
      };

      const initial = await syncServer(mock.pi, gpu, state, {
        fetchImpl: async (input) =>
          discoveryResponse(input, {
            data: [{ id: "m1", status: { value: "loaded" }, meta: { n_ctx: 32768 } }],
          }),
      });
      assert.equal(initial.ok, true);
      assert.equal(state.registeredProviders.has("gpu"), true);
      assert.equal(state.providerSignatures?.has("gpu"), true);

      const failed = await syncServer(mock.pi, gpu, state, {
        fetchImpl: async (input) =>
          discoveryResponse(input, { error: "unauthorized" }, status),
      });
      assert.equal(failed.ok, false);
      assert.equal(failed.errorCode, "auth");
      assert.equal(state.registeredProviders.has("gpu"), false);
      assert.equal(state.providerSignatures?.has("gpu"), false);
      assert.equal(mock.registered.has("gpu"), false);
      assert.deepEqual(mock.unregisterCalls, ["gpu"]);
    }
  });

  it("isolates invalid SDK input on one server without blocking other servers", async () => {
    const tmp = makeTempConfigPath();
    tempDirs.push(tmp.dir);
    writeConfig(tmp.globalPath, {
      servers: [
        { name: "bad-header", baseUrl: "http://bad:8080", headers: { host: "evil.example.com" } },
        { name: "good", baseUrl: "http://good:8080" },
        { name: "bad-token", baseUrl: "http://bad2:8080", apiKey: "token with spaces" },
      ],
    });

    const mock = createMockPi();
    const state = createRuntimeState();
    const results = await syncAllServers(mock.pi, state, {
      globalPath: tmp.globalPath,
      projectPath: tmp.projectPath,
      fetchImpl: async (input) =>
        discoveryResponse(input, {
          data: [{ id: "good-model", status: { value: "loaded" }, meta: { n_ctx: 32768 } }],
        }),
    });

    assert.equal(results.length, 3);
    assert.deepEqual(results.map((r) => r.server.name), ["bad-header", "good", "bad-token"]);
    assert.equal(results[0]?.ok, false);
    assert.equal(results[0]?.errorCode, "invalid_response");
    assert.equal(results[1]?.ok, true);
    assert.equal(results[1]?.registeredCount, 1);
    assert.equal(results[2]?.ok, false);
    assert.equal(results[2]?.errorCode, "invalid_response");
    assert.equal(state.registeredProviders.has("good"), true);
    assert.equal(state.registeredProviders.has("bad-header"), false);
    assert.equal(state.registeredProviders.has("bad-token"), false);
  });
});
