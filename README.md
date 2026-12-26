<p align="center">
  <img src="assets/pi-basalt-banner.png" alt="pi-basalt — Pi. Powered by Basalt." width="100%">
</p>

A **Pi** coding agent extension that discovers, registers, and dynamically updates models served by one or more **Basalt** servers (local or remote with API key), eliminating manual edits to `models.json`.

At startup, pi-basalt queries all enabled servers in parallel and waits for discovery to finish. It registers models from each server that responds successfully. A slow server can delay startup until its discovery timeout expires (`timeoutMs`, 5000 ms by default).

---

## Installation & Updates

Install from npm (recommended — listed on [pi.dev/packages](https://pi.dev/packages/pi-basalt)):

```bash
pi install npm:pi-basalt
```

Or install directly from GitHub:

```bash
pi install git:github.com/PierpaoloPernici/pi-basalt
```

Pass `-l` / `--local` to install into the current project's `.pi/settings.json` instead of your global `~/.pi/agent/settings.json`.

Read the [changelog](CHANGELOG.md) for release notes. After an update, Pi shows new entries under **Extension Updates** on the next fresh launch. The first launch records the installed version silently.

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

A JSON Schema for `basalt.json` is published in [`schema/basalt.schema.json`](schema/basalt.schema.json) and shipped with the package. Add a `$schema` line to validate and autocomplete the file in editors with JSON Schema support. Security guidance and reporting are in [`SECURITY.md`](SECURITY.md).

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

### API Key Handling

The `apiKey` field and the values of `headers` support:

- **`$ENV_VAR` or `${ENV_VAR}`**: reads the secret from the environment (recommended).
- **`!command`**: executes a shell command (e.g., `!cat ~/.basalt-key`) and keeps the trimmed output in memory only.
- **Literal string**: stored in `~/.pi/agent/basalt.json` with `0600` permissions.

Resolved API keys and literal header values are never printed by `/basalt list` or included in error messages. HTTP redirects are never followed, so configured credentials are not forwarded to a redirect target. `!command` references resolve asynchronously and are cached for a short time per environment, so readiness polling does not spawn a shell on every request. Trailing slashes and trailing `/v1` suffixes on `baseUrl` are normalized automatically; URLs that embed credentials (`https://user:pass@host`), query parameters or hash fragments are rejected. JSON responses are capped at 10 MiB and rejected when larger. When credentials are configured for a plain `http://` URL on a non-loopback host, `/basalt add` and `/basalt edit` show a warning recommending HTTPS. Config files are validated on load, including `baseUrl`, duplicate server names, `maxTokensCap`, `timeoutMs`, `enabled` and `modelOverrides`.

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

The count includes discovered models that may still need to load. Use `/basalt list` to check their individual states.

## Selecting and loading models

In the Pi TUI, select an unloaded or sleeping model with `/model` or `/basalt use`. The default prompt offers **Load now** and **Load on first message**. Press Esc to keep the selection and defer loading. Cycling through models with Ctrl+P and restoring a session skip the prompt and do not initiate a load.

Set `loadOnSelect` per server in `basalt.json`.

| Value | On explicit selection |
| --- | --- |
| `ask` (default) | Ask in the TUI. Defer loading in noninteractive sessions. |
| `always` | Start loading in the background. |
| `lazy` | Wait for the first message. |

All extension notifications start with `⬢ Basalt:`, including warnings and errors. Pi shows a notification when loading starts and reports elapsed time when the model is ready. On basic terminals the marker falls back to `*`. Deferred loads are monitored after your first message; readiness polling backs off from 0.5s to 2s and a passive watch stops after a few idle polls instead of waiting out the full timeout. If readiness cannot be confirmed, check `/basalt refresh` before retrying.

Use `/basalt load` to preload a model without switching to it. Pi reports completion and refreshes the model list automatically. Adapters sharing a base model share one pending load. The default `loadTimeoutMs` is 300000 (five minutes). Set a positive integer in milliseconds to change it independently of the discovery timeout. A client timeout can leave the server loading the model.

## `/basalt` Commands

Tab completion (`getArgumentCompletions`) is wired for subcommands, server names (`edit`, `remove`), and status-sorted `server/model` targets (`use`, `load`, `unload`).

Status icons used across lists, pickers, and completions: `●` loaded, `○` unloaded, `◐` loading/starting, `☾` asleep, `✕` failed. Interactive model pickers sort entries by relevance to the action (loaded first for `use`/`unload`; unloaded/asleep first for `load`).

| Command | Description |
|---|---|
| `/basalt` | The TUI menu shows the last known ready count. **Browse models** marks the current selection and offers use, load, unload and inspection. **Server status** prints details. **Refresh models** updates discovery. **Manage servers** groups add, edit and remove. Outside the TUI the command lists servers and models. |
| `/basalt list` (alias `status`) | Shows each server's status (`ok`/`error`), URL, latency, API protocol, and models with status icons (`●`, `○`, `◐`, `☾`, `✕`), compact context/output sizes (e.g., `256K/32K`), modalities (`text`, `img`, `vid`), reasoning efforts, `parent` (adapter), `run`/`queue`, and skipped `failed` models. |
| `/basalt use [server/model]` | Switches the active session model via `pi.setModel` (or suggests `/model` if unavailable) and honors `loadOnSelect`. |
| `/basalt refresh` | Re-runs discovery on all servers and hot-reloads providers and models in Pi. If discovery fails for a server, Pi removes its models until the next successful sync. |
| `/basalt add` | Interactive wizard (TUI only): prompts for name and URL, checks `/health` to detect `api_key: true/false`, prompts for API key (`$ENV_VAR`, `!command`, or literal), selects the API protocol, validates `/v1/models`, saves to `~/.pi/agent/basalt.json`, and registers the provider immediately. Server names use letters, digits, `.`, `_` or `-`; an existing name is refused instead of overwritten. |
| `/basalt edit [name]` | Interactive editor (TUI only) for an existing global server's URL, API key, API protocol, `maxTokensCap`, `includeUnloaded`, and `includeVideoModality`. Project-only servers are refused: edit `.pi/basalt.json` or move the entry to `~/.pi/agent/basalt.json`. Pressing Enter keeps the current value (literal keys are never echoed); enter `-` to clear the API key. |
| `/basalt remove [name]` | Prompts for confirmation, removes the server from the global config, and calls `pi.unregisterProvider(...)`. Project-only servers and the `BASALT_URL` fallback are refused. |
| `/basalt load [server/model]` | Starts a background load and reports the elapsed time when ready. |
| `/basalt unload [server/model]` | Sends `POST /v1/unload` to the target server and refreshes its state. |

---

## Capability Mapping

- **`contextWindow`**: read from `context_length` or `meta.n_ctx` (with a safe default fallback).
- **`maxTokens`**: derived from `contextWindow` and capped by `maxTokensCap` (default `32768`) or overridden via `modelOverrides`.
- **Modalities (`text`, `img`, `vid`)**: always includes `text` and adds `image` when reported by Basalt; when a model reports `video`, it is always shown in `/basalt list` and added to Pi's `input` array only when `includeVideoModality: true`.
- **Reasoning and `thinkingLevelMap`**: sets `reasoning: true` when `supported_efforts` contains at least one level other than `"none"` and maps Pi's thinking levels (`minimal`, `low`, `medium`, `high`, `xhigh`) strictly onto efforts supported by the model.
- **API protocols**: defaults to `openai-completions`; configurable per server to `openai-responses` or `anthropic-messages`.
- **Provider ID & display name in `/model`**: the server's configured `name` is used directly as the provider ID (e.g. `HOLODECK` → `[HOLODECK]`). Model names default to a compact summary such as `Basalt · 256K · img · think` (including `unloaded` / `asleep` / `starting` when not loaded), overridable via `modelOverrides.<id>.name`.
- **Statuses and adapters**: skips `failed` models (listing them briefly in `/basalt list`), keeps adapters under their own `id` with `parent=<id>`, and hints to run `/basalt refresh` when any model is `starting`.

---

## Tests

```bash
npm ci
npm run typecheck
npm test
npm run test:coverage
npm run pack:check
```

Runs the unit test suite with `node --test` (zero external runtime dependencies, Node native TypeScript) and verifies that the package tarball contains the required files and no tests or local plan files. `npm ci` installs only the dev dependencies (`typescript` and `@types/node`) needed for `npm run typecheck`; tests need no install step. GitHub Actions runs typecheck, tests with coverage and the pack check on Node 22, 24 and 26. Node `>=22.18` is required.

---

## License

Licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) (`LicenseRef-MITNC-1.0`). See [the-shop/mitnc](https://github.com/the-shop/mitnc) for details.
