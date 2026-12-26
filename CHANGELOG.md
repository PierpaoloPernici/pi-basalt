# Changelog

## [Unreleased]

### Security

- Keep literal API keys hidden in edit prompts and errors, including keys beginning with a dollar sign.
- Save configuration atomically with mode `0600` and reject invalid API key and header types without printing their values.

### Fixed

- Ignore outdated sync responses after a newer sync, removal or disablement.
- Track model loads by endpoint and apply the load deadline across requests and readiness checks.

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
