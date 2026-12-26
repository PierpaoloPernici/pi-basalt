import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_GLOBAL_CONFIG_PATH,
  getProjectConfigPath,
  loadConfig,
  normalizeBaseUrl,
  removeServer,
  resolveSecretValue,
  saveGlobalConfig,
  upsertServer,
} from "../src/config.ts";
import type { BasaltServerConfig } from "../src/types.ts";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-basalt-config-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("config paths", () => {
  it("computes default global and project config paths", () => {
    assert.equal(
      DEFAULT_GLOBAL_CONFIG_PATH,
      path.join(os.homedir(), ".pi", "agent", "basalt.json"),
    );
    assert.equal(
      getProjectConfigPath("/tmp/my-project"),
      path.join("/tmp/my-project", ".pi", "basalt.json"),
    );
    assert.equal(
      getProjectConfigPath(),
      path.join(process.cwd(), ".pi", "basalt.json"),
    );
  });
});

describe("normalizeBaseUrl", () => {
  it("trims whitespace and trailing slashes", () => {
    assert.equal(
      normalizeBaseUrl("  http://localhost:8080/  "),
      "http://localhost:8080",
    );
    assert.equal(
      normalizeBaseUrl("http://localhost:8080///"),
      "http://localhost:8080",
    );
  });

  it("strips trailing /v1 segment while preserving proxy prefixes", () => {
    assert.equal(
      normalizeBaseUrl("http://localhost:8080/v1"),
      "http://localhost:8080",
    );
    assert.equal(
      normalizeBaseUrl("http://localhost:8080/v1/"),
      "http://localhost:8080",
    );
    assert.equal(
      normalizeBaseUrl("https://gpu.example.com/basalt/v1/"),
      "https://gpu.example.com/basalt",
    );
    assert.equal(
      normalizeBaseUrl("https://gpu.example.com/basalt/"),
      "https://gpu.example.com/basalt",
    );
    assert.equal(
      normalizeBaseUrl("https://gpu.example.com/v1beta/"),
      "https://gpu.example.com/v1beta",
    );
  });

  it("throws on invalid URLs or non-http/https schemes", () => {
    assert.throws(() => normalizeBaseUrl(""));
    assert.throws(() => normalizeBaseUrl("   "));
    assert.throws(() => normalizeBaseUrl("not-a-url"));
    assert.throws(() => normalizeBaseUrl("ftp://gpu.example.com"));
    assert.throws(() => normalizeBaseUrl("file:///tmp/socket"));
  });
});

describe("resolveSecretValue", () => {
  it("returns undefined for undefined or empty/whitespace values", () => {
    assert.equal(resolveSecretValue(undefined), undefined);
    assert.equal(resolveSecretValue(""), undefined);
    assert.equal(resolveSecretValue("   \t\n  "), undefined);
  });

  it("returns trimmed literal values", () => {
    assert.equal(resolveSecretValue("  literal-secret  "), "literal-secret");
    assert.equal(resolveSecretValue("sk-$literal"), "sk-$literal");
  });

  it("resolves $VAR and ${VAR} from provided env", () => {
    const env = { BASALT_KEY: "  my-env-key  ", EMPTY_KEY: "   ", PART: "abc" };
    assert.equal(resolveSecretValue("$BASALT_KEY", env), "my-env-key");
    assert.equal(resolveSecretValue("${BASALT_KEY}", env), "my-env-key");
    assert.equal(resolveSecretValue("$MISSING_KEY", env), undefined);
    assert.equal(resolveSecretValue("${MISSING_KEY}", env), undefined);
    assert.equal(resolveSecretValue("$EMPTY_KEY", env), undefined);
    assert.equal(resolveSecretValue("tok-${PART}", env), "tok-abc");
    assert.equal(resolveSecretValue("${MISSING_KEY}", env), undefined);
  });

  it("resolves !command using execSync and trims stdout", () => {
    const val = resolveSecretValue("!printf '  cmd-secret\\n'");
    assert.equal(val, "cmd-secret");

    const empty = resolveSecretValue("!printf '   '");
    assert.equal(empty, undefined);
  });

  it("throws a clean error without leaking secrets when !command fails", () => {
    const secret = "super-secret-token-value";
    assert.throws(
      () => resolveSecretValue(`!echo ${secret} && exit 1`),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(secret), false);
        return true;
      },
    );
    assert.throws(() => resolveSecretValue("!   "));
  });
});

describe("loadConfig", () => {
  it("returns empty servers when no files exist and BASALT_URL is unset", () => {
    withTempDir((dir) => {
      const config = loadConfig({
        globalPath: path.join(dir, "global.json"),
        projectPath: path.join(dir, "project.json"),
        env: {},
      });
      assert.deepEqual(config, { servers: [] });
    });
  });

  it("synthesizes fallback server from BASALT_URL and BASALT_API_KEY", () => {
    withTempDir((dir) => {
      const withoutKey = loadConfig({
        globalPath: path.join(dir, "global.json"),
        projectPath: path.join(dir, "project.json"),
        env: { BASALT_URL: "  http://127.0.0.1:8080/v1  " },
      });
      assert.equal(withoutKey.servers.length, 1);
      assert.equal(withoutKey.servers[0].name, "basalt");
      assert.equal(withoutKey.servers[0].baseUrl, "http://127.0.0.1:8080/v1");
      assert.equal(withoutKey.servers[0].apiKey, undefined);

      const withKey = loadConfig({
        globalPath: path.join(dir, "global.json"),
        projectPath: path.join(dir, "project.json"),
        env: {
          BASALT_URL: "https://gpu.example.com",
          BASALT_API_KEY: "secret-123",
        },
      });
      assert.deepEqual(withKey.servers, [
        {
          name: "basalt",
          baseUrl: "https://gpu.example.com",
          apiKey: "$BASALT_API_KEY",
        },
      ]);
    });
  });

  it("merges global and project configs with project overrides preserving order", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      const projectPath = path.join(dir, "project.json");

      writeFileSync(
        globalPath,
        JSON.stringify({
          servers: [
            {
              name: "primary",
              baseUrl: "http://global-primary:8080",
              apiKey: "$GLOBAL_KEY",
              timeoutMs: 3000,
            },
            {
              name: "secondary",
              baseUrl: "http://global-secondary:8080",
            },
          ],
        }),
      );

      writeFileSync(
        projectPath,
        JSON.stringify({
          servers: [
            {
              name: "primary",
              timeoutMs: 2000,
            },
            {
              name: "local",
              baseUrl: "http://localhost:9000",
            },
          ],
        }),
      );

      const config = loadConfig({
        globalPath,
        projectPath,
        env: { BASALT_URL: "http://ignored:1234" },
      });

      assert.deepEqual(config.servers, [
        {
          name: "primary",
          baseUrl: "http://global-primary:8080",
          apiKey: "$GLOBAL_KEY",
          timeoutMs: 2000,
        },
        {
          name: "secondary",
          baseUrl: "http://global-secondary:8080",
        },
        {
          name: "local",
          baseUrl: "http://localhost:9000",
        },
      ]);
    });
  });

  it("rejects project credentials before discovery without echoing their values", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      const projectPath = path.join(dir, "project.json");
      for (const credentials of [
        { apiKey: "  !printf private" },
        { apiKey: "$PRIVATE" },
        { apiKey: "token-${PRIVATE}" },
        { apiKey: "private" },
        { headers: { Authorization: "!printf private" } },
      ]) {
        writeFileSync(projectPath, JSON.stringify({
          servers: [{ name: "local", baseUrl: "https://local.example", ...credentials }],
        }));
        assert.throws(() => loadConfig({ globalPath, projectPath }), (error) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /cannot set apiKey or headers/);
          assert.doesNotMatch(error.message, /private/i);
          return true;
        });
      }
    });
  });

  it("keeps global credentials bound to the normalized server URL", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      const projectPath = path.join(dir, "project.json");
      const baseUrl = "https://gpu.example/proxy";
      for (const credentials of [
        { apiKey: "$GLOBAL_KEY" },
        { headers: { "X-Token": "private" } },
      ]) {
        const server = { name: "gpu", baseUrl, ...credentials };
        saveGlobalConfig({ servers: [server] }, globalPath);
        writeFileSync(projectPath, JSON.stringify({
          servers: [{ name: "gpu ", baseUrl: "https://other.example" }],
        }));
        assert.throws(() => loadConfig({ globalPath, projectPath }), /global provider ID/);
        for (const url of ["https://other.example", "https://gpu.example/other"]) {
          writeFileSync(projectPath, JSON.stringify({
            servers: [{ name: "gpu", baseUrl: url }],
          }));
          assert.throws(() => loadConfig({ globalPath, projectPath }), /cannot change the URL/);
        }
        const equivalent = { ...server, baseUrl: baseUrl + "/v1/" };
        writeFileSync(projectPath, JSON.stringify({
          servers: [{ name: "gpu", baseUrl: equivalent.baseUrl }],
        }));
        assert.deepEqual(loadConfig({ globalPath, projectPath }).servers, [equivalent]);
      }
    });
  });

  it("throws descriptive error on invalid JSON or invalid servers shape", () => {
    withTempDir((dir) => {
      const badJson = path.join(dir, "bad.json");
      writeFileSync(badJson, "{ not json");
      assert.throws(
        () =>
          loadConfig({
            globalPath: badJson,
            projectPath: path.join(dir, "none.json"),
            env: {},
          }),
        /Invalid JSON/,
      );

      const badShape = path.join(dir, "bad-shape.json");
      writeFileSync(badShape, JSON.stringify({ servers: "nope" }));
      assert.throws(
        () =>
          loadConfig({
            globalPath: badShape,
            projectPath: path.join(dir, "none.json"),
            env: {},
          }),
        /servers/,
      );
    });
  });
});

describe("saveGlobalConfig, upsertServer, removeServer", () => {
  it("creates parent directories and sets 0o600 permissions", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "nested", "agent", "basalt.json");
      const server: BasaltServerConfig = {
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        apiKey: "$GPU_KEY",
      };

      saveGlobalConfig({ servers: [server] }, globalPath);
      const stat = statSync(globalPath);
      assert.equal(stat.mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(readFileSync(globalPath, "utf8")), {
        servers: [server],
      });

      // Ensure chmodSync tightens permissions on existing files too
      chmodSync(globalPath, 0o644);
      saveGlobalConfig({ servers: [server] }, globalPath);
      assert.equal(statSync(globalPath).mode & 0o777, 0o600);
    });
  });

  it("upserts and replaces servers in the global file only", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "basalt.json");

      const first = upsertServer(
        { name: "alpha", baseUrl: "http://a:8080" },
        globalPath,
      );
      assert.equal(first.servers.length, 1);

      const second = upsertServer(
        { name: "beta", baseUrl: "http://b:8080" },
        globalPath,
      );
      assert.deepEqual(
        second.servers.map((s) => s.name),
        ["alpha", "beta"],
      );

      const updated = upsertServer(
        { name: "alpha", baseUrl: "http://a-new:8080", apiKey: "$A_KEY" },
        globalPath,
      );
      assert.deepEqual(updated.servers, [
        { name: "alpha", baseUrl: "http://a-new:8080", apiKey: "$A_KEY" },
        { name: "beta", baseUrl: "http://b:8080" },
      ]);
    });
  });

  it("removes existing server and reports removed=false when absent", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "basalt.json");
      saveGlobalConfig(
        {
          servers: [
            { name: "alpha", baseUrl: "http://a:8080" },
            { name: "beta", baseUrl: "http://b:8080" },
          ],
        },
        globalPath,
      );

      const missing = removeServer("gamma", globalPath);
      assert.equal(missing.removed, false);
      assert.equal(missing.config.servers.length, 2);

      const removed = removeServer("alpha", globalPath);
      assert.equal(removed.removed, true);
      assert.deepEqual(removed.config.servers, [
        { name: "beta", baseUrl: "http://b:8080" },
      ]);
      assert.deepEqual(JSON.parse(readFileSync(globalPath, "utf8")), {
        servers: [{ name: "beta", baseUrl: "http://b:8080" }],
      });
    });
  });
});

describe("credential validation in config files", () => {
  it("accepts valid apiKey strings and headers objects with string values", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      const projectPath = path.join(dir, "none.json");
      writeFileSync(globalPath, JSON.stringify({
        servers: [{
          name: "gpu",
          baseUrl: "https://gpu.example",
          apiKey: "$GPU_KEY",
          headers: { "X-Token": "literal", "X-Env": "!printf cmd" },
        }],
      }));
      const config = loadConfig({ globalPath, projectPath });
      assert.equal(config.servers[0].apiKey, "$GPU_KEY");
      assert.deepEqual(config.servers[0].headers, {
        "X-Token": "literal",
        "X-Env": "!printf cmd",
      });
    });
  });

  it("rejects non-string apiKey without leaking its value", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      const projectPath = path.join(dir, "none.json");
      for (const apiKey of [123, { token: "leaked-value" }, ["secret"], true]) {
        writeFileSync(globalPath, JSON.stringify({
          servers: [{ name: "gpu", baseUrl: "https://gpu.example", apiKey }],
        }));
        assert.throws(() => loadConfig({ globalPath, projectPath }), (error) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /apiKey must be a string/);
          assert.doesNotMatch(error.message, /leaked-value|secret|true|123/);
          return true;
        });
      }
    });
  });

  it("rejects malformed headers without leaking values", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      const projectPath = path.join(dir, "none.json");
      for (const headers of ["token", ["secret"], 42, { "X-Token": 7 }, { "X-Secret": true }]) {
        writeFileSync(globalPath, JSON.stringify({
          servers: [{ name: "gpu", baseUrl: "https://gpu.example", headers }],
        }));
        assert.throws(() => loadConfig({ globalPath, projectPath }), (error) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /headers/);
          assert.doesNotMatch(error.message, /X-Secret|X-Token|true/);
          return true;
        });
      }
    });
  });

  it("keeps credentials readable through upsert and load round-trips", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "basalt.json");
      const server: BasaltServerConfig = {
        name: "gpu",
        baseUrl: "https://gpu.example",
        apiKey: "$GPU_KEY",
        headers: { "X-Token": "tok-123" },
      };
      upsertServer(server, globalPath);
      assert.deepEqual(loadConfig({ globalPath, projectPath: path.join(dir, "none.json") }).servers, [server]);
    });
  });
});

describe("atomic saveGlobalConfig", () => {
  it("writes through a 0600 temp file and leaves no temporary files behind", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "basalt.json");
      const server: BasaltServerConfig = {
        name: "gpu",
        baseUrl: "https://gpu.example.com",
        apiKey: "$GPU_KEY",
      };

      saveGlobalConfig({ servers: [server] }, globalPath);
      saveGlobalConfig({ servers: [server, { name: "beta", baseUrl: "http://b:8080" }] }, globalPath);

      // Only the config file itself remains: no .*.tmp leftovers.
      assert.deepEqual(readdirSync(dir), ["basalt.json"]);
      const stat = statSync(globalPath);
      assert.equal(stat.mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(readFileSync(globalPath, "utf8")).servers.map((s: { name: string }) => s.name), [
        "gpu",
        "beta",
      ]);
    });
  });

  it("preserves the previous config when serialization fails", () => {
    withTempDir((dir) => {
      const file = path.join(dir, "basalt.json");
      saveGlobalConfig({ servers: [] }, file);
      const original = readFileSync(file, "utf8");
      const broken = { servers: [], toJSON() { throw new Error("serialization failed"); } };
      assert.throws(() => saveGlobalConfig(broken, file), /Failed to write/);
      assert.equal(readFileSync(file, "utf8"), original);
      assert.deepEqual(readdirSync(dir), ["basalt.json"]);
    });
  });

  it("does not leak credential values in write-failure errors", () => {
    withTempDir((dir) => {
      // A directory in place of the target file makes the write fail.
      const globalPath = path.join(dir, "basalt.json");
      mkdirSync(globalPath);
      assert.throws(
        () => saveGlobalConfig({
          servers: [{ name: "gpu", baseUrl: "https://gpu.example", apiKey: "super-secret-key" }],
        }, globalPath),
        (error) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /Failed to write Basalt config file/);
          assert.doesNotMatch(error.message, /super-secret-key/);
          return true;
        },
      );
      // No temporary files leaked into the directory.
      assert.deepEqual(readdirSync(dir), ["basalt.json"]);
    });
  });
});

describe("model loading preferences", () => {
  it("preserves per-server choices and validates the load timeout independently", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      const projectPath = path.join(dir, "project.json");
      const read = (loadOnSelect: unknown, loadTimeoutMs: unknown) => {
        const server = { name: "gpu", baseUrl: "http://localhost", timeoutMs: 5000, loadOnSelect, loadTimeoutMs };
        writeFileSync(globalPath, JSON.stringify({ servers: [server] }));
        return loadConfig({ globalPath, projectPath }).servers[0];
      };
      for (const mode of ["ask", "always", "lazy"]) {
        const server = read(mode, 180000);
        assert.equal(server.loadOnSelect, mode);
        assert.equal(server.loadTimeoutMs, 180000);
        assert.equal(server.timeoutMs, 5000);
      }
      assert.throws(() => read("auto", 5000), /loadOnSelect/);
      for (const invalid of [-1, 0, 0.1, "5000", 2147483648]) {
        assert.throws(() => read("ask", invalid), /loadTimeoutMs/);
      }
    });
  });
});
