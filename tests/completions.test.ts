import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  BASALT_SUBCOMMANDS,
  getBasaltArgumentCompletions,
} from "../src/completions.ts";
import type {
  BasaltRuntimeState,
  BasaltServerConfig,
  MappedBasaltModel,
  ServerSyncResult,
} from "../src/types.ts";

function makeServer(name: string, baseUrl: string): BasaltServerConfig {
  return { name, baseUrl };
}

function makeModel(
  id: string,
  status: string,
  asleep = false,
): MappedBasaltModel {
  return {
    raw: { id },
    config: {
      id,
      name: `Basalt · 32K`,
      type: "chat",
      api: "openai-completions",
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
    status,
    asleep,
  };
}

function makeState(results: ServerSyncResult[]): BasaltRuntimeState {
  const map = new Map<string, ServerSyncResult>();
  for (const r of results) {
    map.set(r.server.name, r);
  }
  return {
    results: map,
    registeredProviders: new Set(),
  };
}

function makeResult(
  server: BasaltServerConfig,
  models: MappedBasaltModel[],
): ServerSyncResult {
  return {
    server,
    ok: true,
    latencyMs: 5,
    models,
    skippedFailed: [],
    hasStarting: models.some((m) => m.status === "starting"),
    registeredCount: models.length,
    syncedAt: 0,
  };
}

describe("BASALT_SUBCOMMANDS", () => {
  it("contains all expected subcommands", () => {
    assert.deepEqual(
      BASALT_SUBCOMMANDS.map((c) => c.value),
      ["list", "status", "ping", "doctor", "use", "refresh", "add", "edit", "remove", "load", "unload"],
    );
  });
});

describe("getBasaltArgumentCompletions", () => {
  it("filters subcommands by prefix (case-insensitive, leading whitespace ignored)", () => {
    const emptyState = makeState([]);
    assert.equal(getBasaltArgumentCompletions("", emptyState).length, BASALT_SUBCOMMANDS.length);
    assert.deepEqual(
      getBasaltArgumentCompletions("  RE", emptyState).map((c) => c.value),
      ["refresh", "remove"],
    );
    assert.deepEqual(
      getBasaltArgumentCompletions("un", emptyState).map((c) => c.value),
      ["unload"],
    );
    assert.deepEqual(
      getBasaltArgumentCompletions("doc", emptyState).map((c) => c.value),
      ["doctor"],
    );
    assert.deepEqual(
      getBasaltArgumentCompletions("PI", emptyState).map((c) => c.value),
      ["ping"],
    );
    assert.deepEqual(getBasaltArgumentCompletions("zzz", emptyState), []);
  });

  it("completes server names for remove and edit from config and runtime state", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-basalt-comp-"));
    try {
      const globalPath = path.join(tmpDir, "global.json");
      const projectPath = path.join(tmpDir, "project.json");
      writeFileSync(
        globalPath,
        JSON.stringify({
          servers: [
            { name: "alpha", baseUrl: "http://alpha:8080" },
            { name: "beta", baseUrl: "http://beta:8080" },
          ],
        }),
      );

      const state = makeState([
        makeResult(makeServer("beta", "http://beta-live:8080"), []),
        makeResult(makeServer("gamma", "http://gamma:8080"), []),
      ]);

      const removeAll = getBasaltArgumentCompletions("remove ", state, {
        globalPath,
        projectPath,
        env: {},
      });
      assert.deepEqual(removeAll, [
        { value: "remove alpha", label: "alpha (http://alpha:8080)" },
        { value: "remove beta", label: "beta (http://beta-live:8080)" },
        { value: "remove gamma", label: "gamma (http://gamma:8080)" },
      ]);

      const editFiltered = getBasaltArgumentCompletions("EDIT g", state, {
        globalPath,
        projectPath,
        env: {},
      });
      assert.deepEqual(editFiltered, [
        { value: "edit gamma", label: "gamma (http://gamma:8080)" },
      ]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles invalid config files gracefully for remove/edit by falling back to runtime state", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-basalt-comp-err-"));
    try {
      const badGlobal = path.join(tmpDir, "bad.json");
      const projectPath = path.join(tmpDir, "project.json");
      writeFileSync(badGlobal, "{not valid json");

      const state = makeState([
        makeResult(makeServer("live", "http://live:8080"), []),
      ]);

      const completions = getBasaltArgumentCompletions("remove ", state, {
        globalPath: badGlobal,
        projectPath,
        env: {},
      });
      assert.deepEqual(completions, [
        { value: "remove live", label: "live (http://live:8080)" },
      ]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("completes sorted models for load, unload, and use with substring filtering", () => {
    const state = makeState([
      makeResult(makeServer("gpu", "http://gpu:8080"), [
        makeModel("loaded-m", "loaded"),
        makeModel("unloaded-m", "unloaded"),
        makeModel("asleep-m", "loaded", true),
        makeModel("starting-m", "starting"),
      ]),
    ]);

    const loadAll = getBasaltArgumentCompletions("load ", state);
    assert.deepEqual(
      loadAll.map((c) => c.value),
      [
        "load gpu/asleep-m",
        "load gpu/unloaded-m",
        "load gpu/starting-m",
        "load gpu/loaded-m",
      ],
    );
    assert.equal(loadAll[0].label, "☾ asleep-m  [gpu · 32K · asleep]");

    const unloadAll = getBasaltArgumentCompletions("unload ", state);
    assert.deepEqual(
      unloadAll.map((c) => c.value),
      [
        "unload gpu/loaded-m",
        "unload gpu/asleep-m",
        "unload gpu/starting-m",
        "unload gpu/unloaded-m",
      ],
    );

    const useFiltered = getBasaltArgumentCompletions("use sleep", state);
    assert.deepEqual(
      useFiltered.map((c) => c.value),
      ["use gpu/asleep-m"],
    );
  });

  it("returns empty array for unknown subcommands", () => {
    const state = makeState([
      makeResult(makeServer("gpu", "http://gpu:8080"), [
        makeModel("qwen", "loaded"),
      ]),
    ]);
    assert.deepEqual(getBasaltArgumentCompletions("unknown foo", state), []);
    assert.deepEqual(getBasaltArgumentCompletions("list ", state), []);
    assert.deepEqual(getBasaltArgumentCompletions("add server", state), []);
    assert.deepEqual(getBasaltArgumentCompletions("ping ", state), []);
    assert.deepEqual(getBasaltArgumentCompletions("doctor ", state), []);
  });
});
