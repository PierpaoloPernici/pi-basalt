# Configuration

[Back to the README](../README.md) · [Commands](commands.md) · [Troubleshooting](troubleshooting.md)

pi-basalt loads server settings from these sources, in order:

1. Global configuration at `~/.pi/agent/basalt.json`, saved by the extension with `0600` permissions.
2. Optional project configuration at `.pi/basalt.json`. Project entries merge with or override global servers by `name`.
3. Environment fallback: when neither config file defines any servers and `BASALT_URL` is set, pi-basalt creates an in-memory server named `basalt`. `BASALT_API_KEY` is used only when it contains a nonblank value. Otherwise, discovery runs without an API key.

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
          "maxTokens": 32768
        }
      }
    }
  ]
}
```

## Configuration reference

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | required | Server name, also used as the Pi provider ID (trimmed). Must be unique within a file. |
| `baseUrl` | `string` | required globally | Server base URL. Optional in project overrides. Trailing slashes and `/v1` are normalized. |
| `webUrl` | `string` | `baseUrl` | Optional base URL of the Basalt web listener when the server runs with a separate `--web-port`. Model controls (`/v1/load`, `/v1/unload`, `/sleep`, `/wake`) are sent here, while discovery, `/metrics` and inference stay on `baseUrl`. Accepts the same URL rules as `baseUrl`; project overrides cannot change it for an authenticated server. |
| `apiKey` | `string` | — | Literal key or secret reference (`$ENV_VAR`, `${ENV_VAR}`, `!command`). Global config only. |
| `api` | `string` | `"openai-completions"` | API protocol: `openai-completions`, `openai-responses`, or `anthropic-messages`. |
| `headers` | `object` | — | Extra request headers mapped to string values or secret references. Global config only. |
| `enabled` | `boolean` | `true` | Set to `false` to skip discovery and unregister the provider. |
| `includeUnloaded` | `boolean` | `true` | Include unloaded or sleeping models in discovery. |
| `includeVideoModality` | `boolean` | `false` | Include the `video` input modality in Pi when reported by the model. |
| `maxTokensCap` | `integer` | `32768` | Upper bound applied to each model's `maxTokens`. |
| `timeoutMs` | `integer` | `5000` / `30000` / `15000` | Per-request timeout in milliseconds. When omitted, defaults to `5000` ms for discovery (`/v1/models`) and `/metrics`, `30000` ms for `/v1/load`, `/sleep` and `/wake`, and `15000` ms for `/v1/unload`. Setting `timeoutMs` overrides all per-request timeouts. |
| `loadTimeoutMs` | `integer` | `300000` | Overall model load readiness deadline, in milliseconds. |
| `loadOnSelect` | `string` | `"ask"` | Behavior when explicitly selecting an unloaded model: `ask`, `always`, or `lazy`. |
| `modelOverrides` | `object` | — | Per-model overrides keyed by model ID (`maxTokens`, `contextWindow`, `reasoning`, `name`). |

## API key handling

The `apiKey` field and values in `headers` support three forms:

- **`$ENV_VAR` or `${ENV_VAR}`** reads the secret from the environment (recommended).
- **`!command`** executes a shell command, such as `!cat ~/.basalt-key`, and keeps its trimmed output in memory only.
- **Literal string** is stored in `~/.pi/agent/basalt.json` with `0600` permissions.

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
- **Reasoning and `thinkingLevelMap`** use the model’s `supported_efforts`. Standard Pi levels (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`) appear only when advertised. `off` is available on reasoning models when Basalt reports `none` (or `off`). If a model lists only custom reasoning efforts, Pi exposes the first one as `high`.
- **API protocols** default to `openai-completions`. Configure `openai-responses` or `anthropic-messages` per server.
- **Provider ID and display name in `/model`** use the configured server `name` directly as the provider ID (for example, `HOLODECK` becomes `[HOLODECK]`). Model names lead with the state icon/label and then a compact summary, for example `● Basalt · 256K · img · think`, `☾ asleep · Basalt · 256K · img · think`, or `○ unloaded · Basalt · 256K · img · think`; Pi's `/model` list orders ready models first, then loading/starting, asleep and unloaded. Set `modelOverrides.<id>.name` to override the display name.
- **Statuses and adapters** — Failed models are excluded from `/basalt list`. Inspect them with `/basalt status` or `/basalt info <model>`. Adapters retain their own ID and reference the base model with `parent=<id>`. Run `/basalt refresh` to check a model marked `starting`.

## Startup discovery

By default, pi-basalt queries up to four enabled servers at a time and waits for discovery to finish. It registers models from each server that responds successfully. A slow server can delay startup until its discovery timeout expires (`timeoutMs`, 5000 ms by default).

Set `PI_BASALT_STARTUP_MS` to limit how long Pi waits for initial discovery:

```bash
PI_BASALT_STARTUP_MS=300 pi
```

Use `0` to start discovery entirely in the background. Requests keep their normal timeouts, and providers appear as servers respond. Leave the variable unset if a Basalt model must be available at launch. Late providers may miss default model selection, session restore, `--model`, or `--list-models`.
