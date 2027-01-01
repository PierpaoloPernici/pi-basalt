# Models and commands

[Back to the README](../README.md) · [Configuration](configuration.md) · [Troubleshooting](troubleshooting.md)

## Selecting and loading models

In the Pi TUI, select an unloaded or sleeping model with `/model` or `/basalt use`. Pi's `/model` list shows the state before each model name (`●` loaded, `◐ loading`/`starting`, `☾ asleep`, `○ unloaded`) and orders ready models first, then loading/starting, asleep and unloaded. The default prompt offers **Load now** and **Load on first message**. Press Esc to keep the selection and defer loading. Cycling through models with Ctrl+P and restoring a session skip the prompt and do not initiate a load.

Set `loadOnSelect` per server in `basalt.json`:

| Value | On explicit selection |
| --- | --- |
| `ask` (default) | Ask in the TUI. Defer loading in noninteractive sessions. |
| `always` | Start loading in the background. |
| `lazy` | Wait for the first message. |

Pi prefixes notifications with `⬢ Basalt:` or `* Basalt:` on basic terminals. When a load begins, Pi shows a notification and updates the footer with progress from `/health`, for example `Loading "server/id"… 45%`. A loading message reported by the server is appended after an em dash (for example `Loading "server/id"… 45% — loading the model's weights`). HTTP `503` loading responses from `--health-loading 503` are read as progress, not treated as errors. Only increasing percentages appear. Without a status line, Pi sends occasional progress notifications.

`/basalt sleep` releases a loaded model's VRAM while keeping its process, RAM state and conversations; its next request wakes it automatically. `/basalt wake` wakes a model that was put to sleep (such as by `/basalt sleep` or the console) and waits for Basalt's synchronous reply before refreshing model states. While either synchronous control is in flight, Pi shows transient footer feedback (`Sleeping "server/model"…` or `Waking "server/model"…`), or one info notification when no status line is available, always cleared when the request completes.

Pi reports elapsed time when the model is ready and includes the cause of failures when available. Deferred loads are monitored after your first message. Polling backs off from 0.5 to 2 seconds. Passive monitoring stops after a few idle polls. If readiness is unclear, run `/basalt refresh` before retrying.

Use `/basalt load` to preload a model without switching to it. Pi reports completion and refreshes the model list automatically. Adapters sharing a base model share one pending load. The default `loadTimeoutMs` is 300000 (five minutes). Set a positive integer in milliseconds to change it independently of the discovery timeout. A client timeout can leave the server loading the model.

## `/basalt` command reference

Press Tab for subcommands, server names and model targets. The model picker prioritizes loaded models for `use` and `unload`, and unloaded or sleeping models for `load`. Use `server/model` when more than one server has the same model ID.

| Symbol | Meaning |
| --- | --- |
| ▸ | Active model |
| ● | Loaded |
| ○ | Unloaded |
| ◐ | Loading or starting |
| ☾ | Asleep |
| ✕ | Failed |

### Overview and discovery

#### `/basalt`

Open the interactive menu to see the last known ready count, browse models, load or unload a model, refresh discovery, check server status, ping servers, manage server settings or run diagnostics. **Manage servers** offers **Add server**, **Edit server**, **Enable/Disable server** and **Remove server**. The enable/disable picker lists global-config servers with their effective state (for example `gpu · enabled`). Disabling saves `enabled: false` in the global `basalt.json`, cancels active load monitors, unregisters the provider and drops its runtime state; enabling saves `enabled: true` and syncs the server immediately, honoring project overrides. Servers whose `enabled` field is set in the project config cannot be toggled from `/basalt`; edit `.pi/basalt.json` instead. In the model browser, loaded models offer **Sleep model** or **Unload model**, while sleeping models offer **Wake model** and **Unload model** (so they can either wake in place or be fully unloaded). Outside the TUI this prints the compact catalog.

#### `/basalt list`

Read the last discovery results without making network requests. Each server has a heading such as `[HOLODECK] · 7 models`. The rows show the status icon, model ID, context/output limits and modalities (`text`, `img`, `vid`) and are ordered ready → loading/starting → asleep → unloaded (same as Pi's `/model`, preserving server order within a state). In color terminals, active rows color only the status icon while unloaded and asleep rows are dimmed (with the asleep `☾` icon kept distinct) so loaded models stand out; plain output is unchanged. Long IDs are shortened to fit. For failed models, use `status` or `info`.

#### `/basalt refresh [server]`

Discover models again and update Pi providers for all servers or just one, for example `/basalt refresh HOLODECK`. If discovery fails, Pi removes that server’s models until the next successful sync. Refreshing a disabled or removed server clears its stale provider.

#### `/basalt info <model>`

Inspect a model by unique ID or `server/model` without opening a picker. If the ID is ambiguous, specify the server. Failed models include the failure cause when available. When `/v1/models` reports them, **KV** leads with the in-use type from `basalt.kv` and its default in parentheses (`int8 (default: fp16)`), followed by `supported` and `experimental`, and **Basalt** shows placement facts (`gpus`, `gpu_ids`, `slots`, ...). `kv` is omitted from **Basalt** when the **KV** row already names the in-use type, and `slots` is omitted when **Metrics** already reports slot counts. When the server answers `GET /metrics?model=NAME` within a short best-effort timeout (capped at 3 seconds), the details also include two compact rows, **Metrics** (slots, queued requests, decode/prefill throughput) and **Memory** (host RAM usage and resident experts); a missing or failing metrics endpoint simply omits its rows. See the [examples](#diagnostic-output-examples) below.

### Server status and diagnostics

#### `/basalt status [server]`

Show the server URL, latency and protocol. Use `/basalt status HOLODECK` to fetch metrics for that server alone. Disabled servers are identified without a refresh prompt.

- **GPU** — The `/metrics` response supplies a color-coded 10-cell VRAM bar, used/total GiB, reserve, temperature and utilization. When the console hardware snapshot reports host RAM, a compact aligned `RAM  used/total GiB (N%)` line follows (dimmed when colored). A failed request shows `VRAM unavailable` with the reason.
- **Models** — Rows are ordered ready → loading/starting → asleep → unloaded, include status, modalities, reasoning levels such as `efforts=[xh·h·l·off]`, adapter parent, running and queued requests, and parked state. In color terminals, active rows color only the status icon while unloaded and asleep rows are dimmed for contrast; failed models appear separately.
- **Narrow terminals** — Pi shortens IDs and moves reasoning and extra fields to an indented second line, omitting `no-reasoning`. Width calculations allow for the notification prefix, a small margin and double-width CJK characters and emoji.

#### `/basalt ping`

Probe `/health` on all enabled servers in parallel. Each result includes latency and the reported state or model name. Optional `/health` details are shown when present: `paused`, active `swapping`, loaded models (a single model name or a count such as `2 loaded`), and a short `starting`/`loading` detail from `startup` progress (`checking 1/3`, failed count) or the server `message`. Errors appear as short labels such as `timeout`, `HTTP 401`, `network error` or `aborted`.

#### `/basalt doctor`

Run read-only checks. Look for ✓ (OK), · (absent), ◐ (starting, loading, paused or swapping) and ✕ (failure).

- **Config** covers global and project files and the `BASALT_URL` fallback.
- **Servers** shows each server's origin, credential type, health, discovery results and provider registration. When `webUrl` is configured and differs from `baseUrl`, a compact **Controls** row shows the normalized control URL for `--web-port` setups. The **Health** row also notes `paused`, active `swapping`, and a short sanitized `starting`/`loading` detail from `startup` progress or `message` when reported. Literal keys stay hidden, environment references show whether they resolve, and `!command` references are never executed. Remote HTTP with credentials triggers a warning.
- **Runtime** checks Node.js against the minimum version of 22.18.

A successful health probe can coexist with a discovery failure. Check the **Models** row for a brief reason or `unknown error`. Failed discovery raises a warning. Disabled servers show `skipped (disabled)` for both health and models.

### Model actions

| Command | Description |
|---|---|
| `/basalt use [server/model]` | Switches the active session model via `pi.setModel` (or suggests `/model` if unavailable) and honors `loadOnSelect`. |
| `/basalt load [server/model]` | Starts a background load and reports the elapsed time when ready. |
| `/basalt unload [server/model]` | Sends `POST /v1/unload` to the target server (at `webUrl` when configured, otherwise `baseUrl`) and refreshes its state only if the server is still enabled and configured with the same base URL. A server disabled, removed or reconfigured during the request has its stale state cleaned up instead of re-registered, while state and pending syncs already belonging to the new configuration are preserved. |
| `/basalt sleep [server/model]` | Sends `POST /sleep` with `{"model": NAME}` (at `webUrl` when configured, otherwise `baseUrl`), cancels any active load monitor and refreshes model states with the same stale-config guard as unload. The model's next request wakes it. |
| `/basalt wake [server/model]` | Sends `POST /wake` with `{"model": NAME}` (at `webUrl` when configured, otherwise `baseUrl`) and refreshes model states with the same stale-config guard. |
| `/basalt answer-now` | Sends `POST /v1/answer_now` on the active server (at `baseUrl`, the API listener) with the current Pi session id, ending the active reply's thinking so it continues to its answer in the same response. Requires an active Basalt model; reports refusals such as no running request or a reply already answering without echoing credentials. |

While `/basalt sleep` or `/basalt wake` is in flight, transient status feedback is shown and cleared in `finally`, including on refusals or failures.

### Server configuration

Tab completion and the interactive pickers offer only eligible servers for editing and removal.

| Command | Description |
|---|---|
| `/basalt add` | Interactive wizard (TUI only): prompts for name and URL, checks `/health` to detect `api_key: true/false`, prompts for API key (`$ENV_VAR`, `!command`, or literal), selects the API protocol, validates `/v1/models`, saves to the global `basalt.json` (`~/.pi/agent/basalt.json`, or `$PI_CODING_AGENT_DIR/basalt.json` when set), and registers the provider immediately. Server names use letters, digits, `.`, `_` or `-`. An existing name is refused instead of overwritten. |
| `/basalt edit [name]` | Interactive editor (TUI only) for an existing global server's URL, API key, API protocol, `maxTokensCap`, `includeUnloaded`, `includeVideoModality`, and `loadOnSelect`. On OMP, the `loadOnSelect` question is skipped because immediate selection loading is unavailable; the existing value is preserved. Project-only servers are refused: edit `.pi/basalt.json` or move the entry to the global `basalt.json` (`~/.pi/agent/basalt.json`, or `$PI_CODING_AGENT_DIR/basalt.json` when set). Pressing Enter keeps the current value (literal keys are never echoed). Enter `-` to clear the API key. |
| `/basalt remove [name]` | Removes the server from the global config and calls `pi.unregisterProvider(...)` after confirmation. Unknown names are reported as not found without prompting. Named removal requires a dialog-capable UI (TUI or RPC mode) for confirmation. Project-only servers and the `BASALT_URL` fallback are refused. Without a name, only global-config servers are offered. |

## Diagnostic output examples

`/basalt info <model>`:

```text
Qwen4-pi
  Provider    HOLODECK · http://127.0.0.1:8080
  Status      ● loaded
  Context     1M (1048576) · output 32K (32768)
  Modalities  text, img, vid (video off in Pi)
  Reasoning   xhigh · high · low · none (default: high)
  Parent      Qwen4
  Queue       running=1 · queued=0
```

`/basalt doctor`:

```text
Diagnostics
  Config
    Global config   ✓ found       /home/user/.pi/agent/basalt.json
    Project config  · not found   /home/user/Projects/example/.pi/basalt.json
    BASALT_URL      · absent

  Servers
    HOLODECK  global · enabled
      Credentials  apiKey literal (hidden)
      Health       ✓ ok · 1ms
      Models       7 models discovered · provider registered

  Runtime
    Node  v22.18.0  ✓ ok (requires >=22.18)
```
