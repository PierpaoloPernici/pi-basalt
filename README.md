<p align="center">
  <img src="https://raw.githubusercontent.com/PierpaoloPernici/pi-basalt/main/assets/pi-basalt-banner.png" alt="pi-basalt — Pi. Powered by Basalt." width="100%">
</p>

# pi-basalt

[![npm version](https://img.shields.io/npm/v/pi-basalt)](https://www.npmjs.com/package/pi-basalt)
[![omp status](https://omppackages.com/badge/pi-basalt.svg)](https://omppackages.com/packages/pi-basalt)
[![CI](https://github.com/PierpaoloPernici/pi-basalt/actions/workflows/ci.yml/badge.svg)](https://github.com/PierpaoloPernici/pi-basalt/actions/workflows/ci.yml)
[![Node.js >= 22.18](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen)](https://nodejs.org/)
[![License: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-blue)](https://github.com/PierpaoloPernici/pi-basalt/blob/main/LICENSE)

Connect [Pi](https://pi.dev) or [oh-my-pi (OMP)](https://omp.sh) to local or remote Basalt servers. The host discovers their models and makes them available in `/model` without manual edits to `models.json`.

## Features

- Browse models across servers and see which ones are loaded, sleeping or available to load.
- Switch models, load them in the background and track progress in the host.
- Check GPU memory, temperature and utilization alongside model status.
- Inspect context limits, image and video support, and reasoning options.
- Reference credentials through environment variables or local commands.

## Installation

You need [Pi](https://pi.dev) with Node.js **22.18 or later**, or [oh-my-pi (OMP)](https://omp.sh) with Bun **1.4.4 or later**, and a running Basalt server. The only runtime dependency is `basalt-typescript-sdk`
(zero-dependency ESM); everything else uses Node.js built-ins.

Install the [npm package](https://www.npmjs.com/package/pi-basalt) from your terminal. You can also find it in the [Pi package directory](https://pi.dev/packages/pi-basalt) and the [omp packages catalog](https://omppackages.com/packages/pi-basalt).

```bash
pi install npm:pi-basalt
```

You can also install from [GitHub](https://github.com/PierpaoloPernici/pi-basalt) with `pi install git:github.com/PierpaoloPernici/pi-basalt`. Add `-l` to install the extension only for the current project.

For oh-my-pi (OMP), install the same package with:

```bash
omp plugin install pi-basalt
```

The package declares extension entry points for both hosts. OMP uses its own agent and project directories; Pi behavior and paths are unchanged.

## OMP usage and limitations

- Immediate `loadOnSelect` handling (`ask` and `always`) is not available on OMP because OMP does not expose Pi's `model_select` event. Use `/basalt load` explicitly or first-message watching; `/basalt unload`, `sleep`, and `wake` remain available.
- `reasoningBudget` is Pi-specific and is not mapped to OMP thinking budgets. Basalt effort levels are still mapped to OMP's top-level `thinking` metadata.

## Quick start

1. Start Pi (or `omp`) and run `/basalt add`. Enter the server name and URL, for example `basalt` and `http://127.0.0.1:8080`. The wizard checks for authentication, validates the model list and saves the server.
2. Run `/basalt list` to check discovery.
3. Run `/basalt use` or the host's `/model` to select a model. On Pi, an unloaded model offers to load now or on your first message; on OMP it loads on your first message, or run `/basalt load`.

To try a local server without saving a configuration, start Pi or `omp` from your terminal with this command.

```bash
BASALT_URL=http://127.0.0.1:8080 pi
```

This fallback applies when neither configuration file defines servers. Set `BASALT_API_KEY` in your environment if the server requires authentication.

## Everyday use

Run `/basalt` to open the interactive menu. **Manage servers** lets you add, edit, enable or disable, and remove configured servers. For a quick look at the current model catalog, `/basalt list` uses the last discovery results without contacting the server.

```text
[basalt] · 2 models
▸ ● qwen3-32b      256K/32K  text,img
  ○ llama-3.3-70b  128K/32K  text
```

`▸` marks the active model. Here, `●` means loaded and `○` means unloaded. To switch directly, run `/basalt use basalt/qwen3-32b`.

To check available GPU memory before loading another model, run `/basalt status basalt`. A server with GPU metrics can show the following readings.

```text
[basalt] http://127.0.0.1:8080 — ok (4ms, api=openai-completions)
  VRAM [████████░░] 76% · 18.2/24.0 GiB · reserve 512 MiB · 43°C · 12% util
```

## Commands

Type `/basalt` followed by a space and press Tab for completions. Use `server/model` to distinguish models with the same ID on different servers.

| Command | Purpose |
| --- | --- |
| `/basalt` | Open the interactive menu |
| `/basalt list` | List discovered models |
| `/basalt status [server]` | Show server status and GPU metrics |
| `/basalt info <model>` | Inspect capabilities or a load failure |
| `/basalt use [model]` | Switch to a model |
| `/basalt load [model]` | Load or wake a model |
| `/basalt unload [model]` | Unload a model |
| `/basalt sleep [model]` | Put a model to sleep (free VRAM, keep RAM) |
| `/basalt wake [model]` | Wake a sleeping model |
| `/basalt answer-now` | End the current reply's thinking and answer now |
| `/basalt refresh [server]` | Discover models again |
| `/basalt ping` | Check server connectivity |
| `/basalt doctor` | Diagnose configuration and discovery problems |
| `/basalt add` | Add a server |
| `/basalt edit [server]` | Edit a server |
| `/basalt remove [server]` | Remove a server |

## Configuration

On Pi, the wizard saves servers in `~/.pi/agent/basalt.json` (or `$PI_CODING_AGENT_DIR/basalt.json` when set) with file permissions `0600`. On OMP, it uses the OMP agent directory (`~/.omp/agent/basalt.json`, or the profile directory selected by `OMP_PROFILE`) and `<cwd>/.omp/basalt.json` for project overrides. You can also create the file yourself using this minimal example.

```json
{
  "servers": [
    {
      "name": "basalt",
      "baseUrl": "http://127.0.0.1:8080"
    }
  ]
}
```

After editing the file, run `/basalt refresh`. The server name becomes the provider ID in Pi and OMP. Per-model compaction thresholds (`reserveTokens`, `keepRecentTokens`) live in Pi's own `settings.json` under `compaction.modelOverrides`; see the [Configuration guide](https://github.com/PierpaoloPernici/pi-basalt/blob/main/docs/configuration.md#compaction-thresholds-per-model).

**Keep credentials in the global configuration.** For remote servers, use HTTPS and reference an environment variable such as `"apiKey": "$BASALT_API_KEY"`. Project overrides in `.pi/basalt.json` (Pi) or `.omp/basalt.json` (OMP) cannot set API keys or headers.

## Documentation and support

- [Configuration guide](https://github.com/PierpaoloPernici/pi-basalt/blob/main/docs/configuration.md) — multiple servers, credentials, startup timeouts, model overrides, thinking budgets, compaction thresholds and capability mapping.
- [Command reference](https://github.com/PierpaoloPernici/pi-basalt/blob/main/docs/commands.md) — examples, model selection, loading and diagnostics.
- [Troubleshooting](https://github.com/PierpaoloPernici/pi-basalt/blob/main/docs/troubleshooting.md) — unreachable servers, missing models and authentication failures.
- [JSON Schema](https://github.com/PierpaoloPernici/pi-basalt/blob/main/schema/basalt.schema.json) — editor validation and autocompletion.

For help, run `/basalt doctor` and [open an issue](https://github.com/PierpaoloPernici/pi-basalt/issues) with sensitive details removed. [Report vulnerabilities privately](https://github.com/PierpaoloPernici/pi-basalt/blob/main/SECURITY.md).

## Updates and removal

### Pi

| What to update | Command |
| --- | --- |
| Pi and all installed packages | `pi update --all` |
| All installed packages, including pi-basalt | `pi update --extensions` |
| Only pi-basalt installed from npm | `pi update npm:pi-basalt` |
| Pi itself | `pi update` |

See the [changelog](https://github.com/PierpaoloPernici/pi-basalt/blob/main/CHANGELOG.md) for release notes. Pi records the installed version on first launch and shows new entries under **Extension Updates** after an update.

To remove the extension, use the source you installed.

```bash
pi remove npm:pi-basalt
# or, if installed from GitHub:
pi remove git:github.com/PierpaoloPernici/pi-basalt
```

### oh-my-pi (OMP)

| What to update | Command |
| --- | --- |
| Only pi-basalt installed from npm | `omp plugin upgrade pi-basalt` |
| A specific version | `omp plugin install pi-basalt@0.10.0` |
| Marketplace plugins | `omp update --plugins` (`--check` lists what would change) |

OMP loads extension code at startup, so restart `omp` after upgrading. `/plugins` shows the installed version, and `omp plugin list` prints the same list from your shell.

To remove the extension:

```bash
omp plugin uninstall pi-basalt
```

## Contributing

See the [contributing guide](https://github.com/PierpaoloPernici/pi-basalt/blob/main/CONTRIBUTING.md) for local development, tests and pull request checks.

## License

Licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](https://github.com/PierpaoloPernici/pi-basalt/blob/main/LICENSE) (`LicenseRef-MITNC-1.0`). See [the-shop/mitnc](https://github.com/the-shop/mitnc) for details.
