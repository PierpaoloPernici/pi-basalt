<p align="center">
  <img src="https://raw.githubusercontent.com/PierpaoloPernici/pi-basalt/main/assets/pi-basalt-banner.png" alt="pi-basalt — Pi. Powered by Basalt." width="100%">
</p>

# pi-basalt

[![npm version](https://img.shields.io/npm/v/pi-basalt)](https://www.npmjs.com/package/pi-basalt)
[![CI](https://github.com/PierpaoloPernici/pi-basalt/actions/workflows/ci.yml/badge.svg)](https://github.com/PierpaoloPernici/pi-basalt/actions/workflows/ci.yml)
[![Node.js >= 22.18](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen)](https://nodejs.org/)
[![License: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-blue)](https://github.com/PierpaoloPernici/pi-basalt/blob/main/LICENSE)

A [**Pi**](https://pi.dev) coding agent extension that discovers, registers, and dynamically updates models served by one or more **Basalt** servers (local or remote with API key), eliminating manual edits to `models.json`.

By default, pi-basalt queries all enabled servers in parallel and waits for discovery to finish. It registers models from each server that responds successfully. A slow server can delay startup until its discovery timeout expires (`timeoutMs`, 5000 ms by default).

To limit the initial wait, run `PI_BASALT_STARTUP_MS=300 pi`. Use `0` to start discovery entirely in the background. Requests keep their normal timeouts and providers appear as servers respond. Leave this variable unset if you need a Basalt model at launch. Late providers may miss default model selection, session restore, `--model`, or `--list-models`.

---

## Installation

Install from npm (recommended — listed on [pi.dev/packages](https://pi.dev/packages/pi-basalt)):

```bash
pi install npm:pi-basalt
```

Or install directly from GitHub:

```bash
pi install git:github.com/PierpaoloPernici/pi-basalt
```

Pass `-l` / `--local` to install into the current project's `.pi/settings.json` instead of your global `~/.pi/agent/settings.json`.

Read the [changelog](https://github.com/PierpaoloPernici/pi-basalt/blob/main/CHANGELOG.md) for release notes. After an update, Pi shows new entries under **Extension Updates** on the next fresh launch. The first launch records the installed version silently.

## Quick Start

1. **Interactive setup inside Pi (recommended):**

   Run `/basalt add` to configure a server, detect whether it requires an API key, validate `/v1/models`, save `~/.pi/agent/basalt.json`, and register the provider immediately.

2. **Zero-config environment fallback:**

   ```bash
   BASALT_URL=http://127.0.0.1:8080 pi
   ```

   If no config file defines any servers, pi-basalt creates an in-memory server named `basalt` using `BASALT_URL` (and `BASALT_API_KEY` when set to a nonblank value).

Check the models you have available with `/basalt list`:

```text
[basalt] · 2 models
  ● qwen3-32b      256K/32K  text,img
  ○ llama-3.3-70b  128K/32K  text
```

Use `/basalt status` for the full operational view (endpoint, latency, protocol, GPU telemetry, reasoning efforts, adapters and failed models).

## Compatibility

- **Node.js**: `>= 22.18` (CI tests Node 22, 24 and 26). The extension has zero runtime dependencies and uses Node built-ins plus Node native TypeScript.
- **Pi**: `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` are optional peer dependencies declared as `*`; the current release is tested with Pi 1.12.

---

## Configuration

Servers are loaded from:

1. Global config: `~/.pi/agent/basalt.json` (saved by the extension with `0600` permissions).
2. Project-level override (optional): `.pi/basalt.json` (merged/overridden by server `name`).
3. Environment fallback: if no config file defines any servers and `BASALT_URL` is set, pi-basalt creates an in-memory server named `basalt`. It uses `BASALT_API_KEY` only when the variable contains a nonblank value. Otherwise, discovery runs without an API key.

Keep credentials in the global file. Project files may add anonymous servers and override settings such as token limits. Discovery rejects project entries that set `apiKey` or `headers`, change the URL of a global server with credentials, or shadow a global provider by changing whitespace around its name. Move any existing project credentials to the global file before upgrading.

A JSON Schema for `basalt.json` is published in [`schema/basalt.schema.json`](https://github.com/PierpaoloPernici/pi-basalt/blob/main/schema/basalt.schema.json) and shipped with the package. Add a `$schema` line to validate and autocomplete the file in editors with JSON Schema support. Security guidance and reporting are in [`SECURITY.md`](https://github.com/PierpaoloPernici/pi-basalt/blob/main/SECURITY.md).

Example global configuration with both a local and a remote server:

```json
{
  "$schema": "https://raw.githubusercontent.com/PierpaoloPernici/pi-basalt/main/schema/basalt.schema.json",
  "servers": [
    {
      "name": "basalt",
      "baseUrl": "http://127.0.0.1:8080",
      "api": "openai-completions",
      "includeUnloaded": true,
      "maxTokensCap": 32768,
      "timeoutMs": 5000,
      "loadOnSelect": "ask",
      "loadTimeoutMs": 300000
    },
    {
      "name": "basalt-gpu",
      "baseUrl": "https://gpu.example.com/basalt",
      "apiKey": "$BASALT_GPU_API_KEY",
      "api": "openai-completions",
      "headers": {
        "X-Custom-Header": "value"
      },
      "includeUnloaded": true,
      "includeVideoModality": false,
      "maxTokensCap": 65536,
      "timeoutMs": 8000,
      "modelOverrides": {
        "qwen3": {
          "maxTokens": 32768
        }
      }
    }
  ]
}
```

### Configuration Reference

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | required | Server name; also used as the Pi provider ID (trimmed). Must be unique within a file. |
| `baseUrl` | `string` | required (global) | Server base URL. Optional in project overrides. Trailing slashes and `/v1` are normalized. |
| `apiKey` | `string` | — | Literal key or secret reference (`$ENV_VAR`, `${ENV_VAR}`, `!command`). Global config only. |
| `api` | `string` | `"openai-completions"` | API protocol: `openai-completions`, `openai-responses`, or `anthropic-messages`. |
| `headers` | `object` | — | Extra request headers mapped to string values or secret references. Global config only. |
| `enabled` | `boolean` | `true` | Set to `false` to skip discovery and unregister the provider. |
| `includeUnloaded` | `boolean` | `true` | Include unloaded or sleeping models in discovery. |
| `includeVideoModality` | `boolean` | `false` | Include the `video` input modality in Pi when reported by the model. |
| `maxTokensCap` | `integer` | `32768` | Upper bound applied to each model's `maxTokens`. |
| `timeoutMs` | `integer` | `5000` | Per-request timeout for discovery and client requests in milliseconds. |
| `loadTimeoutMs` | `integer` | `300000` | Overall model load readiness deadline in milliseconds. |
| `loadOnSelect` | `string` | `"ask"` | Behavior when explicitly selecting an unloaded model: `ask`, `always`, or `lazy`. |
| `modelOverrides` | `object` | — | Per-model overrides keyed by model ID (`maxTokens`, `contextWindow`, `reasoning`, `name`). |

### API Key Handling

The `apiKey` field and the values of `headers` support:

- **`$ENV_VAR` or `${ENV_VAR}`**: reads the secret from the environment (recommended).
- **`!command`**: executes a shell command (e.g., `!cat ~/.basalt-key`) and keeps the trimmed output in memory only.
- **Literal string**: stored in `~/.pi/agent/basalt.json` with `0600` permissions.

Security and validation behavior:

- Resolved API keys and literal header values are never printed by `/basalt list` or included in error messages.
- HTTP redirects are never followed, so configured credentials are not forwarded to a redirect target.
- `!command` references resolve asynchronously and are cached briefly per environment, so readiness polling does not spawn a shell on every request.
- Trailing slashes and trailing `/v1` suffixes on `baseUrl` are normalized automatically; URLs with embedded credentials (`https://user:pass@host`), query parameters, or hash fragments are rejected.
- JSON responses are capped at 10 MiB and rejected when larger.
- When credentials are configured for a plain `http://` URL on a non-loopback host, `/basalt add` and `/basalt edit` warn before sending any validation request.
- Config files are validated on load, including `baseUrl`, duplicate server names, `maxTokensCap`, `timeoutMs`, `enabled`, and `modelOverrides`.

---

## Server connectivity

At startup and during `/basalt refresh`, pi-basalt distinguishes connection failures, timeouts, and authentication errors. If a server is unreachable, Pi shows a warning like this one.

```text
⬢ Basalt: HOLODECK is unreachable (127.0.0.1:8080). Run /basalt refresh when the server is back online.
```

For a timeout, check the server response time and the per-server `timeoutMs` setting. For an authentication error, check the API key and permissions.

Run `/basalt refresh` to retry. After a connection failure or timeout, the first successful refresh for the same server in the current session reports recovery.

```text
⬢ Basalt: HOLODECK is back online. 8 models available.
```

The count includes discovered models that may still need to load. Use `/basalt status` for their individual states.

## Selecting and loading models

In the Pi TUI, select an unloaded or sleeping model with `/model` or `/basalt use`. The default prompt offers **Load now** and **Load on first message**. Press Esc to keep the selection and defer loading. Cycling through models with Ctrl+P and restoring a session skip the prompt and do not initiate a load.

Set `loadOnSelect` per server in `basalt.json`.

| Value | On explicit selection |
| --- | --- |
| `ask` (default) | Ask in the TUI. Defer loading in noninteractive sessions. |
| `always` | Start loading in the background. |
| `lazy` | Wait for the first message. |

All extension notifications start with `⬢ Basalt:`, including warnings and errors. Pi shows a notification when loading starts, reports weight-loading progress from `/health` in place through the footer status line (`Loading "server/id"… 45%`, strictly increasing; throttled notifications are used only when no status line is available) and reports elapsed time when the model is ready. Failed loads include the cause when Basalt reports one, and unloading cancels any pending monitor. On basic terminals the marker falls back to `*`. Deferred loads are monitored after your first message; readiness polling backs off from 0.5s to 2s and a passive watch stops after a few idle polls instead of waiting out the full timeout. If readiness cannot be confirmed, check `/basalt refresh` before retrying.

Use `/basalt load` to preload a model without switching to it. Pi reports completion and refreshes the model list automatically. Adapters sharing a base model share one pending load. The default `loadTimeoutMs` is 300000 (five minutes). Set a positive integer in milliseconds to change it independently of the discovery timeout. A client timeout can leave the server loading the model.

## `/basalt` Commands

Tab completion (`getArgumentCompletions`) is wired for subcommands, server names (`refresh`, `status`, `edit`, `remove`), and status-sorted `server/model` targets (`use`, `load`, `unload`, `info`). Server suggestions for `edit` and `remove` only include servers those commands can modify (removal is limited to global-config entries; project-only servers are never suggested for editing).

Status icons used across lists, pickers, and completions: `●` loaded, `○` unloaded, `◐` loading/starting, `☾` asleep, `✕` failed. Interactive model pickers sort entries by relevance to the action (loaded first for `use`/`unload`; unloaded/asleep first for `load`).

| Command | Description |
|---|---|
| `/basalt` | The TUI menu shows the last known ready count and orders actions as models (**Browse models**, **Load model**, **Unload model**, **Refresh models**), monitoring (**Server status** with GPU metrics, **Ping servers**), configuration (**Manage servers**: add, edit and remove) and diagnostics (**Run doctor**) last. Outside the TUI the command prints the compact model catalog. |
| `/basalt list` | Compact model catalog: one header per server with its model count (`[HOLODECK] · 7 models`) and aligned rows with status icon (`●` loaded, `○` unloaded, `◐` loading/starting, `☾` asleep — colored in the TUI; failed models are excluded and shown only in `status`), model id, right-aligned context/output (`256K/32K`) and modalities (`text`, `img`, `vid`). The active model is marked with `▸ `. Long ids are truncated on narrow terminals. Stays fast: no network requests, no latency, reasoning or extras (use `status` for those). |
| `/basalt status [server]` | Full operational view: server URL, latency and protocol, GPU metrics from `/metrics` (10-cell usage bar with progressive color, `used/total GiB`, VRAM reserve, temperature, utilization — or `VRAM unavailable (<reason>)` when it fails), and aligned model columns with explicit status (`loaded`, `asleep`, `unloaded`, `starting`), modalities, compact reasoning efforts (`efforts=[xh·h·l·off]`), `parent`, `run`/`queue`, `parked` and skipped `failed` models. Pass `<server>` to render only that server and fetch only its metrics (disabled servers report that they are disabled instead of suggesting a refresh); the active model is marked with `▸ `. Narrow terminals truncate long ids and move reasoning/extras to an indented second line instead of wrapping: the available width subtracts the `⬢ Basalt:` notification prefix and a small margin, widths are measured in display columns (CJK and emoji count as two), unknown sync failures show `unknown error`, and two-line rows omit `no-reasoning`. |
| `/basalt ping` | Probes `/health` on every enabled configured server in parallel and reports latency and state (`ok`, `loading`, model name, or a short error such as `timeout`, `HTTP 401`, `network error`, `aborted`). |
| `/basalt doctor` | Read-only diagnostics in one report, grouped into indented `Config`, `Servers` and `Runtime` sections with aligned state symbols (`✓`, `·`, `✕`, `◐`) and per-server `Credentials`, `Health`, `Models` and optional `Warning` rows: global/project config presence and validity, `BASALT_URL` fallback, per-server origin and credential kind (`literal (hidden)`, env reference set/missing, `!command` not run), insecure plain-HTTP warnings, health probe (disabled servers skipped), discovered model count, provider registration, and Node version versus `>=22.18`. |
| `/basalt use [server/model]` | Switches the active session model via `pi.setModel` (or suggests `/model` if unavailable) and honors `loadOnSelect`. |
| `/basalt info <model>` | Shows full model details for `server/model` or a unique bare model id without opening the interactive menu, including failed models and their failure cause; the model id is the title and the remaining fields are aligned two-column rows (`Provider`, `Status`, `Context`, `Modalities`, `Reasoning`, optional `Parent`/`Queue`); ambiguous ids ask for `server/model`. |
| `/basalt refresh [server]` | Re-runs discovery on all servers, or only the named configured server, and hot-reloads providers and models in Pi. If discovery fails for a server, Pi removes its models until the next successful sync. |
| `/basalt add` | Interactive wizard (TUI only): prompts for name and URL, checks `/health` to detect `api_key: true/false`, prompts for API key (`$ENV_VAR`, `!command`, or literal), selects the API protocol, validates `/v1/models`, saves to `~/.pi/agent/basalt.json`, and registers the provider immediately. Server names use letters, digits, `.`, `_` or `-`; an existing name is refused instead of overwritten. |
| `/basalt edit [name]` | Interactive editor (TUI only) for an existing global server's URL, API key, API protocol, `maxTokensCap`, `includeUnloaded`, and `includeVideoModality`. Project-only servers are refused: edit `.pi/basalt.json` or move the entry to `~/.pi/agent/basalt.json`. Pressing Enter keeps the current value (literal keys are never echoed); enter `-` to clear the API key. |
| `/basalt remove [name]` | Removes the server from the global config and calls `pi.unregisterProvider(...)` after confirmation. Unknown names are reported as not found without prompting; project-only servers and the `BASALT_URL` fallback are refused. Without a name, only global-config servers are offered. |
| `/basalt load [server/model]` | Starts a background load and reports the elapsed time when ready. |
| `/basalt unload [server/model]` | Sends `POST /v1/unload` to the target server and refreshes its state only if the server is still enabled and configured with the same base URL; a server disabled, removed or reconfigured during the request has its stale state cleaned up instead of re-registered, while state and pending syncs already belonging to the new configuration are preserved. |

### Diagnostic output examples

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
    Global config   ✓ found       /home/pier/.pi/agent/basalt.json
    Project config  · not found   /home/pier/Projects/example/.pi/basalt.json
    BASALT_URL      · absent

  Servers
    HOLODECK  global · enabled
      Credentials  apiKey literal (hidden)
      Health       ✓ ok · 1ms
      Models       7 models discovered · provider registered

  Runtime
    Node  v22.18.0  ✓ ok (requires >=22.18)
```

---

## Capability Mapping

- **`contextWindow`**: read from `context_length` or `meta.n_ctx` (with a safe default fallback).
- **`maxTokens`**: derived from `contextWindow` and capped by `maxTokensCap` (default `32768`) or overridden via `modelOverrides`.
- **Modalities (`text`, `img`, `vid`)**: always includes `text` and adds `image` when reported by Basalt; when a model reports `video`, it is always shown in `/basalt list` and added to Pi's `input` array only when `includeVideoModality: true`.
- **Reasoning and `thinkingLevelMap`**: sets `reasoning: true` when `supported_efforts` contains at least one level other than `"none"` and maps Pi's thinking levels (`minimal`, `low`, `medium`, `high`, `xhigh`) strictly onto efforts supported by the model.
- **API protocols**: defaults to `openai-completions`; configurable per server to `openai-responses` or `anthropic-messages`.
- **Provider ID & display name in `/model`**: the server's configured `name` is used directly as the provider ID (e.g. `HOLODECK` → `[HOLODECK]`). Model names default to a compact summary such as `Basalt · 256K · img · think` (including `unloaded` / `asleep` / `starting` when not loaded), overridable via `modelOverrides.<id>.name`.
- **Statuses and adapters**: skips `failed` models (listing them briefly in `/basalt status` only; `/basalt list` shows just the available models), keeps adapters under their own `id` with `parent=<id>`, and hints to run `/basalt refresh` when any model is `starting`.

---

## Updating, Removing & Local Development

### Updating Pi and extensions

| What to update | Command |
| --- | --- |
| Pi and all installed packages | `pi update --all` |
| All installed packages, including pi-basalt | `pi update --extensions` |
| Only pi-basalt installed from npm | `pi update npm:pi-basalt` |
| Pi itself | `pi update` |

For a local clone, run `git pull` in the clone, then `/reload` in Pi. To test local edits, just run `/reload`.

### Removing pi-basalt

```bash
pi remove npm:pi-basalt
# or, if installed from GitHub:
pi remove git:github.com/PierpaoloPernici/pi-basalt
```

### Local development

```bash
pi install /path/to/pi-basalt
# or run without installing:
pi -e /path/to/pi-basalt/index.ts
```

---

## Tests & Contributing

```bash
npm ci
npm run typecheck
npm test
npm run test:coverage
npm run pack:check
```

Runs the unit test suite with `node --test` (zero external runtime dependencies, Node native TypeScript) and verifies that the package tarball contains the required files and no tests or local plan files. `npm ci` installs only the dev dependencies (`typescript` and `@types/node`) needed for `npm run typecheck`; tests need no install step. GitHub Actions runs typecheck, tests with coverage and the pack check on Node 22, 24 and 26. Node `>=22.18` is required.

See [`CONTRIBUTING.md`](https://github.com/PierpaoloPernici/pi-basalt/blob/main/CONTRIBUTING.md) for development guidelines and pull request checks.

---

## License

Licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](https://github.com/PierpaoloPernici/pi-basalt/blob/main/LICENSE) (`LicenseRef-MITNC-1.0`). See [the-shop/mitnc](https://github.com/the-shop/mitnc) for details.
