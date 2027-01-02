import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { makeBasaltModel } from "./helpers/basalt-model.ts";

function makeServer(name: string, baseUrl: string): BasaltServerConfig {
  return { name, baseUrl };
}

function makeModel(
  id: string,
  status: string,
  asleep = false,
): MappedBasaltModel {
  return {
    raw: makeBasaltModel({ id }),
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
      [
        "list", "status", "info", "ping", "doctor", "use", "refresh",
        "add", "edit", "remove", "load", "unload", "sleep", "wake",
        "answer-now",
      ],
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

      // Removal only touches global config entries: gamma is state-only and
      // stays out, beta keeps its live runtime URL.
      const removeAll = getBasaltArgumentCompletions("remove ", state, {
        globalPath,
        projectPath,
        env: {},
      });
      assert.deepEqual(removeAll, [
        { value: "remove alpha", label: "alpha (http://alpha:8080)" },
        { value: "remove beta", label: "beta (http://beta-live:8080)" },
      ]);

      // Editing accepts every candidate except project-only servers, so the
      // state-only gamma remains editable.
      const editAll = getBasaltArgumentCompletions("edit ", state, {
        globalPath,
        projectPath,
        env: {},
      });
      assert.deepEqual(editAll, [
        { value: "edit alpha", label: "alpha (http://alpha:8080)" },
        { value: "edit beta", label: "beta (http://beta-live:8080)" },
        { value: "edit gamma", label: "gamma (http://gamma:8080)" },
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

  it("excludes project-only servers from remove and edit suggestions", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-basalt-comp-proj-"));
    try {
      const globalPath = path.join(tmpDir, "global.json");
      const projectPath = path.join(tmpDir, "project.json");
      writeFileSync(
        globalPath,
        JSON.stringify({ servers: [{ name: "alpha", baseUrl: "http://alpha:8080" }] }),
      );
      writeFileSync(
        projectPath,
        JSON.stringify({
          servers: [
            { name: "alpha", baseUrl: "http://alpha-proj:8080" },
            { name: "proj-only", baseUrl: "http://proj:8080" },
          ],
        }),
      );

      const state = makeState([]);
      // alpha exists in both files and stays editable/removable; proj-only is
      // refused by both commands.
      assert.deepEqual(
        getBasaltArgumentCompletions("remove ", state, { globalPath, projectPath, env: {} }),
        [{ value: "remove alpha", label: "alpha (http://alpha-proj:8080)" }],
      );
      assert.deepEqual(
        getBasaltArgumentCompletions("edit ", state, { globalPath, projectPath, env: {} }),
        [{ value: "edit alpha", label: "alpha (http://alpha-proj:8080)" }],
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps env-fallback and state-only servers editable but not removable", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-basalt-comp-env-"));
    try {
      // No config files exist: only the BASALT_URL fallback applies.
      const globalPath = path.join(tmpDir, "missing-global.json");
      const projectPath = path.join(tmpDir, "missing-project.json");
      const state = makeState([
        makeResult(makeServer("state-only", "http://state:8080"), []),
      ]);
      const options = { globalPath, projectPath, env: { BASALT_URL: "http://env:8080" } };

      // Removal needs a global config entry, so nothing is removable here.
      assert.deepEqual(getBasaltArgumentCompletions("remove ", state, options), []);
      // Both the env fallback and the state-only server become global entries
      // when edited, so both stay suggested.
      assert.deepEqual(
        getBasaltArgumentCompletions("edit ", state, options),
        [
          { value: "edit basalt", label: "basalt (http://env:8080)" },
          { value: "edit state-only", label: "state-only (http://state:8080)" },
        ],
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("offers nothing for remove/edit when config files are unreadable", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-basalt-comp-err-"));
    try {
      const badGlobal = path.join(tmpDir, "bad.json");
      const projectPath = path.join(tmpDir, "project.json");
      writeFileSync(badGlobal, "{not valid json");

      const state = makeState([
        makeResult(makeServer("live", "http://live:8080"), []),
      ]);

      // The commands cannot honor runtime-state-only servers when the config
      // is unreadable, so completions stay empty instead of suggesting them.
      const removeCompletions = getBasaltArgumentCompletions("remove ", state, {
        globalPath: badGlobal,
        projectPath,
        env: {},
      });
      assert.deepEqual(removeCompletions, []);
      const editCompletions = getBasaltArgumentCompletions("edit ", state, {
        globalPath: badGlobal,
        projectPath,
        env: {},
      });
      assert.deepEqual(editCompletions, []);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("omits the URL suffix from server completion labels when the URL is empty", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-basalt-comp-nourl-"));
    try {
      // Config files only allow non-empty URLs, so a runtime-state server
      // without one is the only way to reach the label fallback.
      const state = makeState([
        makeResult(makeServer("ghost", ""), []),
      ]);
      const options = {
        globalPath: path.join(tmpDir, "absent-global.json"),
        projectPath: path.join(tmpDir, "absent-project.json"),
        env: {},
      };
      // State-only stays editable; without a global entry nothing is removable.
      assert.deepEqual(
        getBasaltArgumentCompletions("edit ", state, options),
        [{ value: "edit ghost", label: "ghost" }],
      );
      assert.deepEqual(getBasaltArgumentCompletions("remove ", state, options), []);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("completes configured servers for refresh and runtime servers for status", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-basalt-comp-rs-"));
    try {
      const globalPath = path.join(tmpDir, "global.json");
      const projectPath = path.join(tmpDir, "project.json");
      writeFileSync(
        globalPath,
        JSON.stringify({
          servers: [
            { name: "zeta", baseUrl: "http://zeta:8080" },
            { name: "alpha", baseUrl: "http://alpha:8080" },
            { name: "off", baseUrl: "http://off:8080", enabled: false },
          ],
        }),
      );

      const state = makeState([
        makeResult(makeServer("alpha", "http://alpha-live:8080"), []),
        makeResult(makeServer("live-only", "http://live:8080"), []),
      ]);

      // Refresh: merged configured servers sorted by name, disabled excluded,
      // live runtime URL preferred.
      assert.deepEqual(
        getBasaltArgumentCompletions("refresh ", state, { globalPath, projectPath, env: {} }),
        [
          { value: "refresh alpha", label: "alpha (http://alpha-live:8080)" },
          { value: "refresh zeta", label: "zeta (http://zeta:8080)" },
        ],
      );
      assert.deepEqual(
        getBasaltArgumentCompletions("refresh a", state, { globalPath, projectPath, env: {} }),
        [{ value: "refresh alpha", label: "alpha (http://alpha-live:8080)" }],
      );

      // Status: servers present in the runtime state, sorted, as-is.
      assert.deepEqual(
        getBasaltArgumentCompletions("status ", state, { globalPath, projectPath, env: {} }),
        [
          { value: "status alpha", label: "alpha (http://alpha-live:8080)" },
          { value: "status live-only", label: "live-only (http://live:8080)" },
        ],
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to runtime state for refresh when config is invalid", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-basalt-comp-rs-err-"));
    try {
      const badGlobal = path.join(tmpDir, "bad.json");
      writeFileSync(badGlobal, "{not valid json");
      const state = makeState([
        makeResult(makeServer("live", "http://live:8080"), []),
      ]);
      assert.deepEqual(
        getBasaltArgumentCompletions("refresh ", state, {
          globalPath: badGlobal,
          projectPath: path.join(tmpDir, "absent.json"),
          env: {},
        }),
        [{ value: "refresh live", label: "live (http://live:8080)" }],
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("completes sorted models for load, unload, use, and info with substring filtering", () => {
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

    const sleepAll = getBasaltArgumentCompletions("sleep ", state);
    assert.deepEqual(
      sleepAll.map((c) => c.value),
      [
        "sleep gpu/loaded-m",
        "sleep gpu/starting-m",
        "sleep gpu/asleep-m",
        "sleep gpu/unloaded-m",
      ],
    );

    const wakeAll = getBasaltArgumentCompletions("wake ", state);
    assert.deepEqual(
      wakeAll.map((c) => c.value),
      [
        "wake gpu/asleep-m",
        "wake gpu/starting-m",
        "wake gpu/loaded-m",
        "wake gpu/unloaded-m",
      ],
    );

    const useFiltered = getBasaltArgumentCompletions("use sleep", state);
    assert.deepEqual(
      useFiltered.map((c) => c.value),
      ["use gpu/asleep-m"],
    );

    // info uses the same picker order as use, with its own value prefix.
    const useAll = getBasaltArgumentCompletions("use ", state);
    const infoAll = getBasaltArgumentCompletions("info ", state);
    assert.deepEqual(
      infoAll.map((c) => c.value),
      useAll.map((c) => c.value.replace(/^use /, "info ")),
    );
    assert.deepEqual(
      getBasaltArgumentCompletions("info sleep", state).map((c) => c.value),
      ["info gpu/asleep-m"],
    );
    // Labels match the shared picker rows.
    assert.deepEqual(
      infoAll.map((c) => c.label),
      useAll.map((c) => c.label),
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
    assert.deepEqual(getBasaltArgumentCompletions("in", state).map((c) => c.value), ["info"]);
  });

  it("completes server names from PI_CODING_AGENT_DIR when globalPath is omitted", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-basalt-comp-env-"));
    try {
      const agentDir = path.join(tmpDir, "custom-agent");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(
        path.join(agentDir, "basalt.json"),
        JSON.stringify({
          servers: [{ name: "custom-gpu", baseUrl: "http://gpu:8080" }],
        }),
      );
      const completions = getBasaltArgumentCompletions("remove ", makeState([]), {
        projectPath: path.join(tmpDir, "missing-project.json"),
        env: { PI_CODING_AGENT_DIR: agentDir },
      });
      assert.deepEqual(
        completions.map((c) => c.value),
        ["remove custom-gpu"],
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
