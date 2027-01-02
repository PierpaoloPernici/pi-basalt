# AGENTS.md

Project conventions and release rules for `pi-basalt`.

## Architecture & Runtime

- **Minimal runtime dependencies**: depend only on `basalt-typescript-sdk` (itself zero-dependency ESM) and Node built-ins (`node:fs`, `node:path`, `node:os`, `node:crypto`, `node:timers/promises`, native `fetch`, `AbortSignal.timeout`).
- **Node native TypeScript + Pi `jiti` compatibility**:
  - Always include `.ts` extensions in relative imports (e.g. `import { foo } from "./types.ts"`).
  - Always use `import type` / `export type` for type-only imports and exports.
  - Never use TypeScript-only runtime syntax (`enum`, `namespace`, constructor parameter properties).
- **Provider & model naming**: use the server's configured `name` directly as the Pi provider ID (no `basalt-` prefix). Show the compact capability summary in the model display name, prefixed by the state icon/label (e.g. `● Basalt · 256K · img · think`, `☾ asleep · Basalt · 256K · img · think`).
- **Package manifest**: keep host packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`) in `peerDependencies`, never in `dependencies`. Keep `"pi-package"` in `keywords` so `pi.dev/packages` indexes the package automatically.

## Documentation & Repository Hygiene

- Write all documentation (`README.md`, `AGENTS.md`), code comments, commit messages, and UI strings in **English**.
- Record user-facing changes under `## [Unreleased]` in the root `CHANGELOG.md` as you work. Keep releases newest first and use Pi-compatible headings such as `## [1.2.0] - 2026-01-01`. When an entry comes from a merged PR authored by someone other than the maintainer, credit the PR author in the entry as `(thanks to @github-handle)`.
- License is **MIT + NO CLAUDE License (MITNC-1.0)** (`LICENSE`, `LicenseRef-MITNC-1.0`).
- Keep `PLAN.md` ignored (`.gitignore`) and untracked.
- Keep all 3 brand assets in `assets/` (`pi-basalt-banner.png`, `pi-basalt-banner.svg`, `pi-basalt-logo.svg`). `README.md` and the npm package (`package.json` `files`) use `assets/pi-basalt-banner.png`.

## Security

- Never log, display, echo, or pre-fill literal API keys in UI prompts, notifications, or error messages.
- Reference-based secrets (`$ENV_VAR`, `${ENV_VAR}`, `!command`) may be shown as prompt defaults/hints, but resolved values must never be printed.
- Persist global `basalt.json` (in `$PI_CODING_AGENT_DIR`, defaulting to `~/.pi/agent/basalt.json`) with `0600` permissions.

## Verification

- Run `npm test` (`node --test tests/*.test.ts`) before every commit and ensure all tests pass.
- Run `npm pack --dry-run` before publishing to verify the tarball includes `CHANGELOG.md` at its root and excludes `PLAN.md`, `tests/`, and unused assets.
- Verify `index.ts` loads cleanly when changing extension startup logic.

## Release Workflow

1. Start with a clean working tree and run `npm test` and `npm pack --dry-run`. Run `npm version X.Y.Z --no-git-tag-version`, move the unreleased notes under `## [X.Y.Z] - YYYY-MM-DD` using the release date (leaving an empty `## [Unreleased]` above them), always add a short italic descriptive subtitle on the line directly under the heading (e.g. `_Session Affinity, Thinking Budgets & Answer Now_`), keep the comparison links at the bottom of `CHANGELOG.md` in sync (point `[Unreleased]` at `compare/vX.Y.Z...HEAD` and add `[X.Y.Z]: .../compare/vPREVIOUS...vX.Y.Z`, newest first, for every released version), and align version references across the repository — including updating the supported versions table in `SECURITY.md` (and verifying `SECURITY.md` still reflects the current security model and reporting settings) and checking any other versioned docs or lockfiles.
2. Run `npm test` and `npm pack --dry-run`. Commit only the release files (version bump, `CHANGELOG.md`, and any updated version/security docs such as `SECURITY.md`) together. Verify the tree is clean and tag that commit with `git tag -a vX.Y.Z -m "vX.Y.Z"`.
3. Push the commit and tag with `git push origin main vX.Y.Z`. Pushing the `vX.Y.Z` tag triggers `.github/workflows/publish.yml`, which verifies tests/pack and publishes to npm via OIDC Trusted Publishing with provenance; watch the `Publish` workflow run until it succeeds.
4. Verify `npm view pi-basalt@X.Y.Z gitHead` matches the tagged commit. Create the GitHub release for `vX.Y.Z` using the same changelog section as its release notes.
5. Keep the GitHub Releases list uniform: give every release the plain tag title `vX.Y.Z` (no `pi-basalt` prefix, no long descriptive title — those wrap and look inconsistent in the Releases sidebar). Always put a short descriptive subtitle as the first italic line of the release notes (and directly under the version heading in `CHANGELOG.md`) instead (e.g. `_Server Diagnostics, GPU Monitoring & Model Management_`). Fix any inconsistent existing title with `gh release edit vX.Y.Z --title "vX.Y.Z"`; release titles are GitHub metadata and need no commit or tag change. Verify with `gh release list`.
