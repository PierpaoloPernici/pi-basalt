# AGENTS.md

Project conventions and release rules for `pi-basalt`.

## Architecture & Runtime

- **Zero external runtime dependencies**: use only Node built-ins (`node:fs`, `node:path`, `node:os`, `node:child_process`, native `fetch`, `AbortSignal.timeout`).
- **Node native TypeScript + Pi `jiti` compatibility**:
  - Always include `.ts` extensions in relative imports (e.g. `import { foo } from "./types.ts"`).
  - Always use `import type` / `export type` for type-only imports and exports.
  - Never use TypeScript-only runtime syntax (`enum`, `namespace`, constructor parameter properties).
- **Provider & model naming**: use the server's configured `name` directly as the Pi provider ID (no `basalt-` prefix). Show the compact capability summary in the model display name (e.g. `Basalt · 256K · img · think`).
- **Package manifest**: keep host packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`) in `peerDependencies`, never in `dependencies`. Keep `"pi-package"` in `keywords` so `pi.dev/packages` indexes the package automatically.

## Documentation & Repository Hygiene

- Write all documentation (`README.md`, `AGENTS.md`), code comments, commit messages, and UI strings in **English**.
- License is **MIT + NO CLAUDE License (MITNC-1.0)** (`LICENSE`, `LicenseRef-MITNC-1.0`).
- Keep `PLAN.md` ignored (`.gitignore`) and untracked.
- Keep all 3 brand assets in `assets/` (`pi-basalt-banner.png`, `pi-basalt-banner.svg`, `pi-basalt-logo.svg`). `README.md` and the npm package (`package.json` `files`) use `assets/pi-basalt-banner.png`.

## Security

- Never log, display, echo, or pre-fill literal API keys in UI prompts, notifications, or error messages.
- Reference-based secrets (`$ENV_VAR`, `${ENV_VAR}`, `!command`) may be shown as prompt defaults/hints, but resolved values must never be printed.
- Persist `~/.pi/agent/basalt.json` with `0600` permissions.

## Verification

- Run `npm test` (`node --test tests/*.test.ts`) before every commit and ensure all tests pass.
- Run `npm pack --dry-run` before publishing to verify only intended files are included in the tarball (no `PLAN.md`, `tests/`, or unused assets).
- Verify `index.ts` loads cleanly when changing extension startup logic.

## Release Workflow

Always keep GitHub tags aligned with every npm release:

1. Ensure `npm test` and `npm pack --dry-run` pass on a clean working tree.
2. Bump the version in `package.json` and create a matching `vX.Y.Z` tag:
   ```bash
   npm version patch   # or minor / major
   ```
3. Push the commit and tag to GitHub:
   ```bash
   git push --follow-tags
   ```
   *(If pushing a lightweight tag created with `git tag vX.Y.Z`, push it explicitly with `git push origin main vX.Y.Z`.)*
4. Publish to npm:
   ```bash
   npm publish --access public
   ```
