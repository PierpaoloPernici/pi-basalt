# Changelog

## [Unreleased]

### Changed

- Load command handlers on first use and allow an optional initial discovery wait limit with `PI_BASALT_STARTUP_MS`.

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

[Unreleased]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.4.2...HEAD
[0.4.2]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/PierpaoloPernici/pi-basalt/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/PierpaoloPernici/pi-basalt/releases/tag/v0.1.0
