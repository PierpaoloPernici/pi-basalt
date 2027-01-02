# Contributing

Thanks for your interest in contributing to `pi-basalt`.

## Prerequisites

- **Node.js** `>= 22.18` (CI tests Node 22, 24, and 26)
- `npm`

## Setup & Verification

Install the dev dependencies (`typescript` and `@types/node`) and run the checks before submitting a pull request:

```bash
npm ci
npm run typecheck
npm test
npm run test:coverage
npm run pack:check
```

Unit tests use `node --test` with Node native TypeScript and require no install step on their own.

The package check inspects the npm tarball for required files and excludes tests and local planning files. CI runs type checking, tests with coverage and the package check on Node 22, 24 and 26.

## Local development

Pi supplies the optional peer dependencies `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai`. Both accept `*`. The extension has been tested with Pi 1.12.

```bash
pi install /path/to/pi-basalt
# or run without installing:
pi -e /path/to/pi-basalt/index.ts
```

Run `/reload` in Pi after local edits. To update a local clone, run `git pull` in the clone and then `/reload` in Pi.

## Project Conventions

- **Minimal runtime dependencies**: depend only on `basalt-typescript-sdk` (zero-dependency ESM) and Node.js built-ins. Keep `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` in `peerDependencies`.
- **Node native TypeScript + Pi `jiti` compatibility**:
  - Always include `.ts` extensions in relative imports (e.g., `import { foo } from "./types.ts"`).
  - Always use `import type` / `export type` for type-only imports and exports.
  - Avoid TypeScript-only runtime syntax (`enum`, `namespace`, constructor parameter properties).
- **Language**: write documentation, code comments, commit messages, and UI strings in English.
- **Changelog**: document user-facing changes under `## [Unreleased]` in [`CHANGELOG.md`](CHANGELOG.md).
- **Security**: never log, display, echo, or commit literal API keys or resolved secret values. Keep `~/.pi/agent/basalt.json` writes atomic with `0600` permissions.

## Reporting Security Issues

Do not open a public issue for security vulnerabilities. Follow the instructions in [`SECURITY.md`](SECURITY.md).
