# Troubleshooting

[Back to the README](../README.md) · [Configuration](configuration.md) · [Commands](commands.md)

## Server connectivity

At startup and during `/basalt refresh`, pi-basalt distinguishes connection failures, timeouts, and authentication errors. If a server is unreachable, Pi shows a warning such as:

```text
⬢ Basalt: HOLODECK is unreachable (127.0.0.1:8080). Run /basalt refresh when the server is back online.
```

For a timeout, check the server response time and that server's `timeoutMs` setting. It is a per-request timeout in milliseconds and defaults to `5000`. Increasing it can help a slow endpoint, but does not fix a stopped or unreachable server. For an authentication error, check the configured key or headers, whether any environment reference is set, and the server-side permissions. Do not paste resolved credentials into logs or reports.

Run `/basalt refresh` to retry discovery, or `/basalt refresh NAME` to retry one server. After a network failure or timeout, the first successful refresh for that server in the current session reports recovery:

```text
⬢ Basalt: HOLODECK is back online. 8 models available.
```

That count includes discovered models that may still need to load. Use `/basalt status` to inspect individual model states.

## Check the connection and configuration

- Run `/basalt ping` to probe each enabled server's `/health` endpoint and report status and latency. It reports short categories such as `timeout`, `network error`, `HTTP 401`, or `invalid response`.
- Run `/basalt doctor` for read-only diagnostics of config files, server health, credential references, model discovery, and the Node version. It does not execute `!command` secret references. It labels them “command reference (not run).”
- Run `/basalt status` for the operational view of synced servers and models. Run `/basalt refresh` after correcting a config or restoring a server.

If `ping` reports `network error`, check that Basalt is running, the host and port are reachable from the Pi process, and the configured base URL is correct. If it reports an HTTP error, inspect the server's status and access policy. `HTTP 401` or `HTTP 403` usually points to a missing, invalid, or insufficient credential. If health succeeds but discovery fails, check whether `/v1/models` is available under the same base URL and credentials.

## Split API and web listeners

If Basalt runs with a separate `--web-port`, `/v1/models` and `/metrics` respond on the API port while `/v1/load`, `/v1/unload`, `/sleep` and `/wake` respond only on the web port. Configure `webUrl` with the web listener's URL so model controls reach it; a `404` on load/unload/sleep/wake usually means `webUrl` is missing or points to the API listener. `/health` answers on both listeners, so `/basalt ping` and `/basalt doctor` work with either URL.

## Disabled servers

A server with `"enabled": false` is deliberately skipped during discovery, health diagnostics, and refresh. Its provider is unregistered and stale runtime state is cleared. Enable it in the applicable config file and run `/basalt refresh` to discover its models again. See [configuration](configuration.md) for config locations and fields.

## Startup waits and model loading

Pi registers cached models immediately and waits up to `300` ms total for servers without a usable cache. The `? cached` label means discovery is still pending. You can tune this with `startupBudgetMs` in `basalt.json` (set `0` for non-blocking startup) or override it per run with [`PI_BASALT_STARTUP_MS`](configuration.md#startup-discovery) (`0`, milliseconds, or `full` when a slow remote model must be ready for session restore or `--model`).

Model loading has a separate overall `loadTimeoutMs` deadline (default five minutes). A client timeout can occur while the server continues loading. After a load timeout, check `/basalt status` and `/basalt refresh` before retrying. Avoid starting repeated loads while the server is still working.

## Reporting a problem safely

Include the pi-basalt version, Node version, command run, sanitized diagnostic output, and a short description of the server response or network conditions. Remove API keys, authorization headers, private hostnames, and sensitive model or server names before sharing output. Never include resolved secret-reference values or raw `!command` output. Report security issues privately using the process in [SECURITY.md](../SECURITY.md). Use a normal issue for non-security problems.
