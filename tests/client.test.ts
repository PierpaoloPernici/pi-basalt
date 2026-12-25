import assert from "node:assert/strict";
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
});
