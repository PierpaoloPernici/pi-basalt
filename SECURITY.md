# Security Policy

## Supported versions

Security fixes are applied to the latest released version of `pi-basalt`.

| Version | Supported |
| --- | --- |
| 0.10.x | Yes |
| < 0.10 | No |

## Reporting a vulnerability

Please report security issues privately through GitHub's private vulnerability reporting:
<https://github.com/PierpaoloPernici/pi-basalt/security/advisories/new>.

Do not open a public issue for a vulnerability, and never include real API keys, tokens or
command output from secret references in a report. Include the affected version, a minimal
reproduction, and the impact you observed. We aim to acknowledge reports within a few days and
to publish a fix and advisory once a patch is available.

## Security model

`pi-basalt` is an extension for Pi and oh-my-pi (OMP) that reads Basalt server configuration and
registers models with the running host. Its only runtime dependency is `basalt-typescript-sdk`
(itself zero-dependency ESM); everything else uses Node.js built-ins.

### Credentials

- Credentials (`apiKey` and `headers` values) are read from the host's global `basalt.json`
  (`~/.pi/agent/basalt.json`, or `$PI_CODING_AGENT_DIR/basalt.json` when set, on Pi; the OMP agent
  directory, selected by `OMP_PROFILE` or `PI_CODING_AGENT_DIR`, on OMP), which is
  written atomically with `0600` permissions.
- Project-level `.pi/basalt.json` (Pi) and `.omp/basalt.json` (OMP) files cannot set `apiKey` or
  `headers` and cannot change the base or web URL of a global server that has credentials.
- Secrets may be environment references (`$ENV_VAR`, `${ENV_VAR}`), command references
  (`!command`) or literals. Resolved values stay in memory, `!command` output is briefly cached
  per environment, and neither resolved nor literal secrets are printed by `/basalt list`,
  prompts, notifications or error messages.
- Discovery, model control, answer-now and load failure details redact API keys and header values resolved for the request.

### Network

- HTTP redirects are never followed for authenticated server requests, so credentials are never
  forwarded to a redirect target.
- Base URLs that embed credentials, query parameters or hash fragments are rejected.
- When credentials are configured for a plain `http://` URL on a non-loopback host, `/basalt
  add`, `/basalt edit` and enabling a server warn about the risk before any validation request is sent, and
  `/basalt doctor` flags insecure `baseUrl` and `webUrl` endpoints. Project overrides cannot
  redirect the control endpoint of an authenticated server.
- JSON responses are capped at 10 MiB and oversized bodies are rejected and cancelled.

### Configuration

- Config files are validated on load: server names (no control characters), `baseUrl`, `webUrl`, `api`,
  credential types, numeric limits, `loadTimeoutMs`, `loadOnSelect`, `enabled`,
  `includeUnloaded`, `includeVideoModality` and `modelOverrides`. Unknown top-level keys are
  preserved and unknown server fields are kept.
- Model cache files in the host's agent cache directory (`~/.pi/agent/basalt-cache/`, or
  `$PI_CODING_AGENT_DIR/basalt-cache/` when set, on Pi; the OMP agent directory on OMP) live in a
  private directory (`0700`) written atomically with mode `0600`. Files hold sanitized model
  metadata under an opaque hashed namespace keyed by the server configuration digest, so any
  credential or configuration change misses immediately, and secret values resolved for the
  request are stripped before writing. Entries older than 24 hours are ignored. Credential
  references are compared by their configured text, without resolving them during cache lookup.
- Registered-provider signatures in runtime state store only a salted scrypt digest of the last
  registered provider configuration, so no extra copy of resolved credentials is kept there.
  Discovered server results still hold the configured server entry (including any configured
  `apiKey`/`headers` values or references) in memory for the lifetime of the session.
- A JSON Schema for `basalt.json` is published in [`schema/basalt.schema.json`](schema/basalt.schema.json).

### Out of scope

- Vulnerabilities in the Basalt server itself or in the Pi or oh-my-pi host.
- Risks from a user explicitly choosing to store literal secrets in a config file or to send
  credentials over plain HTTP after the warning.
- Attacks that already require read access to the user's agent directories (`~/.pi`, `~/.omp`) or
  shell environment.
