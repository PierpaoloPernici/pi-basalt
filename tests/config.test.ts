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
  DEFAULT_STARTUP_BUDGET_MS,
  formatSafeBaseUrl,
  getAgentDir,
  getGlobalConfigPath,
  getProjectConfigPath,
  isInsecureRemoteBaseUrl,
  loadConfig,
  normalizeBaseUrl,
  readConfigFile,
  removeServer,
  resolveSecretValue,
  resolveSecretValueAsync,
  resolveStartupBudgetMs,
  saveGlobalConfig,
  upsertServer,
  VALID_API_PROTOCOLS,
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

async function withTempDirAsync(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-basalt-config-test-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("config paths", () => {
  it("computes default global and project config paths", () => {
    assert.equal(
      getGlobalConfigPath({}),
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

  it("resolves getAgentDir and getGlobalConfigPath from PI_CODING_AGENT_DIR with ~ expansion and trimming", () => {
    assert.equal(getAgentDir({}), path.join(os.homedir(), ".pi", "agent"));
    assert.equal(
      getAgentDir({ PI_CODING_AGENT_DIR: "   " }),
      path.join(os.homedir(), ".pi", "agent"),
    );
    assert.equal(getAgentDir({ PI_CODING_AGENT_DIR: "~" }), os.homedir());
    assert.equal(
      getAgentDir({ PI_CODING_AGENT_DIR: "  ~/custom-agent  " }),
      path.join(os.homedir(), "custom-agent"),
    );
    assert.equal(
      getAgentDir({ PI_CODING_AGENT_DIR: "~\\custom\\agent" }),
      path.join(os.homedir(), "custom\\agent"),
    );
    assert.equal(
      getAgentDir({ PI_CODING_AGENT_DIR: "relative/agent-dir" }),
      path.resolve("relative/agent-dir"),
    );
    assert.equal(
      getGlobalConfigPath({}),
      path.join(os.homedir(), ".pi", "agent", "basalt.json"),
    );
    assert.equal(
      getGlobalConfigPath({ PI_CODING_AGENT_DIR: "/tmp/custom-pi-agent" }),
      path.join("/tmp/custom-pi-agent", "basalt.json"),
    );
  });

  it("uses PI_CODING_AGENT_DIR in saveGlobalConfig, upsertServer, removeServer, and loadConfig error messages", () => {
    withTempDir((dir) => {
      const agentDir = path.join(dir, "env-agent");
      const env = { PI_CODING_AGENT_DIR: agentDir };
      const expectedPath = path.join(agentDir, "basalt.json");
      const projectPath = path.join(dir, "project.json");

      saveGlobalConfig(
        { servers: [{ name: "one", baseUrl: "http://127.0.0.1:8080", apiKey: "secret" }] },
        undefined,
        env,
      );
      assert.equal(
        readConfigFile(expectedPath)?.servers.map((s) => s.name).join(","),
        "one",
      );

      upsertServer({ name: "two", baseUrl: "http://127.0.0.1:8081" }, undefined, env);
      assert.deepEqual(
        readConfigFile(expectedPath)?.servers.map((s) => s.name),
        ["one", "two"],
      );

      const { removed } = removeServer("two", undefined, env);
      assert.equal(removed, true);
      assert.deepEqual(
        readConfigFile(expectedPath)?.servers.map((s) => s.name),
        ["one"],
      );

      writeFileSync(
        projectPath,
        JSON.stringify({ servers: [{ name: "one", baseUrl: "http://127.0.0.1:9999" }] }),
      );
      assert.throws(
        () => loadConfig({ projectPath, env }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes(`Update ${expectedPath}.`),
      );
      writeFileSync(
        projectPath,
        JSON.stringify({ servers: [{ name: "proj", baseUrl: "http://127.0.0.1:9999", apiKey: "bad" }] }),
      );
      assert.throws(
        () => loadConfig({ projectPath, env }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes(`Set credentials in ${expectedPath}.`),
      );
    });
  });

  it("uses PI_CODING_AGENT_DIR in loadConfig when globalPath is omitted", () => {
    withTempDir((dir) => {
      const agentDir = path.join(dir, "agent");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(
        path.join(agentDir, "basalt.json"),
        JSON.stringify({
          servers: [{ name: "custom", baseUrl: "http://127.0.0.1:8080" }],
        }),
      );
      const loaded = loadConfig({
        projectPath: path.join(dir, "missing-project.json"),
        env: { PI_CODING_AGENT_DIR: agentDir },
      });
      assert.deepEqual(loaded.servers, [
        { name: "custom", baseUrl: "http://127.0.0.1:8080" },
      ]);
    });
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

  it("rejects URLs with query parameters or hash fragments instead of stripping them", () => {
    assert.throws(
      () => normalizeBaseUrl("http://localhost:8080/v1?key=secret"),
      /query parameters are not supported/,
    );
    assert.throws(
      () => normalizeBaseUrl("https://gpu.example.com/basalt#top"),
      /hash fragments are not supported/,
    );
    assert.throws(
      () => normalizeBaseUrl("https://gpu.example.com?x=1#y"),
      /query parameters are not supported/,
    );
  });

  it("rejects URLs with embedded credentials instead of dropping them", () => {
    assert.throws(
      () => normalizeBaseUrl("https://user:pass@gpu.example.com"),
      /credentials are not allowed in the URL/,
    );
    assert.throws(
      () => normalizeBaseUrl("http://user@gpu.example.com:8080/v1"),
      /credentials are not allowed in the URL/,
    );
    // Clean URLs still work and keep normalisation behaviour.
    assert.equal(
      normalizeBaseUrl("https://gpu.example.com/basalt/v1/"),
      "https://gpu.example.com/basalt",
    );
  });
});

describe("formatSafeBaseUrl", () => {
  it("returns normalized URL for valid http(s) inputs", () => {
    assert.equal(
      formatSafeBaseUrl("  http://localhost:8080/v1/  "),
      "http://localhost:8080",
    );
    assert.equal(
      formatSafeBaseUrl("https://gpu.example.com/basalt/v1"),
      "https://gpu.example.com/basalt",
    );
  });

  it("returns empty string for invalid, credentialed, query, fragment, or missing URLs", () => {
    for (const input of [
      undefined,
      null,
      42,
      "",
      "   ",
      "not-a-url",
      "ftp://gpu.example.com",
      "https://user:pass@gpu.example.com",
      "https://user@gpu.example.com",
      "http://localhost:8080?key=secret",
      "https://gpu.example.com#frag",
    ]) {
      assert.equal(formatSafeBaseUrl(input), "");
    }
  });
});

describe("isInsecureRemoteBaseUrl", () => {
  it("treats plain-HTTP non-loopback URLs as insecure", () => {
    assert.equal(isInsecureRemoteBaseUrl("http://gpu.example"), true);
    assert.equal(isInsecureRemoteBaseUrl("http://gpu.example.com:8080/v1"), true);
    assert.equal(isInsecureRemoteBaseUrl("http://10.0.0.5:8080"), true);
    assert.equal(isInsecureRemoteBaseUrl("http://0.0.0.0:8080"), true);
  });

  it("treats loopback hosts as secure", () => {
    assert.equal(isInsecureRemoteBaseUrl("http://localhost:8080"), false);
    assert.equal(isInsecureRemoteBaseUrl("http://sub.localhost"), false);
    assert.equal(isInsecureRemoteBaseUrl("http://127.0.0.1:9000"), false);
    assert.equal(isInsecureRemoteBaseUrl("http://127.9.9.9"), false);
    assert.equal(isInsecureRemoteBaseUrl("http://[::1]:8080"), false);
    assert.equal(isInsecureRemoteBaseUrl("http://::1"), false);
  });

  it("treats https and invalid URLs as not insecure", () => {
    assert.equal(isInsecureRemoteBaseUrl("https://gpu.example"), false);
    assert.equal(isInsecureRemoteBaseUrl("ftp://gpu.example"), false);
    assert.equal(isInsecureRemoteBaseUrl("not-a-url"), false);
    assert.equal(isInsecureRemoteBaseUrl(""), false);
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

  it("passes the provided env object to !command execution", () => {
    assert.equal(
      resolveSecretValue("!printf %s \"$BASALT_CMD_KEY\"", { BASALT_CMD_KEY: "sync-env" }),
      "sync-env",
    );
    assert.equal(
      resolveSecretValue("!printf %s \"${BASALT_CMD_KEY:-missing}\"", {}),
      "missing",
    );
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

describe("resolveSecretValueAsync", () => {
  it("returns undefined for undefined or empty/whitespace values", async () => {
    assert.equal(await resolveSecretValueAsync(undefined), undefined);
    assert.equal(await resolveSecretValueAsync(""), undefined);
    assert.equal(await resolveSecretValueAsync("   \t\n  "), undefined);
  });

  it("resolves literals and env references like the sync resolver", async () => {
    const env = { BASALT_KEY: "  my-env-key  ", EMPTY_KEY: "   ", PART: "abc" };
    assert.equal(await resolveSecretValueAsync("  literal-secret  "), "literal-secret");
    assert.equal(await resolveSecretValueAsync("$BASALT_KEY", env), "my-env-key");
    assert.equal(await resolveSecretValueAsync("${BASALT_KEY}", env), "my-env-key");
    assert.equal(await resolveSecretValueAsync("$MISSING_KEY", env), undefined);
    assert.equal(await resolveSecretValueAsync("tok-${PART}", env), "tok-abc");
  });

  it("resolves !command without blocking the event loop", async () => {
    assert.equal(await resolveSecretValueAsync("!printf '  async-secret\\n'"), "async-secret");
    assert.equal(await resolveSecretValueAsync("!printf '   '"), undefined);

    // While a slower command runs, timers keep firing: execSync would block.
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 25);
    try {
      const val = await resolveSecretValueAsync("!sleep 0.3 && printf ok");
      assert.equal(val, "ok");
      assert.ok(ticks >= 2, `expected the event loop to stay free, ticks=${ticks}`);
    } finally {
      clearInterval(timer);
    }
  });

  it("passes the provided env object to !command execution and caches per env", async () => {
    const envA = { BASALT_CMD_KEY: "async-env-a" };
    const envB = { BASALT_CMD_KEY: "async-env-b" };
    assert.equal(
      await resolveSecretValueAsync("!printf %s \"$BASALT_CMD_KEY\"", envA),
      "async-env-a",
    );
    assert.equal(
      await resolveSecretValueAsync("!printf %s \"$BASALT_CMD_KEY\"", envB),
      "async-env-b",
    );
    assert.equal(
      await resolveSecretValueAsync("!printf %s \"${BASALT_CMD_KEY:-missing}\"", {}),
      "missing",
    );
  });

  it("throws secret-free errors for empty or failing commands", async () => {
    await assert.rejects(
      () => resolveSecretValueAsync("!   "),
      /Secret command must not be empty/,
    );
    const secret = "super-secret-token-value";
    await assert.rejects(
      () => resolveSecretValueAsync(`!echo ${secret} && exit 1`),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, "Failed to resolve secret from command");
        assert.equal(err.message.includes(secret), false);
        return true;
      },
    );
  });

  it("caches resolved command values per env object within the TTL", async () => {
    await withTempDirAsync(async (dir) => {
      const counter = path.join(dir, "count");
      // Each execution appends one byte; the command output is the byte count.
      const command = `!printf x >> ${counter} && wc -c < ${counter}`;
      const env: NodeJS.ProcessEnv = {};

      assert.equal(await resolveSecretValueAsync(command, env), "1");
      // A second call with the same env object hits the cache: no new execution.
      assert.equal(await resolveSecretValueAsync(command, env), "1");
      assert.equal(readFileSync(counter, "utf8"), "x");

      // A different env object gets its own cache entry.
      assert.equal(await resolveSecretValueAsync(command, { BASALT_KEY: "k" }), "2");
      assert.equal(readFileSync(counter, "utf8"), "xx");
    });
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
      assert.equal(withoutKey.servers[0].baseUrl, "http://127.0.0.1:8080");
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

  it("rejects BASALT_URL with credentials or invalid URLs without echoing secrets", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      const projectPath = path.join(dir, "project.json");
      for (const badUrl of [
        "https://user:pass@host",
        "http://user:pass@host:8080/v1",
        "https://host?secret=user",
        "https://host#pass",
        "ftp://user:pass@host",
        "not-a-url",
      ]) {
        assert.throws(
          () => loadConfig({ globalPath, projectPath, env: { BASALT_URL: badUrl } }),
          (error) => {
            assert.ok(error instanceof Error);
            assert.equal(
              error.message,
              "Invalid BASALT_URL environment variable: expected a valid http(s) URL without credentials, query parameters, or fragments.",
            );
            assert.doesNotMatch(error.message, /user|pass/);
            return true;
          },
        );
      }
    });
  });

  it("rejects global or standalone project servers missing baseUrl while allowing partial project overrides", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      const projectPath = path.join(dir, "project.json");

      // Global server missing baseUrl fails immediately.
      writeFileSync(globalPath, JSON.stringify({ servers: [{ name: "gpu" }] }));
      assert.throws(
        () => loadConfig({ globalPath, projectPath }),
        /servers\[0\]\.baseUrl is required/,
      );

      // Standalone project server missing baseUrl fails after merge.
      rmSync(globalPath, { force: true });
      writeFileSync(projectPath, JSON.stringify({ servers: [{ name: "local\n" }] }));
      assert.throws(
        () => loadConfig({ globalPath, projectPath }),
        /servers\[0\]\.name must not contain control characters/,
      );

      writeFileSync(projectPath, JSON.stringify({ servers: [{ name: "local", timeoutMs: 2000 }] }));
      assert.throws(
        () => loadConfig({ globalPath, projectPath }),
        /Invalid Basalt config: server "local" is missing required "baseUrl"/,
      );

      // Partial project override without baseUrl succeeds when matching global server exists.
      writeFileSync(
        globalPath,
        JSON.stringify({ servers: [{ name: "gpu", baseUrl: "https://gpu.example" }] }),
      );
      writeFileSync(
        projectPath,
        JSON.stringify({ servers: [{ name: "gpu", timeoutMs: 2000 }] }),
      );
      assert.deepEqual(loadConfig({ globalPath, projectPath }).servers, [
        { name: "gpu", baseUrl: "https://gpu.example", timeoutMs: 2000 },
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

  it("keeps project webUrl overrides bound to the authenticated control endpoint", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      const projectPath = path.join(dir, "project.json");
      const baseUrl = "https://gpu.example/proxy";
      saveGlobalConfig({
        servers: [{ name: "gpu", baseUrl, apiKey: "$GLOBAL_KEY" }],
      }, globalPath);

      // Without a configured webUrl the control endpoint is baseUrl: adding a
      // different webUrl through a project would redirect credentials.
      for (const webUrl of ["https://other.example", "http://127.0.0.1:8081"]) {
        writeFileSync(projectPath, JSON.stringify({ servers: [{ name: "gpu", webUrl }] }));
        assert.throws(() => loadConfig({ globalPath, projectPath }), /cannot change the URL/);
      }
      // A normalized equivalent of baseUrl is accepted.
      writeFileSync(projectPath, JSON.stringify({
        servers: [{ name: "gpu", webUrl: baseUrl + "/v1/" }],
      }));
      assert.equal(loadConfig({ globalPath, projectPath }).servers[0].webUrl, baseUrl + "/v1/");

      // With an explicit webUrl, project overrides must keep the same endpoint.
      saveGlobalConfig({
        servers: [{ name: "gpu", baseUrl, webUrl: "https://web.example:9000", apiKey: "$GLOBAL_KEY" }],
      }, globalPath);
      writeFileSync(projectPath, JSON.stringify({
        servers: [{ name: "gpu", webUrl: "https://other.example" }],
      }));
      assert.throws(() => loadConfig({ globalPath, projectPath }), /cannot change the URL/);
      writeFileSync(projectPath, JSON.stringify({
        servers: [{ name: "gpu", webUrl: "https://web.example:9000/v1/" }],
      }));
      assert.equal(
        loadConfig({ globalPath, projectPath }).servers[0].webUrl,
        "https://web.example:9000/v1/",
      );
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

describe("readConfigFile validation", () => {
  it("returns null for missing files and parses valid files", () => {
    withTempDir((dir) => {
      const missing = path.join(dir, "none.json");
      assert.equal(readConfigFile(missing), null);

      const globalPath = path.join(dir, "global.json");
      const server: BasaltServerConfig = {
        name: "gpu",
        baseUrl: "https://gpu.example",
        apiKey: "$GPU_KEY",
      };
      saveGlobalConfig({ servers: [server] }, globalPath);
      assert.deepEqual(readConfigFile(globalPath), { servers: [server] });
    });
  });

  it("rejects missing, empty or malformed baseUrl values", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      for (const baseUrl of ["", "   ", 42, null, "not-a-url", "ftp://gpu.example"]) {
        writeFileSync(globalPath, JSON.stringify({
          servers: [{ name: "gpu", baseUrl }],
        }));
        assert.throws(() => readConfigFile(globalPath), (error) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /servers\[0\]\.baseUrl/);
          return true;
        });
      }
      // baseUrl is optional for project-only overrides of global entries.
      writeFileSync(globalPath, JSON.stringify({ servers: [{ name: "gpu" }] }));
      assert.deepEqual(readConfigFile(globalPath)?.servers, [{ name: "gpu" }]);
      assert.throws(
        () => readConfigFile(globalPath, { requireBaseUrl: true }),
        /servers\[0\]\.baseUrl is required/,
      );
    });
  });

  it("rejects empty or malformed webUrl values", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      for (const webUrl of ["", "   ", 42, null, "not-a-url", "ftp://gpu.example", "https://user:pass@host"]) {
        writeFileSync(globalPath, JSON.stringify({
          servers: [{ name: "gpu", baseUrl: "https://gpu.example", webUrl }],
        }));
        assert.throws(() => readConfigFile(globalPath), (error) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /servers\[0\]\.webUrl/);
          return true;
        });
      }
      writeFileSync(globalPath, JSON.stringify({
        servers: [{ name: "gpu", baseUrl: "https://gpu.example", webUrl: "https://web.example:9000/v1/" }],
      }));
      assert.equal(readConfigFile(globalPath)?.servers[0].webUrl, "https://web.example:9000/v1/");
    });
  });

  it("rejects control characters and newlines in server names", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      for (const badName of ["gpu\nline", "gpu\r", "gpu\t1", "gpu\u0000", "gpu\u007f", "gpu\u009b"]) {
        writeFileSync(
          globalPath,
          JSON.stringify({ servers: [{ name: badName, baseUrl: "https://gpu.example" }] }),
        );
        assert.throws(
          () => readConfigFile(globalPath),
          /servers\[0\]\.name must not contain control characters/,
        );
      }
    });
  });

  it("validates server.api against supported protocols", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      for (const api of VALID_API_PROTOCOLS) {
        writeFileSync(
          globalPath,
          JSON.stringify({ servers: [{ name: "gpu", baseUrl: "https://gpu.example", api }] }),
        );
        assert.equal(readConfigFile(globalPath)?.servers[0].api, api);
      }
      for (const badApi of ["invalid-api", "", 42, null]) {
        writeFileSync(
          globalPath,
          JSON.stringify({ servers: [{ name: "gpu", baseUrl: "https://gpu.example", api: badApi }] }),
        );
        assert.throws(
          () => readConfigFile(globalPath),
          /servers\[0\]\.api must be one of openai-completions, openai-responses, anthropic-messages/,
        );
      }
    });
  });

  it("rejects duplicate server names and names colliding after trim", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      writeFileSync(globalPath, JSON.stringify({
        servers: [
          { name: "gpu", baseUrl: "http://a:8080" },
          { name: "gpu", baseUrl: "http://b:8080" },
        ],
      }));
      assert.throws(
        () => readConfigFile(globalPath),
        /servers\[1\]\.name conflicts with servers\[0\]\.name/,
      );

      writeFileSync(globalPath, JSON.stringify({
        servers: [
          { name: " gpu ", baseUrl: "http://a:8080" },
          { name: "gpu", baseUrl: "http://b:8080" },
        ],
      }));
      assert.throws(
        () => readConfigFile(globalPath),
        /servers\[1\]\.name conflicts with servers\[0\]\.name/,
      );
    });
  });

  it("rejects invalid optional field types without echoing values", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      const read = (server: Record<string, unknown>) => {
        writeFileSync(globalPath, JSON.stringify({ servers: [{ name: "gpu", baseUrl: "https://gpu.example", ...server }] }));
        return readConfigFile(globalPath);
      };

      for (const maxTokensCap of [0, -3, 1.5, "4096"]) {
        assert.throws(() => read({ maxTokensCap }), /maxTokensCap must be a positive integer/);
      }
      for (const timeoutMs of [0, -1, 1.2, 2_147_483_648, "5000"]) {
        assert.throws(() => read({ timeoutMs }), /timeoutMs must be an integer between 1 and 2147483647/);
      }
      for (const enabled of ["yes", 1, null]) {
        assert.throws(() => read({ enabled }), /enabled must be a boolean/);
      }
      for (const field of ["includeUnloaded", "includeVideoModality"] as const) {
        for (const value of ["false", 1, null]) {
          assert.throws(
            () => read({ [field]: value }),
            new RegExp(`${field} must be a boolean`),
          );
        }
      }
      for (const modelOverrides of [
        "nope",
        ["x"],
        { qwen: 5 },
        { qwen: { maxTokens: 0 } },
        { qwen: { contextWindow: -1 } },
        { qwen: { reasoning: "yes" } },
        { qwen: { name: 7 } },
        { qwen: { reasoningBudget: 100 } },
        { qwen: { reasoningBudget: ["high"] } },
        { qwen: { reasoningBudget: { ultra: 100 } } },
        { qwen: { reasoningBudget: { high: 0 } } },
        { qwen: { reasoningBudget: { high: -5 } } },
        { qwen: { reasoningBudget: { high: 1.5 } } },
        { qwen: { reasoningBudget: { high: "100" } } },
      ]) {
        assert.throws(() => read({ modelOverrides }), /modelOverrides/);
      }
    });
  });

  it("accepts fully specified valid server entries", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      const server = {
        name: "gpu",
        baseUrl: "https://gpu.example/v1",
        apiKey: "$GPU_KEY",
        headers: { "X-Token": "$GPU_TOKEN" },
        enabled: true,
        maxTokensCap: 4096,
        timeoutMs: 5000,
        loadOnSelect: "lazy",
        loadTimeoutMs: 180000,
        modelOverrides: {
          "qwen-3": {
            maxTokens: 1000,
            contextWindow: 32_000,
            reasoning: true,
            name: "Qwen 3",
            reasoningBudget: { low: 512, medium: 2048, high: 8192, xhigh: 16384, max: 32768, minimal: 256 },
          },
        },
      };
      writeFileSync(globalPath, JSON.stringify({ servers: [server] }));
      assert.deepEqual(readConfigFile(globalPath), { servers: [server] });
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

  it("preserves unknown top-level keys across saves", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "basalt.json");
      writeFileSync(globalPath, JSON.stringify({
        servers: [{ name: "old", baseUrl: "http://old:8080" }],
        schemaVersion: 2,
        custom: { theme: "dark" },
      }));

      upsertServer({ name: "gpu", baseUrl: "https://gpu.example" }, globalPath);
      const saved = JSON.parse(readFileSync(globalPath, "utf8")) as Record<string, unknown>;
      assert.deepEqual(saved.servers, [
        { name: "old", baseUrl: "http://old:8080" },
        { name: "gpu", baseUrl: "https://gpu.example" },
      ]);
      assert.equal(saved.schemaVersion, 2);
      assert.deepEqual(saved.custom, { theme: "dark" });

      // Later saves keep preserving them; "servers" always comes from the argument.
      saveGlobalConfig({ servers: [] }, globalPath);
      const again = JSON.parse(readFileSync(globalPath, "utf8")) as Record<string, unknown>;
      assert.deepEqual(again.servers, []);
      assert.equal(again.schemaVersion, 2);
      assert.deepEqual(again.custom, { theme: "dark" });
      assert.deepEqual(readdirSync(dir), ["basalt.json"]);
    });
  });

  it("ignores malformed existing files when preserving unknown keys", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "basalt.json");
      writeFileSync(globalPath, "{ not json");
      saveGlobalConfig({ servers: [{ name: "gpu", baseUrl: "https://gpu.example" }] }, globalPath);
      assert.deepEqual(JSON.parse(readFileSync(globalPath, "utf8")), {
        servers: [{ name: "gpu", baseUrl: "https://gpu.example" }],
      });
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

describe("basalt config JSON Schema", () => {
  it("covers every field read by readConfigFile and loadConfig", () => {
    const schemaPath = new URL("../schema/basalt.schema.json", import.meta.url);
    const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
    assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.ok(schema.required.includes("servers"));
    assert.equal(schema.properties.servers.type, "array");
    assert.equal(schema.properties.servers.items.$ref, "#/$defs/server");

    const serverFields = [
      "name",
      "baseUrl",
      "webUrl",
      "apiKey",
      "api",
      "headers",
      "enabled",
      "includeUnloaded",
      "includeVideoModality",
      "maxTokensCap",
      "timeoutMs",
      "loadTimeoutMs",
      "loadOnSelect",
      "modelOverrides",
    ];
    const serverProperties = Object.keys(schema.$defs.server.properties);
    for (const field of serverFields) {
      assert.ok(serverProperties.includes(field), `schema is missing servers[].${field}`);
    }
    assert.deepEqual(schema.$defs.server.required, ["name"]);
    assert.deepEqual(
      schema.$defs.server.properties.api.enum,
      ["openai-completions", "openai-responses", "anthropic-messages"],
    );
    assert.deepEqual(
      schema.$defs.server.properties.loadOnSelect.enum,
      ["ask", "always", "lazy"],
    );

    const overrideFields = ["maxTokens", "contextWindow", "reasoning", "name", "reasoningBudget"];
    const overrideProperties = Object.keys(schema.$defs.modelOverride.properties);
    for (const field of overrideFields) {
      assert.ok(
        overrideProperties.includes(field),
        `schema is missing modelOverrides.<id>.${field}`,
      );
    }
    const budgetProperties = Object.keys(
      schema.$defs.modelOverride.properties.reasoningBudget.properties,
    );
    for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
      assert.ok(budgetProperties.includes(level), `schema is missing reasoningBudget.${level}`);
    }

    // Schema patterns must match the runtime checks for trimmed names and base URLs.
    const namePattern = new RegExp(schema.$defs.server.properties.name.pattern);
    assert.equal(namePattern.test("gpu"), true);
    assert.equal(namePattern.test("   "), false);
    assert.equal(namePattern.test("gpu\nline"), false);
    assert.equal(namePattern.test("gpu\t1"), false);
    assert.equal(namePattern.test("gpu\u0000"), false);
    assert.equal(namePattern.test("gpu\u007f"), false);
    assert.equal(namePattern.test("gpu\u009b"), false);
    const baseUrlPattern = new RegExp(schema.$defs.server.properties.baseUrl.pattern);
    const webUrlPattern = new RegExp(schema.$defs.server.properties.webUrl.pattern);
    for (const valid of ["http://127.0.0.1:8080", "https://gpu.example.com/basalt", "http://host/v1"]) {
      assert.equal(baseUrlPattern.test(valid), true, `schema should accept ${valid}`);
      assert.equal(webUrlPattern.test(valid), true, `schema should accept webUrl ${valid}`);
      normalizeBaseUrl(valid);
    }
    for (const invalid of [
      "https://user:pass@host",
      "https://user@host",
      "http://host?x=1",
      "http://host#frag",
      "http://host/base?x=1",
      "http://host/base#frag",
      "ftp://host",
    ]) {
      assert.equal(baseUrlPattern.test(invalid), false, `schema should reject ${invalid}`);
      assert.equal(webUrlPattern.test(invalid), false, `schema should reject webUrl ${invalid}`);
      assert.throws(() => normalizeBaseUrl(invalid));
    }

    // The configuration example in README.md must use documented fields only.
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const example = readme.match(/```json\n([\s\S]*?)```/)?.[1];
    assert.ok(example, "README example config block missing");
    const parsed = JSON.parse(example);
    assert.ok(Array.isArray(parsed.servers));
    for (const server of parsed.servers) {
      for (const key of Object.keys(server)) {
        assert.ok(serverFields.includes(key), `README example uses undocumented field ${key}`);
      }
    }
  });
});

describe("startupBudgetMs config and resolveStartupBudgetMs", () => {
  it("resolves precedence between env, config and default", () => {
    assert.equal(DEFAULT_STARTUP_BUDGET_MS, 300);
    assert.equal(resolveStartupBudgetMs(undefined, undefined), 300);
    assert.equal(resolveStartupBudgetMs("", 500), 500);
    assert.equal(resolveStartupBudgetMs("  ", 0), 0);
    assert.equal(resolveStartupBudgetMs("0", 500), 0);
    assert.equal(resolveStartupBudgetMs("150", 500), 150);
    assert.equal(resolveStartupBudgetMs("2147483647", 500), 2_147_483_647);
    assert.equal(resolveStartupBudgetMs("full", 0), null);
    assert.equal(resolveStartupBudgetMs("FULL", 500), null);
    assert.equal(resolveStartupBudgetMs("infinite", 300), null);
    assert.equal(resolveStartupBudgetMs("invalid", 120), 120);
    assert.equal(resolveStartupBudgetMs("invalid", undefined), 300);
    assert.equal(resolveStartupBudgetMs("2147483648", 120), 120);
    assert.equal(resolveStartupBudgetMs("-5", 120), 120);
    assert.equal(resolveStartupBudgetMs(undefined, -1), 300);
    assert.equal(resolveStartupBudgetMs(undefined, 1.5), 300);
    assert.equal(resolveStartupBudgetMs(undefined, 2_147_483_648), 300);
  });

  it("validates startupBudgetMs in config files", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      for (const valid of [0, 300, 2_147_483_647]) {
        writeFileSync(globalPath, JSON.stringify({
          startupBudgetMs: valid,
          servers: [{ name: "a", baseUrl: "http://localhost:8080" }],
        }));
        assert.equal(readConfigFile(globalPath)?.startupBudgetMs, valid);
      }
      for (const invalid of [-1, 1.5, "300", 2_147_483_648, null, true]) {
        writeFileSync(globalPath, JSON.stringify({
          startupBudgetMs: invalid,
          servers: [{ name: "a", baseUrl: "http://localhost:8080" }],
        }));
        assert.throws(
          () => readConfigFile(globalPath),
          /startupBudgetMs must be an integer between 0 and 2147483647/,
        );
      }
    });
  });

  it("merges global and project startupBudgetMs with project precedence", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "global.json");
      const projectPath = path.join(dir, "project.json");
      writeFileSync(globalPath, JSON.stringify({
        startupBudgetMs: 150,
        servers: [{ name: "a", baseUrl: "http://localhost:8080" }],
      }));
      assert.equal(loadConfig({ globalPath, projectPath }).startupBudgetMs, 150);

      writeFileSync(projectPath, JSON.stringify({
        startupBudgetMs: 0,
        servers: [],
      }));
      assert.equal(loadConfig({ globalPath, projectPath }).startupBudgetMs, 0);
    });
  });

  it("preserves startupBudgetMs across upsertServer/removeServer and updates on saveGlobalConfig", () => {
    withTempDir((dir) => {
      const globalPath = path.join(dir, "basalt.json");
      saveGlobalConfig({
        startupBudgetMs: 120,
        servers: [{ name: "a", baseUrl: "http://localhost:8080" }],
      }, globalPath);

      const upserted = upsertServer({ name: "b", baseUrl: "http://localhost:8081" }, globalPath);
      assert.equal(upserted.startupBudgetMs, 120);
      assert.equal(JSON.parse(readFileSync(globalPath, "utf8")).startupBudgetMs, 120);

      const removed = removeServer("a", globalPath);
      assert.equal(removed.config.startupBudgetMs, 120);
      assert.equal(JSON.parse(readFileSync(globalPath, "utf8")).startupBudgetMs, 120);

      saveGlobalConfig({
        startupBudgetMs: 0,
        servers: [{ name: "b", baseUrl: "http://localhost:8081" }],
      }, globalPath);
      assert.equal(JSON.parse(readFileSync(globalPath, "utf8")).startupBudgetMs, 0);
    });
  });
});
