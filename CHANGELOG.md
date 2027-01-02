# Changelog

## [Unreleased]

## [0.10.0] - 2027-01-02

_Basalt SDK, Faster Discovery & Safer Caching_

### Changed

- **Adopted `basalt-typescript-sdk` for protocol transport, discovery, controls and snapshot caching**: replaced the internal HTTP transport, response decoders, and disk cache serializer with `basalt-typescript-sdk` while preserving Pi and oh-my-pi configuration schemas, secret references (`$ENV_VAR`, `!command`), slash commands, TUI layout, footer behavior, and startup budgets.
- **Faster multi-server startup discovery**: credentials are resolved in parallel so a slow `!command` secret does not block other servers, and uncached servers claim initial discovery slots ahead of cached ones.
- **Stricter canonical protocol handling**: health checks, metrics, status (including VRAM reserve and GPU readings from `/v1/status`), normalized model metadata, and control requests (`load`/`unload`, `sleep`/`wake`, `answer-now`) follow the SDK's validated shapes and explicit target contracts. Explicit `Authorization` headers continue to take precedence over `apiKey`, and cross-origin `webUrl` listeners receive explicit `webAuth`/`webHeaders` instead of implicit credential inheritance.
- **Safer error and mutation handling**: errors map from the SDK taxonomy with opt-in sanitized/redacted `onErrorDetail` diagnostics; mutating requests that lose confirmation surface `outcome: "unknown"` with no automatic retries; incomplete discovery snapshots preserve unconfirmed previously known models while complete empty lists clear them.
- **Async snapshot cache with stale-write protection**: disk caching uses the SDK's snapshot cache over an atomic private (`0700`/`0600`) filesystem store with an opaque hashed namespace. Provisional cache reads run asynchronously within `startupBudgetMs` and never overwrite fresher live discovery results.
- **Progress messages during explicit loads**: explicit loads opt into sanitized SDK progress messages from `/health` and use `waitForModel` (with fallback to list polling when an adapter or alias requires it).
- **Host request helpers from the SDK**: session affinity headers, per-level reasoning budgets, and OpenAI/Anthropic compatibility flags now come from `basalt-typescript-sdk` 0.1.3 instead of local copies in the mapper.

## [0.9.0] - 2027-01-01

_Welcome OMP!_

### Added

- **oh-my-pi (OMP) compatibility**: detect the host from the extension API, use OMP-native agent/project config and cache paths, emit OMP thinking metadata, and declare both Pi and OMP package entry points.
- **OMP model names carry the state and model ID**: OMP shows the model name in its footer and model rows and renders context, cost and capabilities itself, so OMP models are named `● Qwen4-pi`, `☾ asleep · Qwen4-pi`, `○ unloaded · Qwen4-pi` or `◐ loading · Qwen4-pi` (no capability summary). Configured `modelOverrides.<id>.name` values are kept during refreshes; non-overridden cached rows still register `? cached · <id>` until discovery settles. Because OMP never refreshes the name it registered, the active model's name is updated in place on selection and on load transitions, so the footer never shows a stale state. Pi keeps its `● Basalt · … · img · think` names.

### Changed

- **OMP limitations are explicit**: immediate `loadOnSelect` handling is unavailable on OMP, while explicit load controls and first-message watching remain available. `reasoningBudget` remains a Pi-only mapping and is not converted to OMP thinking budgets.
- **OMP edit wizard**: `/basalt edit` skips the `loadOnSelect` question on oh-my-pi because immediate selection loading is unavailable there; the server's existing value is preserved.
- **README on OMP**: update and removal instructions cover oh-my-pi alongside Pi, and the quick start names the OMP agent directory and first-message loading behaviour.

### Fixed

- **OMP startup and completion resilience**: invalid profile environment values now fall back safely, explicit config paths avoid unnecessary resolution, and command handlers preserve the active session cwd.
- **OMP command propagation**: full refreshes and failed-model details now honor the resolved host and cwd options.
- **Project config follows the session cwd**: when OMP reports a different session directory, project configuration and provider discovery are reloaded for that directory, including repeated changes and invalid-config warnings. Previous-project providers and runtime state are cleaned when the new config is invalid, and previous discovery and lifecycle jobs are aborted on every cwd change.
- **OMP model names track hidden states**: with `includeUnloaded: false`, active model names now follow unloaded and asleep rows while list/status/info output, registered provider models, and the model cache continue to exclude those models.

## [0.8.0] - 2027-01-01

_Session Affinity, Thinking Budgets & Answer Now_

### Added

- **Session affinity & KV cache pinning**: Pi inference requests now send Basalt session affinity headers (`x-session-affinity` on `openai-completions` and `anthropic-messages`; `openai-responses` already sends `session-id`) and include `x-session-conversations: 1` by default (overridable case-insensitively via `headers`, e.g. `"0"` to opt out). Conversations stay pinned to their own Basalt slot with `--max-running > 1`, preserving KV prefixes and pinned session dates on supporting dialects.
- **Per-model thinking budgets (`reasoningBudget`)**: `modelOverrides.<id>.reasoningBudget` maps Pi thinking levels (`minimal`–`max`) to positive token counts (validated in `schema/basalt.schema.json`), forwarded as Basalt's `reasoning_budget_tokens` on `openai-completions` and `openai-responses`. Unlisted levels keep Basalt's server budget/answer room; `anthropic-messages` continues using Pi's `thinking.budget_tokens`.
- **`/basalt answer-now`**: sends `POST /v1/answer_now` to the active Basalt server (`baseUrl`) with the current Pi session ID, ending the running reply's thinking so it answers immediately. Refusals and errors are reported without echoing credentials.
- **Enable/Disable server in TUI**: added **Enable/Disable server** under `/basalt` → **Manage servers**. Disabling saves `enabled: false`, cancels active load monitors, unregisters the provider and clears runtime state; enabling saves `enabled: true`, honors project overrides, warns on plain-HTTP credentials and syncs immediately. Project-controlled `enabled` entries and invalid/unreadable project configs are reported clearly before writing.
- **Edit `loadOnSelect` from `/basalt edit`**: the TUI wizard now lets you select `ask`, `always`, or `lazy` with descriptive labels.
- **`PI_CODING_AGENT_DIR` support**: global `basalt.json` and the model cache directory respect `PI_CODING_AGENT_DIR` (with `~` expansion and `~/.pi/agent` fallback), and error and guidance messages show the resolved global path.
- **Per-model compaction docs**: documented Pi's native `compaction.modelOverrides` (`reserveTokens`, `keepRecentTokens`) keyed by `<server-name>/<model-id>`, including how summary requests inherit `reasoningBudget`.

### Changed

- **Centralized TUI mode detection (`isTui` / `isNonTui`)**: interactive commands now also reject or bypass prompts when `ctx.hasUI === false` (including `/basalt remove <name>` before confirmation), UI mode falls back to `ctx.ui.mode` when `ctx.mode` is unset, and color-depth checks guard `process.stdout.getColorDepth`.

## [0.7.0] - 2026-12-30

_Faster Startup & Background Model Discovery_

### Added

- Restore model catalogs from a private local cache for up to 24 hours, label provisional models as `? cached` and refresh them in the background. `/basalt remove` also deletes the server’s cached catalog.
- Add top-level `startupBudgetMs` setting in `basalt.json` (and `schema/basalt.schema.json`) to configure how long Pi waits for servers without cached models, overridable via `PI_BASALT_STARTUP_MS` (including `full`/`infinite` to wait for completion).

### Changed

- Skip the network wait for cached servers and limit the default startup wait for all other servers to `300` ms, cutting startup from ~5000 ms to ~300 ms on an unreachable server and ~1 ms with a cached catalog.
- Extend the passive readiness idle grace period to 30 seconds before warning, and keep passive observation active while Basalt reports `loading` or `starting` (#2).

## [0.6.1] - 2026-12-30

### Fixed

- Offer only the thinking levels advertised by Basalt instead of filling unsupported levels with duplicates. Preserve `max` and map Pi's `off` to Basalt's `none` when advertised. (thanks to @carabila)
- When `/basalt refresh` removes the active session's thinking level, let Pi select a supported level without changing the global default. (thanks to @carabila)
- Read the active thinking level through `pi.getThinkingLevel()` during refresh reconciliation, falling back to `ctx.thinkingLevel`, so hosts that only populate the API method keep the session level in sync.
- Show forced reasoning (`modelOverrides.<id>.reasoning: true`) without advertised effort levels as `enabled` in `/basalt info` and `reasoning` in compact lists/`/basalt status` instead of `no-reasoning`.
- Pass the resolved environment to `!command` secret execution so custom `env` callers and the per-env command cache use the same variables.
- Cancel active load monitors when a server is removed, disabled, repointed to another URL or pruned by a full refresh (`/basalt remove`, `/basalt edit`, `/basalt refresh` and mid-control configuration changes), so progress status cannot linger for a server that is gone.
- Validate `includeUnloaded` and `includeVideoModality` as booleans when reading Basalt config files, rejecting mistyped values instead of silently ignoring them.
- Redact literal `headers` values in addition to the API key when reporting model control and post-control refresh errors.

## [0.6.0] - 2026-12-29

### Added

- Add an optional `webUrl` server setting for Basalt instances running with a separate `--web-port` listener: model controls (`/v1/load`, `/v1/unload`, `/sleep`, `/wake`) use `webUrl` while discovery, `/metrics`, `/health` and inference stay on `baseUrl`. `webUrl` follows the same URL validation rules, is documented in `schema/basalt.schema.json`, cannot be changed by project overrides on authenticated servers, triggers plain-HTTP credential warnings in `/basalt doctor`, and appears as a compact **Controls** row in `doctor` when it differs from `baseUrl`.
- Add `/basalt sleep [server/model]` and `/basalt wake [server/model]` (`POST /sleep` and `POST /wake` with `{"model": NAME}`, routed through `webUrl` when configured), including sorting and tab completions. Sleep cancels any active load monitor; both refresh model state through the same stale-config guard as unload and show transient footer feedback (`Sleeping`/`Waking "server/model"…`, cleared in `finally` even on failure; one info notification when no status line is available).
- Extend `fetchMetrics()` with an optional `model` query (`GET /metrics?model=NAME`). `/basalt info` and browse **Inspect details** run a best-effort per-model metrics request capped at 3 seconds and show two compact rows when available: **Metrics** (slots, queued requests, decode/prefill tok/s) and **Memory** (host RAM usage, resident experts); failures never block or break details.
- Show model-row `kv` metadata and `basalt` placement facts as **KV** (`int8 (default: fp16)` plus `supported` and `experimental`) and **Basalt** (`gpus`, `gpu_ids`, `slots`, ...) rows in `/basalt info` and browse **Inspect details**, with bounded nesting depth, sanitization and secret redaction. Duplicate `kv` is omitted from **Basalt**, and `slots` is omitted when **Metrics** already reports live slot counts.
- Show optional `/health` details in `/basalt ping` and `/basalt doctor`: `paused`, active `swapping`, `loaded_models` (single model name or multi-model count) and short sanitized `startup`/`message` details while starting or loading (`queue_limits` stays omitted for compact output).
- Show a compact aligned `RAM  used/total GiB (N%)` line in `/basalt status` when host RAM figures are present (dimmed when colored and width-clamped), keeping one aggregate `/metrics` request per server.

### Changed

- Lead model display names in Pi's `/model` selector with the state icon and label (`●`, `◐ loading`/`starting`, `☾ asleep`, `○ unloaded`) and sort models ready → loading/starting → asleep → unloaded (preserving server order within each state) consistently across `/model`, `/basalt list` and `/basalt status`.
- Dim `unloaded` and `asleep` rows in colored `/basalt list` and `/basalt status` (keeping the asleep `☾` icon cyan) and color only the status icon on active rows while keeping model IDs neutral, preserving plain/ANSI-stripped output and width truncation.
- Update `/basalt browse` actions for sleeping models to **Use this model**, **Wake model**, **Unload model**, **Inspect details**, **Back** (instead of both Load and Wake), and offer **Sleep model** alongside **Unload model** for loaded models.

### Fixed

- Read HTTP `503` `/health` loading payloads (for example under `--health-loading 503`) instead of rejecting them as errors, so load progress from `progress` (0–1) or `percent` and the server's loading message are reported; HTTP `503` startup payloads also surface as `starting` in `ping` and `doctor`.
- Avoid repeating `loading` in `/basalt ping` when the reported health status is already `loading`.

## [0.5.1] - 2026-12-28

### Changed

- Document accurate default request timeouts in `docs/configuration.md` (`5000` ms for discovery and `/metrics`, `30000` ms for `/v1/load`, and `15000` ms for `/v1/unload`).
- Include `src/register.ts` and `src/sanitize.ts` in `scripts/check-pack.mjs` required tarball files.

### Fixed

- Validate `BASALT_URL` before creating the fallback server entry (fixed error without echoing input) and suppress invalid or credentialed URLs from status lists, model details, sync failures, and `/basalt edit` prompts/defaults.
- Redact resolved credentials across all server-supplied model display fields (`status.value`, `status.error`, `reasoning.supported_efforts`, `reasoning.default_effort`) and drop model rows (including failed rows) whose `id` or `parent` contains a secret.
- Keep disabled servers disabled during `/basalt edit` without contacting the endpoint or registering models, cleaning up any stale provider registration and runtime state.
- Edit only the original global entry in `/basalt edit` so project overrides (`modelOverrides`, `loadOnSelect`, etc.) are no longer persisted into `~/.pi/agent/basalt.json`, while still applying them to the active session sync.
- Validate `api` against the allowed protocol enum, reject control characters in server names (and tighten `schema/basalt.schema.json`), and sanitize `api` and server names in UI output.
- Require an effective `baseUrl` for global and standalone project servers while still allowing partial project overrides without `baseUrl`.
- Refuse `/basalt remove` for a global server when the project config overrides it without a `baseUrl`, preventing orphaned overrides from breaking subsequent config loads.
- Make `includeUnloaded: false` exclude sleeping models (`asleep: true`) as well as unloaded ones, matching documentation and schema.

## [0.5.0] - 2026-12-27

### Added

- Add targeted subcommands `/basalt refresh <server>` (re-sync one configured server), `/basalt status <server>` (render that server and fetch only its metrics, reporting disabled servers without a refresh hint), and `/basalt info <model>` (full model details for `id` or `server/model` without opening the interactive menu, including failed models stored in `skippedFailed`; ambiguous ids report an error instead of a picker).
- Mark the active model with `▸ ` in `/basalt list` and `/basalt status` (and in the non-TUI browse catalog) using the current Pi selection.
- Show the cause of a failed model load when Basalt reports one in `/v1/models` `status.error` or in a structured JSON HTTP error body; `info`/details also display failed-row reasons.
- Update load progress in place through Pi's footer status (`setStatus`) instead of accumulating percentage notifications, falling back to throttled progress notifications only when the host has no status line.
- Add tab completions for `refresh <server>`, `status <server>` and `info <model>`.

### Changed

- Shorten the README and move detailed configuration, command examples and troubleshooting into dedicated guides.
- Load command handlers on first use and allow an optional initial discovery wait limit with `PI_BASALT_STARTUP_MS`.
- `/basalt edit` and `/basalt remove` completions and no-argument pickers now offer only servers those commands can change: removal lists global-config servers, editing excludes project-only servers, and unreadable config files suggest nothing instead of stale runtime entries.
- Centralize text sanitization and credential redaction in `src/sanitize.ts` (control collapsing C0/DEL/C1, surrogate-safe caps, longest-first secret replacement) across client, mapper, lifecycle, commands and UI; all textual fields in model details and picker rows are sanitized, and `mapBasaltModels` normalizes/redacts each row once.
- Failed-row `status.error` strings are redacted against the exact resolved credentials sent with the discovery request (including short header values), sorted longest-first, before reaching lists, details or notifications; echoed text collapses C0/C1 control characters and never splits surrogate pairs.
- Improve `/basalt doctor` and `/basalt info` output: doctor starts with a `Diagnostics` title and groups `Config`, `Servers` and `Runtime` into indented sections with aligned state columns and server-detail rows (`Credentials`, `Health`, `Models`, optional `Warning`); `info` shows the sanitized model id as a title followed by aligned two-column rows with merged provider/endpoint, concise context/modalities/reasoning values, filtered empty effort tokens and a `(unknown model)` fallback title.
- HTTP error detail extraction reads at most an 8 KiB prefix within a 1 s deadline and cancels unread bodies without waiting, so error paths never stall on slow responses.

### Fixed

- Unloading a model now cancels any in-flight or passive load monitor first, preventing stale Ready/Failed/deadline notifications; load jobs clean up their footer status without clearing a newer job's status. The post-unload refresh re-checks the current configuration so a server disabled, removed or reconfigured during the unload is never re-registered, and preserves runtime state and pending syncs already belonging to the new configuration.
- Targeted `/basalt status <server>` reports disabled servers directly instead of suggesting a refresh that would be refused.
- `/basalt doctor` now flags failed discovery in the `Models` row (`✕ authentication failed · provider not registered`, warning level) instead of showing a successful empty model count, and reports `Models  skipped (disabled)` for disabled servers instead of suggesting a refresh.
- Stop querying `/v1/models` twice in the same explicit-load monitoring iteration (one GET per poll iteration).
- Removing a server that does not exist now reports `Server "<name>" was not found.` before asking for confirmation.
- `/basalt refresh <server>` now cleans stale runtime state and unregisters the provider while invalidating pending syncs when the target is disabled or removed from configuration.
- Include the server URL in load progress status keys so a stale job can never clear a newer load's indicator.
- Re-check abort and supersede state after secret resolution in `syncServer`, so a stale sync cannot register a provider or write state.

## [0.4.2] - 2026-12-27

### Changed

- Publish npm releases via GitHub Actions Trusted Publishing (OIDC) with provenance (`.github/workflows/publish.yml`) and normalize `repository.url` in `package.json`.

## [0.4.1] - 2026-12-27

### Security

- Replace the in-memory SHA-256 provider configuration digest with a per-process salted `scrypt` digest (`{ N: 1024, r: 8, p: 1 }`) and restrict the CI workflow token to `contents: read`, resolving all CodeQL code-scanning alerts.
- Update `SECURITY.md` supported versions to `0.4.x` and align the security model description with the salted `scrypt` digest.

## [0.4.0] - 2026-12-26

### Added

- Add `/basalt ping` to probe `/health` on every enabled configured server in parallel, reporting latency, loading state, the served model and short error labels (`timeout`, `HTTP 401`, `network error`, `aborted`).
- Add `/basalt doctor`, a read-only diagnostic report covering global and project config files, `BASALT_URL` fallback, per-server origin and credential kind (`literal (hidden)`, env reference set or missing, `!command` references not executed), insecure plain-HTTP warnings, health probes (disabled servers skipped), model counts, provider registration and the Node version requirement.
- Show GPU memory, VRAM reserve, temperature and utilization from `/metrics` in `/basalt status`, plus `parked` MiB per model; `/metrics` failures degrade to `VRAM unavailable (<reason>)` without blocking the list, and `list` stays fast without metrics.
- Report throttled, strictly increasing load progress (`Loading "server/id"… 45%`) from `/health` during explicit model loads, clamped to 0-100% and bounded so the progress probe never delays readiness confirmation or fails the load.

### Fixed

- Keep the readiness poll timer referenced so a pending model load never lets a headless process exit early; this also stops Node 22 CI runs from being cancelled when the event loop empties during the wait.

### Changed

- Split `/basalt list` and `/basalt status` by purpose: `list` is a compact catalog (server label and model count, then aligned icon, id, right-aligned context/output and modalities, no network calls) while `status` keeps the full operational view (URL, latency, protocol, GPU telemetry with bar, explicit statuses, reasoning efforts and extras).
- Make `/basalt status` easier to scan: model rows are aligned in columns (id, context/output, status, modalities, reasoning, extras) with the status column always shown (`loaded` included), statuses use distinct ANSI colors in the TUI (green loaded, gray unloaded, yellow loading/starting, cyan asleep, red failed, dim extras), the VRAM line gains a 10-cell usage bar with progressive color from the unrounded usage (green < 60%, yellow < 85%, red above; 0% and over-subscribed figures are shown truthfully), reasoning efforts shrink to compact tokens (`efforts=[xh·h·l·off]`), and the status view shows `(off)` instead of `(video off in Pi)`; model details keep the full effort names.
- Keep `/basalt list` and `/basalt status` inside the terminal width: available columns subtract the `⬢ Basalt:` notification prefix and a frame margin, widths and truncation are measured in display columns (wide CJK characters, emoji, ZWJ sequences, flags, skin tones, keycaps and VS16 forms count as two; grapheme clusters are never split), rows with long extras fall back individually to a two-line layout (core columns on one line, reasoning/extras indented below, without the `no-reasoning` noise), the empty-state, skipped header, header, VRAM and hint lines are shortened with an ellipsis instead of wrapping, and caller widths are validated (non-finite or non-positive ignored, fractions floored). Server-controlled ids, parents, server labels, error strings and metrics error labels have control characters and newlines collapsed so they cannot break lines or inject escape sequences. Unknown sync failures render as `unknown error` and `http` failures keep only the canned `Basalt server returned HTTP <status>` shape.
- Improve GitHub and npm documentation: use absolute GitHub URLs for the README banner and links, add heading/badges, Quick Start with sample `/basalt list` output, a configuration reference table, clearer API key handling bullets, Keep a Changelog compare links, `CONTRIBUTING.md`, issue/PR templates, updated `SECURITY.md` supported versions, and expanded npm `keywords`.

## [0.3.0] - 2026-12-26

### Security

- Keep literal API keys hidden in edit prompts and errors, including keys beginning with a dollar sign.
- Save configuration atomically with mode `0600` and reject invalid API key and header types without printing their values.
- Never follow HTTP redirects on server requests, so configured header secrets cannot leak to a redirect target.
- Resolve `$ENV_VAR` / `!command` references in `headers` values and redact literal header secrets from error messages.
- Reject base URLs that embed credentials, query parameters or hash fragments instead of silently dropping them, and warn about plain `http://` credentials for remote hosts before any validation request is sent.
- Cap server JSON responses at 10 MiB and reject oversized bodies before buffering the full payload.
- Validate `baseUrl`, duplicate server names, `maxTokensCap`, `timeoutMs`, `enabled` and `modelOverrides` when reading config files.
- Store only a SHA-256 digest of the last registered provider config in runtime state instead of a copy of its credentials.

### Fixed

- Ignore outdated sync responses after a newer sync, removal or disablement.
- Track model loads by endpoint and apply the load deadline across requests and readiness checks.
- Resolve `!command` secrets asynchronously with a short, bounded per-environment cache so discovery and readiness polling never block the event loop or spawn a shell on every poll.
- Poll model readiness with adaptive backoff (0.5s → 2s) clamped to `loadTimeoutMs`, and stop passive observation after a bounded run of idle polls with one warning instead of waiting for the full timeout.
- Use the server's request timeout for the load request while `loadTimeoutMs` remains the overall readiness deadline.
- Report refreshes, validations and unloads cancelled by session shutdown neutrally instead of as failures.
- Report a timeout that fires while reading a response body as a timeout instead of invalid JSON.
- Refuse `/basalt add` for an existing server name instead of overwriting its settings and credentials, and reject invalid server names.
- Refuse `/basalt edit` and `/basalt remove` for project-only servers instead of writing a shadowed global duplicate or reporting "not found".
- Report superseded refreshes neutrally and stay quiet when a background load is superseded, instead of showing a false failure or readiness warning; stale requests that fail after a newer sync are marked superseded too, and `/basalt add`, `/basalt edit` and `/basalt unload` report a superseded validation/refresh neutrally instead of offering to save outdated settings or showing an error.
- Fsync config writes before rename, preserve unknown top-level config keys, and never mask write-failure errors during temp-file cleanup.
- Normalise or drop malformed `/v1/models` rows instead of throwing during mapping.
- Report command errors such as invalid config files as notifications instead of rejecting the command handler.

### Changed

- Mark the Pi host packages as optional peer dependencies so installing the dev tooling does not pull Pi itself.

### Added

- Skip re-registering a Pi provider when discovery returns an identical provider config and model list.
- Require Node `>=22.18` in `engines`, add `npm run test:coverage` and `npm run pack:check`, and run tests plus tarball content verification (required files present, tests and unused SVG assets excluded) in GitHub Actions on Node 22, 24 and 26.
- Add a JSON Schema for `basalt.json` (`schema/basalt.schema.json`, shipped with the package) and `SECURITY.md` documenting the security model and private vulnerability reporting.
- Add `npm run typecheck` with `typescript` and `@types/node` dev dependencies, wire typecheck and coverage reporting into CI, and document Node/Pi compatibility in the README.
- Cancel in-flight discovery, validation and unload refreshes on session shutdown, and limit parallel server discovery to four enabled servers while keeping result order.

## [0.2.0] - 2026-12-26

### Added

- Pi can display package release notes under **Extension Updates** after an upgrade.
- Selecting an unloaded or sleeping model with `/model` or `/basalt use` now offers to load it immediately or on the first message. Set `loadOnSelect` per server to `ask` (default), `always`, or `lazy`.
- Basalt notifications report when loading starts and how long it takes. Set `loadTimeoutMs` to adjust the five-minute default independently of discovery.

### Changed

- `/basalt load` runs in the background and refreshes the model list automatically. Adapters sharing a base model share one pending load.
- The `/basalt` menu shows how many models are ready, marks the current model in the browser, and groups server settings under **Manage servers**.
- Notifications use the `⬢ Basalt:` prefix. Startup and refresh distinguish connection failures, timeouts, and authentication errors. A successful refresh reports when a server is back online.

## [0.1.1] - 2026-12-25

### Security

- Project files can no longer supply API keys or headers, redirect authenticated servers, or shadow global provider names with whitespace. Move credentials to `~/.pi/agent/basalt.json` before upgrading.

### Fixed

- A failed refresh removes stale models until the server recovers. Canceling an invalid edit keeps the active provider available.

## [0.1.0] - 2026-12-25

### Added

- Pi discovers Basalt models automatically and shows their capabilities in `/model`.
- Use `/basalt` to manage servers, browse models, switch models, and load or unload them.

[Unreleased]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.10.0...HEAD
[0.10.0]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/PierpaoloPernici/pi-basalt/releases/tag/v0.1.0
