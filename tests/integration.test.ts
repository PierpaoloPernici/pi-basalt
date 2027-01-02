import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import { after, describe, it } from "node:test";
import { BasaltClientError, fetchHealth, fetchMetrics, fetchModels } from "../src/client.ts";
import type { BasaltServerConfig } from "../src/types.ts";
import { makeBasaltModel } from "./helpers/basalt-model.ts";

/**
 * Integration tests against local node:http servers on 127.0.0.1 only.
 * No external network is contacted; every server is closed after the test.
 */

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address === "object" && address !== null) {
        resolve(address.port);
      } else {
        reject(new Error("server did not bind"));
      }
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

const servers: Server[] = [];
after(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await close(server);
    }
  }
});

async function start(handler: (req: { url?: string; method?: string; headers: import("node:http").IncomingHttpHeaders }, res: ServerResponse) => void): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  const port = await listen(server);
  assert.ok(port > 0);
  return port;
}

describe("integration: redirects", () => {
  it("does not follow 302 redirects; the target server sees zero requests", async () => {
    let targetHits = 0;
    const targetPort = await start((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
    });

    const sourcePort = await start((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/target` });
      res.end();
    });

    await assert.rejects(
      () => fetchHealth(`http://127.0.0.1:${sourcePort}/redirect`, { fetchImpl: globalThis.fetch }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        // redirect: "error" rejects redirects as an http error without status.
        assert.equal(err.code, "http");
        return true;
      },
    );

    assert.equal(targetHits, 0);
  });
});

describe("integration: body handling", () => {
  it("classifies a slow body as timeout", async () => {
    const port = await start((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      // Headers arrive quickly but the body stalls past the client timeout.
      res.write("{\"status\": \"ok\", \"partial\": ");
      // Never finish; the connection is dropped when the server closes.
    });

    await assert.rejects(
      () =>
        fetchHealth(`http://127.0.0.1:${port}`, {
          timeoutMs: 150,
          fetchImpl: globalThis.fetch,
        }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "timeout");
        return true;
      },
    );
  });

  it("rejects an oversized body as invalid_response", async () => {
    const limit = 10 * 1024 * 1024;
    const port = await start((_req, res) => {
      // Stream slightly more than the 10 MiB cap without a declared length.
      res.writeHead(200, { "Content-Type": "application/json" });
      const chunk = Buffer.alloc(1024 * 1024, "x");
      for (let i = 0; i < 11; i += 1) {
        res.write(chunk);
      }
      res.end();
    });

    await assert.rejects(
      () => fetchHealth(`http://127.0.0.1:${port}`, { fetchImpl: globalThis.fetch }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "invalid_response");
        assert.match(err.message, /10 MiB/);
        return true;
      },
    );
  });

  it("rejects a declared Content-Length over the cap before reading", async () => {
    const limit = 10 * 1024 * 1024;
    let hits = 0;
    const port = await start((_req, res) => {
      hits += 1;
      // Lie about the length: the client must reject without buffering.
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(limit + 4096),
      });
      res.end("small");
    });

    await assert.rejects(
      () => fetchHealth(`http://127.0.0.1:${port}`, { fetchImpl: globalThis.fetch }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "invalid_response");
        assert.match(err.message, /10 MiB/);
        return true;
      },
    );
    assert.ok(hits >= 1);
  });

  it("rejects malformed JSON as invalid_response", async () => {
    const port = await start((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{ not json");
    });

    await assert.rejects(
      () => fetchHealth(`http://127.0.0.1:${port}`, { fetchImpl: globalThis.fetch }),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "invalid_response");
        assert.match(err.message, /invalid JSON/i);
        return true;
      },
    );
  });
});

describe("integration: abort", () => {
  it("aborts an in-flight request through the caller signal", async () => {
    const port = await start((_req, res) => {
      // Stall so the abort lands mid-request.
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write("{\"status\": \"ok\"");
    });

    const controller = new AbortController();
    const pending = fetchHealth(`http://127.0.0.1:${port}`, {
      signal: controller.signal,
      fetchImpl: globalThis.fetch,
    });
    // Give the request time to reach the server, then abort.
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();

    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof BasaltClientError);
      // Aborts stay classified as timeout; callers distinguish via the signal.
      assert.equal(err.code, "timeout");
      return true;
    });
    assert.equal(controller.signal.aborted, true);
  });

  it("aborts a fetchModels request through the caller signal", async () => {
    const port = await start((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write("{\"data\": [");
    });

    const controller = new AbortController();
    const server: BasaltServerConfig = {
      name: "gpu",
      baseUrl: `http://127.0.0.1:${port}`,
    };
    const pending = fetchModels(server, {
      signal: controller.signal,
      fetchImpl: globalThis.fetch,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();

    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof BasaltClientError);
      assert.equal(err.code, "timeout");
      return true;
    });
  });
});

describe("integration: metrics", () => {
  it("fetches /metrics JSON from a local server with auth", async () => {
    let seenAuth: string | null = null;
    const port = await start((req, res) => {
      if (req.url === "/metrics") {
        seenAuth = req.headers.authorization ?? null;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            engine: {
              model: "qwen-3",
              vram: {
                reserve_mib: 512,
                vram_free_mib: 12000,
              },
            },
            hardware: {
              gpus: [
                {
                  index: 0,
                  name: "RTX 4090",
                  mem_used: 1024 * 1024 * 1024,
                  mem_total: 24576 * 1024 * 1024,
                  util: 12,
                  temp: 55,
                  power: 120.5,
                },
              ],
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const metrics = await fetchMetrics(
      {
        name: "gpu",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: "!printf integration-key",
      },
      { env: {}, fetchImpl: globalThis.fetch },
    );

    assert.equal(metrics.hardware?.gpus[0]?.name, "RTX 4090");
    assert.equal(metrics.hardware?.gpus[0]?.utilizationPercent, 12);
    assert.equal(metrics.engine?.vram?.reserveMib, 512);
    assert.equal(seenAuth, "Bearer integration-key");
  });

  it("maps a 401 from /metrics to an auth error", async () => {
    const port = await start((_req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });

    await assert.rejects(
      () =>
        fetchMetrics(
          {
            name: "gpu",
            baseUrl: `http://127.0.0.1:${port}`,
            apiKey: "bad-key",
          },
          { env: {}, fetchImpl: globalThis.fetch },
        ),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "auth");
        assert.equal(err.status, 401);
        return true;
      },
    );
  });

  it("times out a stalled /metrics body via the timeoutMs option", async () => {
    const port = await start((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write("{\"machine\": ");
      // Never finish: the client timeout must fire while the body stalls.
    });

    await assert.rejects(
      () =>
        fetchMetrics(
          {
            name: "gpu",
            baseUrl: `http://127.0.0.1:${port}`,
            // The server timeout is long; the option must win.
            timeoutMs: 60_000,
          },
          { env: {}, fetchImpl: globalThis.fetch, timeoutMs: 150 },
        ),
      (err: unknown) => {
        assert.ok(err instanceof BasaltClientError);
        assert.equal(err.code, "timeout");
        return true;
      },
    );
  });
});

describe("integration: happy path", () => {
  it("fetches health and models from a local server with a !command api key", async () => {
    let seenAuth: string | null = null;
    const port = await start((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", service: "basalt", loaded: false }));
        return;
      }
      if (req.url === "/v1/models") {
        seenAuth = req.headers.authorization ?? null;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "local-model" }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const health = await fetchHealth(`http://127.0.0.1:${port}/v1`, {
      fetchImpl: globalThis.fetch,
    });
    assert.equal(health.status, "ok");

    const { models } = await fetchModels(
      {
        name: "gpu",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: "!printf integration-key",
      },
      { env: {}, fetchImpl: globalThis.fetch },
    );
    assert.deepEqual(models, [
      makeBasaltModel({ id: "local-model", state: "unknown", stateRaw: null, asleep: null }),
    ]);
    assert.equal(seenAuth, "Bearer integration-key");
  });
});