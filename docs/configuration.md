# Configuration

[Back to the README](../README.md) · [Commands](commands.md) · [Troubleshooting](troubleshooting.md)

pi-basalt loads server settings from these sources, in order:

1. Global configuration in the host's agent directory: `~/.pi/agent/basalt.json` on Pi (or `$PI_CODING_AGENT_DIR/basalt.json` when set), and the OMP agent directory on OMP. Leading `~` is expanded, and the file is saved with `0600` permissions.
2. Optional project configuration at `.pi/basalt.json` on Pi or `.omp/basalt.json` on OMP. Project entries merge with or override global servers by `name`.
3. Environment fallback: when neither config file defines any servers and `BASALT_URL` is set, pi-basalt creates an in-memory server named `basalt`. `BASALT_API_KEY` is used only when it contains a nonblank value. Otherwise, discovery runs without an API key.

There is no cross-host fallback: Pi reads and writes only Pi paths, and OMP reads and writes only OMP paths.

## Host and directory resolution

The host is detected once from the extension API. On OMP, the global agent directory is resolved in this order:

1. `OMP_PROFILE` selects `<home config root>/profiles/<name>/agent` (by default `~/.omp/profiles/<name>/agent`); the legacy `PI_PROFILE` variable is used only when `OMP_PROFILE` is unset. An explicitly empty `OMP_PROFILE` selects the default profile.
2. Otherwise, a non-empty `PI_CODING_AGENT_DIR` is used as the full agent directory.
3. Otherwise, the default is `~/<PI_CONFIG_DIR || ".omp">/agent`.

`PI_CONFIG_DIR` changes OMP's home config folder name. Project configuration always remains `<cwd>/.omp/basalt.json` on OMP; it does not become `.pi`. On Pi, `PI_CODING_AGENT_DIR` or `~/.pi/agent` is used, and the project file remains `<cwd>/.pi/basalt.json`.

Keep credentials in the global file. Project files may add anonymous servers and override settings such as token limits. Discovery rejects project entries that set `apiKey` or `headers`, change the URL of a global server with credentials, or shadow a global provider by changing whitespace around its name. Move any existing project credentials to the global file before upgrading.

A JSON Schema for `basalt.json` is published in [`schema/basalt.schema.json`](../schema/basalt.schema.json) and shipped with the package. Add a `$schema` line to validate and autocomplete the file in editors with JSON Schema support. See [`SECURITY.md`](../SECURITY.md) for security guidance and reporting details.

Example global configuration with a local and a remote server:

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
          "maxTokens": 32768,
          "reasoningBudget": {
            "low": 512,
            "high": 8192
          }
        }
      }
    }
  ]
}
```

## Configuration reference

Top-level fields in `basalt.json`:

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `servers` | `array` | required | List of configured Basalt servers. |
| `startupBudgetMs` | `integer` | `300` | Maximum wait in milliseconds (`0`–`2147483647`) for servers without a usable cache. Set to `0` to skip the network wait. Overridden by `PI_BASALT_STARTUP_MS`. |

Per-server fields inside `servers[]`:

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | required | Server name, also used as the Pi provider ID (trimmed). Must be unique within a file. |
| `baseUrl` | `string` | required globally | Server base URL. Optional in project overrides. Trailing slashes and `/v1` are normalized. |
| `webUrl` | `string` | `baseUrl` | Optional base URL of the Basalt web listener when the server runs with a separate `--web-port`. Model controls (`/v1/load`, `/v1/unload`, `/sleep`, `/wake`) are sent here, while discovery, `/metrics` and inference stay on `baseUrl`. Accepts the same URL rules as `baseUrl`; project overrides cannot change it for an authenticated server. |
| `apiKey` | `string` | — | Literal key or secret reference (`$ENV_VAR`, `${ENV_VAR}`, `!command`). Global config only. |
| `api` | `string` | `"openai-completions"` | API protocol: `openai-completions`, `openai-responses`, or `anthropic-messages`. |
| `headers` | `object` | — | Extra request headers mapped to string values or secret references. Global config only. An `x-session-conversations: 1` header is added automatically for Pi and OMP inference requests unless this object provides one (case-insensitive); set it to `0` to opt out. |
| `enabled` | `boolean` | `true` | Set to `false` to skip discovery and unregister the provider. Toggle it quickly from `/basalt` → **Manage servers** → **Enable/Disable server**; a project entry that sets `enabled` takes precedence and is edited in the project file. |
| `includeUnloaded` | `boolean` | `true` | Include unloaded or sleeping models in discovery. |
| `includeVideoModality` | `boolean` | `false` | Include the `video` input modality in Pi when reported by the model. |
| `maxTokensCap` | `integer` | `32768` | Upper bound applied to each model's `maxTokens`. |
| `timeoutMs` | `integer` | `5000` / `30000` / `15000` | Per-request timeout in milliseconds. When omitted, defaults to `5000` ms for discovery (`/v1/models`) and `/metrics`, `30000` ms for `/v1/load`, `/sleep` and `/wake`, and `15000` ms for `/v1/unload`. Setting `timeoutMs` overrides all per-request timeouts. |
| `loadTimeoutMs` | `integer` | `300000` | Overall model load readiness deadline, in milliseconds. |
| `loadOnSelect` | `string` | `"ask"` | Behavior when explicitly selecting an unloaded model: `ask`, `always`, or `lazy`. Editable from `/basalt edit`. Immediate `ask`/`always` handling is not available on OMP; first-message watching and explicit `/basalt load` remain available. |
| `modelOverrides` | `object` | — | Per-model overrides keyed by model ID (`maxTokens`, `contextWindow`, `reasoning`, `name`, `reasoningBudget`). |

## API key handling

The `apiKey` field and values in `headers` support three forms:

- **`$ENV_VAR` or `${ENV_VAR}`** reads the secret from the environment (recommended).
- **`!command`** executes a shell command, such as `!cat ~/.basalt-key`, and keeps its trimmed output in memory only.
- **Literal string** is stored in the host agent's global `basalt.json` (Pi: `~/.pi/agent/basalt.json` or `$PI_CODING_AGENT_DIR/basalt.json`; OMP: the resolved OMP agent directory) with `0600` permissions.

Resolved API keys and literal header values are never printed by `/basalt list` or included in error messages. HTTP redirects are never followed, so configured credentials are not forwarded to a redirect target. Command references resolve asynchronously and are cached briefly per environment, so readiness polling does not spawn a shell for every request.

Trailing slashes and trailing `/v1` suffixes on `baseUrl` and `webUrl` are normalized automatically. URLs with embedded credentials (`https://user:pass@host`), query parameters, or hash fragments are rejected. JSON responses are capped at 10 MiB and rejected when larger. When credentials are configured for a plain `http://` URL on a non-loopback host, `/basalt add` and `/basalt edit` warn before sending any validation request; `/basalt doctor` flags both `baseUrl` and `webUrl` when either is insecure remote HTTP. Config files are validated on load, including `baseUrl`, `webUrl`, duplicate server names, `maxTokensCap`, `timeoutMs`, `enabled`, and `modelOverrides`.

### Split API and web listeners (`--web-port`)

When Basalt runs with `--web-port`, the client APIs (`/v1/*`, Anthropic, Kobold, `/metrics`) listen on `--port` while the model controls (`/v1/load`, `/v1/unload`, `/sleep`, `/wake`, ...) listen on the web port; `/health` answers on both. Set `baseUrl` to the API listener and `webUrl` to the web listener so discovery and inference use the API and load/unload/sleep/wake use the web port:

```json
{
  "servers": [
    {
      "name": "basalt",
      "baseUrl": "http://127.0.0.1:8080",
      "webUrl": "http://127.0.0.1:8081"
    }
  ]
}
```

Omit `webUrl` when a single port serves everything; model controls then use `baseUrl` as before.

## Capability mapping

- **`contextWindow`** is read from `context_length` or `meta.n_ctx`, with a safe default fallback.
- **`maxTokens`** is derived from `contextWindow` and capped by `maxTokensCap` (default `32768`), or set by `modelOverrides`.
- **Modalities (`text`, `img`, `vid`)** always include `text`. The `image` modality is added when reported by Basalt. A reported `video` modality always appears in `/basalt list`, and is added to Pi's `input` array only when `includeVideoModality: true`.
- **Reasoning and thinking metadata** use the model’s `supported_efforts`. On Pi, `thinkingLevelMap` exposes standard levels (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`) only when advertised; `off` is available when Basalt reports `none` (or `off`), and a model with only custom efforts exposes its first one as `high`. On OMP, the same advertised levels are emitted as top-level `thinking.efforts` and `thinking.effortMap`, with the same custom-effort fallback. OMP does not use Pi's `thinkingLevelMap` field.
- **Thinking budget (`reasoningBudget`)** — on Pi, `modelOverrides.<id>.reasoningBudget` maps Pi thinking levels (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`) to positive token budgets, sent as Basalt's `reasoning_budget_tokens` on `openai-completions` and `openai-responses`. Levels not listed keep Basalt's server budget and answer room. On `anthropic-messages`, Pi already sends `thinking.budget_tokens` from its own thinking budgets; per-model `reasoningBudget` overrides are not applied there. `reasoning_wrap_up` is a response-only usage field and is not configurable. **OMP does not map `reasoningBudget` to `thinking.effortBudgets`; this setting is Pi-only.**
- **API protocols** default to `openai-completions`. Configure `openai-responses` or `anthropic-messages` per server.
- **Session affinity** — Pi sends its stable session id to Basalt on inference requests (`x-session-affinity` on `openai-completions`/`anthropic-messages`, `session-id` on `openai-responses`). Pi and OMP inference requests include the static `x-session-conversations: 1` header unless overridden in `headers`. OMP omits Pi's `sendSessionAffinityHeaders` compatibility flag and uses its own session-header handling; the static header does not affect discovery or management calls.
- **Provider ID and display name in `/model`** use the configured server `name` directly as the provider ID (for example, `HOLODECK` becomes `[HOLODECK]`). Model names lead with the state icon/label and then a compact summary, for example `● Basalt · 256K · img · think`, `☾ asleep · Basalt · 256K · img · think`, or `○ unloaded · Basalt · 256K · img · think`; on OMP the name is the state icon/label plus the model ID (`● Qwen4-pi`, `☾ asleep · Qwen4-pi`, `○ unloaded · Qwen4-pi`, `◐ loading · Qwen4-pi`) with no context or capability summary, because OMP shows only the name in its footer and model rows and renders context, cost and capabilities itself; OMP never refreshes the name it registered, so the extension updates the active model's name in place when the state changes. States also stay available in `/basalt list` and `/basalt status`. Pi's `/model` list orders ready models first, then loading/starting, asleep and unloaded. Set `modelOverrides.<id>.name` to override the display name.
- **Statuses and adapters** — Failed models are excluded from `/basalt list`. Inspect them with `/basalt status` or `/basalt info <model>`. Adapters retain their own ID and reference the base model with `parent=<id>`. Run `/basalt refresh` to check a model marked `starting`.

## Compaction thresholds per model

Pi compacts the conversation when the context exceeds its threshold, and exposes per-model thresholds in its own settings file (global `~/.pi/agent/settings.json` or project `<project>/.pi/settings.json`, merged with project values taking precedence). No `basalt.json` field is needed: key the override by the exact Pi model identity `<server-name>/<model-id>`, using the configured Basalt server name as the provider ID.

```json
{
  "compaction": {
    "modelOverrides": {
      "basalt/qwen3-32b": {
        "reserveTokens": 32768,
        "keepRecentTokens": 20000
      }
    }
  }
}
```

| Key | Default | Description |
| --- | --- | --- |
| `compaction.reserveTokens` | `16384` | Free context tokens below which automatic compaction starts (`contextTokens > contextWindow - reserveTokens`). Larger values compact earlier. |
| `compaction.keepRecentTokens` | `20000` | Recent tokens kept verbatim instead of summarized. |
| `compaction.enabled` | `true` | Global switch for automatic compaction (not per model). |

Each value resolves independently from `compaction.modelOverrides["<provider>/<id>"]`, then the ordinary `compaction` setting, then the built-in default. `reserveTokens` and `keepRecentTokens` must be non-negative safe integers.

Compaction summaries run on the active model with the current session thinking level, so `modelOverrides.<id>.reasoningBudget` already applies to those summary requests. Giving summaries a different reasoning level or model would require a custom `session_before_compact` extension and is not provided by pi-basalt.

## Startup discovery

Pi registers models from the local cache immediately and checks up to four enabled servers at a time in the background. Models marked `? cached` can be selected before the server responds. Their availability and capabilities may have changed. A successful response replaces the provisional models. If discovery fails, Pi removes the provisional provider for this session and reports the error. Run `/basalt refresh` to retry.

For servers without a usable cache, startup waits up to **300 ms** total. Requests continue in the background with their normal timeouts. Models discovered later may miss default model selection, session restore, `--model`, or `--list-models`.

Successful discovery saves model IDs and capabilities under the host agent's `basalt-cache/` directory (Pi: `~/.pi/agent/basalt-cache/` or `$PI_CODING_AGENT_DIR/basalt-cache/`; OMP: the resolved OMP agent directory) with file mode `0600`. Entries expire after 24 hours and are ignored when the server endpoint, credential configuration or model settings change. Changing the value behind an unchanged credential reference does not invalidate the cache. You can delete this directory to clear all entries.

To customize this per machine, set the top-level `startupBudgetMs` field in the global `basalt.json` (the host agent's `basalt.json`) or the host project's `.pi/basalt.json` (Pi) / `.omp/basalt.json` (OMP):

```json
{
  "startupBudgetMs": 0,
  "servers": [
    {
      "name": "basalt",
      "baseUrl": "http://127.0.0.1:8080"
    }
  ]
}
```

You can also override `startupBudgetMs` per invocation with `PI_BASALT_STARTUP_MS`:

```bash
PI_BASALT_STARTUP_MS=100 pi     # wait up to 100 ms
PI_BASALT_STARTUP_MS=0 pi       # skip the network wait
PI_BASALT_STARTUP_MS=full pi    # wait for full discovery ("infinite" also accepted)
```

Use `PI_BASALT_STARTUP_MS=full` to bypass cached models and wait for fresh results from every server. Invalid `PI_BASALT_STARTUP_MS` values are ignored and fall back to `startupBudgetMs` or the `300` ms default.
