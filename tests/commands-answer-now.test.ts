import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, describe, it } from "node:test";
import { registerBasaltCommand } from "../src/commands.ts";
import { createRuntimeState } from "../src/sync.ts";
import {
  cleanupTempDirs,
  createMockCtx,
  createMockPi,
  createTempPaths,
  jsonResponse,
} from "./helpers/commands-harness.ts";

afterEach(cleanupTempDirs);

describe("/basalt answer-now", () => {
  it("posts the active session to the active server's API listener", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [
        {
          name: "local",
          baseUrl: "http://127.0.0.1:8080",
          webUrl: "http://127.0.0.1:8081",
          apiKey: "secret-now",
        },
        { name: "remote", baseUrl: "https://remote.example.com" },
      ],
    }));
    const calls: { url: string; method: string; headers: Headers; body: unknown }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "",
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return jsonResponse({
        object: "answer_now",
        request_id: "chatcmpl-1",
        state: "thinking",
      });
    };
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
      fetchImpl,
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({
      model: { provider: "local", id: "qwen" },
      sessionManager: { getSessionId: () => "sess-1" },
    });
    await mock.commandHandler("answer-now", ctx.ctx);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, "http://127.0.0.1:8080/v1/answer_now");
    assert.equal(calls[0]?.method, "POST");
    assert.equal(calls[0]?.headers.get("authorization"), "Bearer secret-now");
    assert.deepEqual(calls[0]?.body, { session_id: "sess-1" });
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    assert.ok(
      ctx.notifications[0]?.msg?.endsWith(
        'Requested answer now on "local" (request chatcmpl-1, state thinking).',
      ),
    );
  });

  it("requires an active Basalt model and a session id", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "local", baseUrl: "http://127.0.0.1:8080" }],
    }));
    let fetchCalls = 0;
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({});
      },
    });
    assert.ok(mock.commandHandler);

    const noModel = createMockCtx({
      sessionManager: { getSessionId: () => "sess-1" },
    });
    await mock.commandHandler("answer-now", noModel.ctx);
    assert.equal(noModel.notifications[0]?.level, "error");
    assert.match(noModel.notifications[0]?.msg ?? "", /No active Basalt model/);

    const otherProvider = createMockCtx({
      model: { provider: "anthropic", id: "claude" },
      sessionManager: { getSessionId: () => "sess-1" },
    });
    await mock.commandHandler("answer-now", otherProvider.ctx);
    assert.equal(otherProvider.notifications[0]?.level, "error");
    assert.match(otherProvider.notifications[0]?.msg ?? "", /not a configured Basalt server/);

    const noSession = createMockCtx({ model: { provider: "local", id: "qwen" } });
    await mock.commandHandler("answer-now", noSession.ctx);
    assert.equal(noSession.notifications[0]?.level, "error");
    assert.match(noSession.notifications[0]?.msg ?? "", /Cannot determine the current session id/);
    assert.equal(fetchCalls, 0);
  });

  it("does not use stale runtime state when a readable config no longer defines the server", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({ servers: [] }));
    const state = createRuntimeState();
    state.results.set("local", {
      server: { name: "local", baseUrl: "http://stale.example:8080" },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });
    let fetchCalls = 0;
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({});
      },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({
      model: { provider: "local", id: "qwen" },
      sessionManager: { getSessionId: () => "sess-1" },
    });
    await mock.commandHandler("answer-now", ctx.ctx);
    assert.equal(fetchCalls, 0);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /not a configured Basalt server/);
  });

  it("redacts secrets reflected in successful response fields", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{
        name: "local",
        baseUrl: "http://127.0.0.1:8080",
        apiKey: "sk-success-secret",
      }],
    }));
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async () => jsonResponse({
        object: "answer_now",
        request_id: "chatcmpl-sk-success-secret",
        state: "thinking sk-success-secret",
      }),
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({
      model: { provider: "local", id: "qwen" },
      sessionManager: { getSessionId: () => "sess-1" },
    });
    await mock.commandHandler("answer-now", ctx.ctx);

    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "info");
    const msg = ctx.notifications[0]?.msg ?? "";
    assert.equal(msg.includes("sk-success-secret"), false);
    assert.match(msg, /\[REDACTED\]/);
  });

  it("warns for a disabled active server without calling the endpoint", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, JSON.stringify({
      servers: [{ name: "local", baseUrl: "http://127.0.0.1:8080", enabled: false }],
    }));
    let fetchCalls = 0;
    const mock = createMockPi();
    registerBasaltCommand(mock.api, createRuntimeState(), {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({});
      },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({
      model: { provider: "local", id: "qwen" },
      sessionManager: { getSessionId: () => "sess-1" },
    });
    await mock.commandHandler("answer-now", ctx.ctx);
    assert.equal(fetchCalls, 0);
    assert.equal(ctx.notifications[0]?.level, "warning");
    assert.ok(ctx.notifications[0]?.msg?.endsWith('Server "local" is disabled.'));
  });

  it("falls back to runtime state when the config cannot be loaded and redacts refusal details", async () => {
    const { globalPath, projectPath } = createTempPaths();
    fs.writeFileSync(globalPath, "{ invalid json");
    const state = createRuntimeState();
    state.results.set("local", {
      server: {
        name: "local",
        baseUrl: "http://runtime.example:8080",
        apiKey: "sk-runtime-secret",
      },
      ok: true,
      latencyMs: 5,
      models: [],
      skippedFailed: [],
      hasStarting: false,
      registeredCount: 0,
      syncedAt: Date.now(),
    });
    let calledUrl = "";
    const mock = createMockPi();
    registerBasaltCommand(mock.api, state, {
      globalPath,
      projectPath,
      env: {},
      fetchImpl: async (input) => {
        calledUrl = String(input);
        return jsonResponse({
          error: {
            code: "not_thinking",
            message: "request chatcmpl-9 is already answering (sk-runtime-secret)",
            state: "answering",
          },
        }, 409);
      },
    });
    assert.ok(mock.commandHandler);

    const ctx = createMockCtx({
      model: { provider: "local", id: "qwen" },
      sessionManager: { getSessionId: () => "sess-1" },
    });
    await mock.commandHandler("answer-now", ctx.ctx);

    assert.equal(calledUrl, "http://runtime.example:8080/v1/answer_now");
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.level, "error");
    assert.match(ctx.notifications[0]?.msg ?? "", /Failed to request answer now on "local"/);
    assert.match(ctx.notifications[0]?.msg ?? "", /HTTP 409/);
    assert.match(ctx.notifications[0]?.msg ?? "", /already answering/);
    assert.equal((ctx.notifications[0]?.msg ?? "").includes("sk-runtime-secret"), false);
  });
});
