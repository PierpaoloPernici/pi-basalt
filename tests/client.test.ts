import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  BasaltClientError,
  buildAuthHeaders,
  fetchHealth,
  fetchModels,
  loadModel,
  unloadModel,
} from "../src/client.ts";
import type { BasaltServerConfig } from "../src/types.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("buildAuthHeaders", () => {
  it("sets Bearer Authorization header when apiKey is present", () => {
    assert.deepEqual(buildAuthHeaders("  my-key  "), {
      Authorization: "Bearer my-key",
    });
  });

  it("omits Authorization header when apiKey is empty or undefined", () => {
    assert.deepEqual(buildAuthHeaders(undefined), {});
    assert.deepEqual(buildAuthHeaders("   "), {});
  });

  it("copies extra headers and respects explicit Authorization header", () => {
    assert.deepEqual(
      buildAuthHeaders("key-1", { "X-Trace": "abc" }),
      {
        "X-Trace": "abc",
        Authorization: "Bearer key-1",
      },
    );
    assert.deepEqual(
      buildAuthHeaders("key-1", { authorization: "Bearer custom" }),
      {
        authorization: "Bearer custom",
      },
    );
    assert.deepEqual(
      buildAuthHeaders("key-1", { Authorization: "   ", "X-Env": "dev" }),
      {
        Authorization: "Bearer key-1",
        "X-Env": "dev",
      },
    );
  });
});

describe("fetchHealth", () => {
  it("calls normalized /health URL and returns parsed JSON", async () => {
    let calledUrl = "";
    const fetchImpl: typeof fetch = async (input) => {
      calledUrl = String(input);
      return jsonResponse({ status: "ok", loaded: true, model: "llama-3" });
    };

    const result = await fetchHealth("https://gpu.example.com/basalt/v1/", {
      fetchImpl,
    });
    assert.equal(calledUrl, "https://gpu.example.com/basalt/health");
    assert.deepEqual(result, { status: "ok", loaded: true, model: "llama-3" });
  });

  it("throws BasaltClientError(http) on non-2xx responses", async () => {
    const fetchImpl: typeof fetch = async () =>
      jsonResponse({ error: "boom" }, 503);

    await assert.rejects(
      () => fetchHealth("http://localhost:8080", { fetchImpl }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "http");
        assert.equal(err.status, 503);
        return true;
      },
    );
  });

  it("throws BasaltClientError(invalid_response) on invalid JSON or non-object body", async () => {
    await assert.rejects(
      () =>
        fetchHealth("http://localhost:8080", {
          fetchImpl: async () => new Response("not-json", { status: 200 }),
        }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "invalid_response");
        return true;
      },
    );

    await assert.rejects(
      () =>
        fetchHealth("http://localhost:8080", {
          fetchImpl: async () => jsonResponse(["unexpected"]),
        }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "invalid_response");
        return true;
      },
    );
  });

  it("throws BasaltClientError(timeout) on TimeoutError or AbortError", async () => {
    const timeoutErr = new DOMException("timed out", "TimeoutError");
    await assert.rejects(
      () =>
        fetchHealth("http://localhost:8080", {
          timeoutMs: 100,
          fetchImpl: async () => {
            throw timeoutErr;
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "timeout");
        return true;
      },
    );

    const abortErr = new DOMException("aborted", "AbortError");
    await assert.rejects(
      () =>
        fetchHealth("http://localhost:8080", {
          timeoutMs: 100,
          fetchImpl: async () => {
            throw abortErr;
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "timeout");
        return true;
      },
    );
  });

  it("throws BasaltClientError(network) on connection failures", async () => {
    await assert.rejects(
      () =>
        fetchHealth("http://localhost:8080", {
          fetchImpl: async () => {
            throw new TypeError("fetch failed");
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "network");
        return true;
      },
    );
  });

  it("classifies timeout errors raised while reading the body as timeout", async () => {
    const makeResponse = (error: DOMException): Response =>
      ({
        ok: true,
        status: 200,
        text: async () => {
          throw error;
        },
      }) as unknown as Response;

    for (const name of ["TimeoutError", "AbortError"]) {
      await assert.rejects(
        () =>
          fetchHealth("http://localhost:8080", {
            timeoutMs: 100,
            fetchImpl: async () => makeResponse(new DOMException("timed out", name)),
          }),
        (err: unknown) => {
          assert.ok(err instanceof BasaltClientError);
          assert.equal(err.code, "timeout");
          return true;
        },
      );
    }
  });

  it("rejects oversized response bodies with invalid_response", async () => {
    const limit = 10 * 1024 * 1024;
    // Declared Content-Length over the cap: rejected before reading.
    await assert.rejects(
      () =>
        fetchHealth("http://localhost:8080", {
          fetchImpl: async () =>
            new Response(JSON.stringify({ status: "ok" }), {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                "Content-Length": String(limit + 1),
              },
            }),
        }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "invalid_response");
        assert.match(err.message, /10 MiB/);
        return true;
      },
    );

    // Streaming body over the cap (no declared length): rejected while reading.
    const bigChunk = "x".repeat(1024 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode(bigChunk));
      },
    });
    await assert.rejects(
      () =>
        fetchHealth("http://localhost:8080", {
          fetchImpl: async () =>
            new Response(stream, {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
        }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "invalid_response");
        assert.match(err.message, /10 MiB/);
        return true;
      },
    );
  });

  it("cancels the unread body when declared Content-Length exceeds the cap", async () => {
    const limit = 10 * 1024 * 1024;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
      },
      cancel() {
        cancelled = true;
      },
    });

    await assert.rejects(
      () =>
        fetchHealth("http://localhost:8080", {
          fetchImpl: async () =>
            new Response(stream, {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                "Content-Length": String(limit + 1),
              },
            }),
        }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "invalid_response");
        assert.match(err.message, /10 MiB/);
        return true;
      },
    );
    assert.equal(cancelled, true);
  });
});

describe("signal option", () => {
  it("accepts a caller signal on fetchHealth, fetchModels, loadModel and unloadModel", async () => {
    const controller = new AbortController();
    const server: BasaltServerConfig = {
      name: "gpu",
      baseUrl: "http://localhost:8080/v1",
      apiKey: "$KEY",
    };
    const env = { KEY: "tok-1" };
    const seenSignals: (AbortSignal | undefined)[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      seenSignals.push(init?.signal ?? undefined);
      return jsonResponse({ status: "ok", data: [], loaded: true, unloaded: true });
    };

    await fetchHealth("http://localhost:8080", { fetchImpl, signal: controller.signal });
    await fetchModels(server, { env, fetchImpl, signal: controller.signal });
    await loadModel(server, "m", { env, fetchImpl, signal: controller.signal });
    await unloadModel(server, "m", { env, fetchImpl, signal: controller.signal });

    assert.equal(seenSignals.length, 4);
    // The caller signal is combined with the timeout signal, so the request
    // signal aborts when the caller signal does.
    for (const signal of seenSignals) {
      assert.ok(signal);
      assert.equal(signal?.aborted, false);
    }
    controller.abort();
    for (const signal of seenSignals) {
      assert.equal(signal?.aborted, true);
    }
  });

  it("classifies an aborted request as timeout while signal.aborted distinguishes it", async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        fetchHealth("http://localhost:8080", {
          signal: controller.signal,
          fetchImpl: async (_input, init) => {
            // Honour the combined signal like real fetch does.
            init?.signal?.throwIfAborted();
            return jsonResponse({ status: "ok" });
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "timeout");
        return true;
      },
    );
    assert.equal(controller.signal.aborted, true);
  });
});

describe("async secret resolution in client requests", () => {
  it("resolves !command apiKey and header values end-to-end with mock fetch", async () => {
    let seenHeaders = new Headers();
    await fetchModels(
      {
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        apiKey: "!printf cmd-key",
        headers: { "X-Token": "!printf cmd-token" },
      },
      {
        env: {},
        fetchImpl: async (_input, init) => {
          seenHeaders = new Headers(init?.headers);
          return jsonResponse({ data: [] });
        },
      },
    );
    assert.equal(seenHeaders.get("authorization"), "Bearer cmd-key");
    assert.equal(seenHeaders.get("x-token"), "cmd-token");
  });

  it("propagates secret-free resolution errors from client requests", async () => {
    await assert.rejects(
      () =>
        fetchModels(
          {
            name: "gpu",
            baseUrl: "https://gpu.example.com",
            apiKey: "!   ",
          },
          { env: {}, fetchImpl: async () => jsonResponse({ data: [] }) },
        ),
      /Secret command must not be empty/,
    );
    await assert.rejects(
      () =>
        fetchModels(
          {
            name: "gpu",
            baseUrl: "https://gpu.example.com",
            apiKey: "!exit 1",
          },
          { env: {}, fetchImpl: async () => jsonResponse({ data: [] }) },
        ),
      /Failed to resolve secret from command/,
    );
  });

  it("caches !command resolution across requests within the TTL", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pi-basalt-client-test-"));
    try {
      const counter = path.join(dir, "count");
      // Each execution appends one byte; the command output is the byte count.
      const command = `!printf x >> ${counter} && wc -c < ${counter}`;
      const server: BasaltServerConfig = {
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        apiKey: command,
      };
      const env: NodeJS.ProcessEnv = {};
      const fetchImpl: typeof fetch = async () => jsonResponse({ data: [] });

      const first = await fetchModels(server, { env, fetchImpl });
      const second = await fetchModels(server, { env, fetchImpl });
      // Both requests must observe the same cached value; the command ran once.
      assert.equal(readFileSync(counter, "utf8"), "x");
      assert.equal(first.models.length, 0);
      assert.equal(second.models.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("redirect hardening", () => {
  it("refuses redirects so credentials never reach the redirect target", async () => {
    let redirectHits = 0;
    let targetHits = 0;
    const server: Server = createServer((req, res) => {
      // fetchHealth appends /health, so match any path under /redirect.
      if (req.url?.startsWith("/redirect")) {
        redirectHits += 1;
        res.writeHead(302, { Location: "/target" });
        res.end();
        return;
      }
      if (req.url === "/target") {
        targetHits += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    try {
      await assert.rejects(
        () =>
          fetchHealth(`http://127.0.0.1:${port}/redirect`, {
            fetchImpl: globalThis.fetch,
          }),
        (err: unknown) => {
          assert.ok(err instanceof BasaltClientError);
          assert.equal(err.code, "network");
          return true;
        },
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    assert.equal(redirectHits, 1);
    // The redirect target must never be contacted.
    assert.equal(targetHits, 0);
  });
});

describe("fetchModels", () => {
  const server: BasaltServerConfig = {
    name: "gpu",
    baseUrl: "https://gpu.example.com/proxy/v1/",
    apiKey: "$TEST_API_KEY",
    headers: { "X-Client": "pi" },
  };

  it("sends Bearer auth header and parses data array shape", async () => {
    let seenUrl = "";
    let seenHeaders = new Headers();

    const result = await fetchModels(server, {
      env: { TEST_API_KEY: "secret-abc" },
      fetchImpl: async (input, init) => {
        seenUrl = String(input);
        seenHeaders = new Headers(init?.headers);
        return jsonResponse({ data: [{ id: "model-1" }] });
      },
    });

    assert.equal(seenUrl, "https://gpu.example.com/proxy/v1/models");
    assert.equal(seenHeaders.get("authorization"), "Bearer secret-abc");
    assert.equal(seenHeaders.get("x-client"), "pi");
    assert.deepEqual(result.models, [{ id: "model-1" }]);
    assert.equal(typeof result.latencyMs, "number");
    assert.ok(result.latencyMs >= 0);
  });

  it("falls back to models array shape when data is missing", async () => {
    const result = await fetchModels(server, {
      env: { TEST_API_KEY: "secret-abc" },
      fetchImpl: async () => jsonResponse({ models: [{ id: "model-2" }] }),
    });

    assert.deepEqual(result.models, [{ id: "model-2" }]);
  });

  it("throws auth error on 401 and 403 without leaking API key", async () => {
    const secret = "super-secret-do-not-leak";
    for (const status of [401, 403]) {
      await assert.rejects(
        () =>
          fetchModels(server, {
            env: { TEST_API_KEY: secret },
            fetchImpl: async () =>
              jsonResponse({ error: `bad key ${secret}` }, status),
          }),
        (err: unknown) => {
          assert.ok(err instanceof BasaltClientError);
          assert.equal(err.code, "auth");
          assert.equal(err.status, status);
          assert.equal(err.message.includes(secret), false);
          return true;
        },
      );
    }
  });

  it("redacts API key if a network error echoes it", async () => {
    const secret = "super-secret-net-key";
    await assert.rejects(
      () =>
        fetchModels(server, {
          env: { TEST_API_KEY: secret },
          fetchImpl: async () => {
            throw new Error(`failed with ${secret}`);
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "network");
        assert.equal(err.message.includes(secret), false);
        return true;
      },
    );
  });

  it("throws invalid_response when neither data nor models is an array", async () => {
    await assert.rejects(
      () =>
        fetchModels(server, {
          env: {},
          fetchImpl: async () => jsonResponse({ ok: true }),
        }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "invalid_response");
        return true;
      },
    );
  });

  it("resolves header secret references and skips unresolved ones", async () => {
    let seenHeaders = new Headers();

    await fetchModels(
      {
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        apiKey: "$TEST_API_KEY",
        headers: {
          "X-Token": "$TEST_TOKEN",
          "X-Missing": "$BASALT_TEST_UNSET_TOKEN",
          "X-Client": "pi",
        },
      },
      {
        env: { TEST_API_KEY: "secret-abc", TEST_TOKEN: "hdr-token" },
        fetchImpl: async (_input, init) => {
          seenHeaders = new Headers(init?.headers);
          return jsonResponse({ data: [] });
        },
      },
    );

    assert.equal(seenHeaders.get("authorization"), "Bearer secret-abc");
    assert.equal(seenHeaders.get("x-token"), "hdr-token");
    assert.equal(seenHeaders.get("x-client"), "pi");
    assert.equal(seenHeaders.get("x-missing"), null);
  });

  it("keeps literal and malformed reference header values as-is", async () => {
    let seenHeaders = new Headers();

    await fetchModels(
      {
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        headers: { "X-Weird": "$bad key" },
      },
      {
        env: {},
        fetchImpl: async (_input, init) => {
          seenHeaders = new Headers(init?.headers);
          return jsonResponse({ data: [] });
        },
      },
    );

    assert.equal(seenHeaders.get("x-weird"), "$bad key");
  });

  it("redacts resolved literal header values from network errors", async () => {
    const headerSecret = "hdr-literal-secret-123";
    await assert.rejects(
      () =>
        fetchModels(
          {
            name: "gpu",
            baseUrl: "https://gpu.example.com",
            apiKey: "$TEST_API_KEY",
            headers: { "X-Token": headerSecret },
          },
          {
            env: { TEST_API_KEY: "secret-abc" },
            fetchImpl: async () => {
              throw new Error(`boom ${headerSecret} and secret-abc`);
            },
          },
        ),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "network");
        assert.equal(err.message.includes(headerSecret), false);
        assert.equal(err.message.includes("secret-abc"), false);
        return true;
      },
    );
  });

  it("does not redact short header values from messages", async () => {
    await assert.rejects(
      () =>
        fetchModels(
          {
            name: "gpu",
            baseUrl: "https://gpu.example.com",
            apiKey: "$TEST_API_KEY",
            headers: { "X-Env": "dev" },
          },
          {
            env: { TEST_API_KEY: "secret-abc" },
            fetchImpl: async () => {
              throw new Error("device error on dev lane");
            },
          },
        ),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "network");
        assert.match(err.message, /device error on dev lane/);
        return true;
      },
    );
  });
});

describe("loadModel and unloadModel", () => {
  const server: BasaltServerConfig = {
    name: "gpu",
    baseUrl: "http://localhost:8080/v1",
    apiKey: "$KEY",
  };

  it("POSTs model payload to /v1/load with auth and Content-Type headers", async () => {
    let seenUrl = "";
    let seenMethod = "";
    let seenHeaders = new Headers();
    let seenBody = "";

    const res = await loadModel(server, "qwen-3", {
      env: { KEY: "tok-1" },
      fetchImpl: async (input, init) => {
        seenUrl = String(input);
        seenMethod = init?.method ?? "";
        seenHeaders = new Headers(init?.headers);
        seenBody = String(init?.body ?? "");
        return jsonResponse({ loaded: true, model: "qwen-3" });
      },
    });

    assert.equal(seenUrl, "http://localhost:8080/v1/load");
    assert.equal(seenMethod, "POST");
    assert.equal(seenHeaders.get("authorization"), "Bearer tok-1");
    assert.equal(seenHeaders.get("content-type"), "application/json");
    assert.deepEqual(JSON.parse(seenBody), { model: "qwen-3" });
    assert.deepEqual(res, { loaded: true, model: "qwen-3" });
  });

  it("POSTs empty object to /v1/unload when modelId is omitted", async () => {
    let seenUrl = "";
    let seenBody = "";

    const res = await unloadModel(server, undefined, {
      env: { KEY: "tok-2" },
      fetchImpl: async (input, init) => {
        seenUrl = String(input);
        seenBody = String(init?.body ?? "");
        return jsonResponse({ unloaded: true });
      },
    });

    assert.equal(seenUrl, "http://localhost:8080/v1/unload");
    assert.deepEqual(JSON.parse(seenBody), {});
    assert.deepEqual(res, { unloaded: true });
  });

  it("resolves header secret references on load and unload requests", async () => {
    let seenLoadHeaders = new Headers();
    let seenUnloadHeaders = new Headers();
    const serverWithHeaders: BasaltServerConfig = {
      name: "gpu",
      baseUrl: "http://localhost:8080/v1",
      apiKey: "$KEY",
      headers: { "X-Token": "$HDR_TOKEN" },
    };

    await loadModel(serverWithHeaders, "qwen-3", {
      env: { KEY: "tok-1", HDR_TOKEN: "hdr-secret" },
      fetchImpl: async (_input, init) => {
        seenLoadHeaders = new Headers(init?.headers);
        return jsonResponse({ loaded: true });
      },
    });
    await unloadModel(serverWithHeaders, "qwen-3", {
      env: { KEY: "tok-1", HDR_TOKEN: "hdr-secret" },
      fetchImpl: async (_input, init) => {
        seenUnloadHeaders = new Headers(init?.headers);
        return jsonResponse({ unloaded: true });
      },
    });

    assert.equal(seenLoadHeaders.get("x-token"), "hdr-secret");
    assert.equal(seenLoadHeaders.get("authorization"), "Bearer tok-1");
    assert.equal(seenUnloadHeaders.get("x-token"), "hdr-secret");
  });
});
