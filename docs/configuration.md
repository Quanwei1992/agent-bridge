# Configuration (Phase 2 / v4)

The current configuration is a strictly validated JSON file with version `version: 4`, containing `server`, `tunnel`, `agents`, `workspaces`, `security`, and `logging`. Unknown fields, non-loopback hosts, enabling `allowOutsideWorkspace`, invalid Agent configuration, and similar issues all cause loading to fail.

`version: 1` / `2` / `3` files can still be loaded: the loader migrates them to v4 in memory, but a plain read does not rewrite the file on disk. `init`, `setup`, the first-run `start` wizard, and `workspace add/remove` write v4 when saving.

**Local convenience mode**: `tunnel.runtimeKey` is stored directly in plaintext in `config.json`, suitable for single-user local use. Do not commit or share this file; Bridge logs, health output, and MCP responses do not contain the key.

## 1. Configuration File Location

| Platform | Default path |
| --- | --- |
| Windows | `%APPDATA%\agent-bridge\config.json` |
| macOS | `~/Library/Application Support/agent-bridge/config.json` |
| Linux | `$XDG_DATA_HOME/agent-bridge/config.json`; when `XDG_DATA_HOME` is unset or not absolute, `~/.local/share/agent-bridge/config.json` |

On Windows, if `%APPDATA%` is unset, it falls back to `~/AppData/Roaming/agent-bridge`.

Use `AGENT_BRIDGE_HOME` to override the data directory (not the configuration file itself):

```powershell
$env:AGENT_BRIDGE_HOME = "$env:TEMP\agent-bridge-demo"
# Config path: $env:TEMP\agent-bridge-demo\config.json
```

`AGENT_BRIDGE_HOME` is trimmed; a relative path technically works, but an absolute path is recommended to avoid resolving to different locations from different working directories. This variable affects config/data directory resolution for `init`, `start`, `status`, and `doctor`, as well as where `workspace` commands read/save configuration.

## 2. Complete Configuration Example

`bun src/index.ts init` generates a default v4 configuration. A simpler approach is usually to run `bun src/index.ts setup` or `bun src/index.ts start` and let the first-run wizard write it. The example below additionally registers a writable workspace that allows the Agent:

```json
{
  "version": 4,
  "server": {
    "host": "127.0.0.1",
    "port": 8765,
    "allowedHosts": ["localhost", "127.0.0.1", "[::1]"],
    "authTokenEnv": "AGENT_BRIDGE_HTTP_TOKEN"
  },
  "tunnel": {
    "provider": "openai",
    "enabled": true,
    "tunnelId": "tunnel_xxx",
    "runtimeKey": "<stored-locally>",
    "command": "D:/Tools/tunnel-client.exe",
    "proxy": ""
  },
  "agents": {
    "opencode": {
      "enabled": true,
      "command": "C:/path/to/opencode-cli.exe",
      "model": "provider/model",
      "mode": "plan",
      "timeoutMs": 600000,
      "maxOutputBytes": 1048576,
      "maxConcurrent": 1
    }
  },
  "workspaces": [
    {
      "id": "example",
      "name": "Example Project",
      "path": "C:/path/to/project",
      "permissions": {
        "filesystem": { "read": "allow", "write": "allow" },
        "git": { "read": "allow" },
        "agent": { "run": "allow" }
      }
    }
  ],
  "security": {
    "allowOutsideWorkspace": false,
    "blockedPaths": [".env", ".env.*", ".git", "**/*.pem", "**/*.key"],
    "ignoredDirectories": [
      "node_modules",
      ".git",
      "dist",
      "build",
      "coverage",
      ".next",
      ".cache",
      ".venv",
      "venv",
      "__pycache__",
      "target",
      "vendor"
    ],
    "maxFileBytes": 1048576,
    "maxOutputBytes": 262144,
    "maxSearchResults": 100,
    "maxTreeEntries": 500
  },
  "logging": {
    "level": "info"
  }
}
```

Do not add comments to the JSON; the loader does not accept them. Field names are case-sensitive. Except for `version`, `server`, `tunnel`, `agents`, `workspaces`, `security`, and `logging` may all be omitted, and the schema fills in defaults; `version` must be present and equal to `4`.

## 3. Field Semantics

### `version`

- Type: `4` (current version).
- Required. The loader also accepts `1` / `2` / `3` and migrates them to v4 in memory; other values, missing values, and the string `"4"` are rejected.
- Saving always writes `4`; do not silently accept unknown structures.

### `server`

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `host` | string | `127.0.0.1` | Only `127.0.0.1`, `localhost`, `::1`, and `[::1]` are allowed. `0.0.0.0`, LAN IPs, public domains, and `::` are rejected. Environment variable overrides are also revalidated. |
| `port` | integer | `8765` | 1–65535. Passed to `node:http`'s `listen` at startup. |
| `allowedHosts` | string[] | `["localhost", "127.0.0.1", "[::1]"]` | List of allowed hostnames for Host and Origin validation. At least one item; `*` is not allowed, `://` is not allowed, and empty strings are not allowed. Use bracketed form for IPv6 (such as `[::1]`). Validation is port-independent. |
| `authTokenEnv` | string | `AGENT_BRIDGE_HTTP_TOKEN` | An **environment variable name**, not a token value. Must match `^[A-Za-z_][A-Za-z0-9_]*$`. |

`allowedHosts` is used for both:

- The `Host` header: must be a hostname in the list (port ignored).
- The `Origin` header: when present, its hostname must be a hostname in the list; **non-browser clients without an Origin header can pass**, while a present but invalid or unparseable Origin returns 403.

The default list covers the default bind address. Do not add public domains to "make the tunnel work"; the verified `tunnel-client` v0.0.21 uses the local authority of `MCP_SERVER_URL` as Host, so the default configuration works.

### `workspaces`

`workspaces` is an array of workspaces, defaulting to `[]`. Each object uses a strict schema and does not allow extra fields.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | Must match `^[a-z0-9][a-z0-9_-]{0,63}$`: lowercase letters, digits, `-`, `_`; the first character cannot be `-`/`_`; maximum 64. Duplicate ids are rejected by the schema. |
| `name` | string | No | Display name, trimmed, 1–100 characters. When omitted, the path basename is used; when the basename is empty, the id is used. |
| `path` | string | Yes | Trimmed, 1–4096 characters, no NUL. **Must be an absolute path to be usable by the workspace manager**; manually writing a relative path loads successfully but the workspace is shown as unavailable (`path is not absolute`). |
| `permissions` | object | No | Permission object; when omitted, defaults are `filesystem.read=allow`, `filesystem.write=deny`, `git.read=allow`, `agent.run=deny`. |

#### Workspace Paths

- `workspace add` canonicalizes the path via `realpath`, rejecting files, missing paths, filesystem roots, and duplicate canonical paths.
- Manual configuration is not canonicalized automatically; `WorkspaceManager` runs `realpath` at construction. If the path is not absolute, does not exist, is not a directory, or is a filesystem root, the workspace is marked unavailable instead of failing the entire service startup.
- The same canonical path can only be registered once in the CLI; the schema itself only rejects duplicate ids, not duplicate paths. Manual configuration can contain duplicate paths (with different ids), but this is not recommended.
- MCP `workspace_list` / `workspace_info` return only basename labels and no absolute paths; the local CLI `workspace list` prints paths for user confirmation.

#### `permissions`

```json
{
  "filesystem": {
    "read": "allow",
    "write": "deny"
  },
  "git": {
    "read": "allow"
  },
  "agent": {
    "run": "deny"
  }
}
```

- Each permission value can only be `allow` or `deny`.
- Defaults: read `allow`, write `deny`, Git read `allow`, Agent `deny`.
- `workspace add --preset readonly|review|write|coding` is the recommended approach; `workspace set <id> --preset ...` can modify an existing workspace.
- `workspace add --write` sets that workspace's `filesystem.write` to `allow`; `workspace add --agent` sets `agent.run` to `allow`. They are independent and cannot be combined with `--preset`.
- There is **no** `approval` permission; writing `"approval"` is rejected by the schema. `git.write` is not a supported permission and is not in the schema; Git writes are always denied.
- Permissions only determine whether a tool is allowed to execute; they do not change path safety, blocked paths, size limits, Git read-only hardening, or the Agent's OS permissions.
- `agent.run` is a workspace-level switch, not per-operation approval; in `build` mode OpenCode may still execute arbitrary local commands.

### `agents`

`agents.opencode` controls the OpenCode adapter. It is disabled by default; when disabled, `agent_list` still lists the adapter, but `agent_run` returns `AGENT_DISABLED`.

| Field | Type | Default | Constraint/Description |
| --- | --- | --- | --- |
| `enabled` | boolean | `false` | Only when enabled is a runnable adapter instantiated. |
| `command` | string | `opencode` | 1–4096 characters, no NUL. Must be an executable; on Windows do not point at an npm `.cmd` shim. |
| `model` | string | `""` | 0–200 characters, no NUL. When empty, OpenCode's own default model is used; the format is determined by OpenCode, for example `provider/model`. |
| `mode` | `"plan" \| "build"` | `"plan"` | `plan` is read-only; `build` is equivalent to allowing OpenCode to modify files and execute shell commands. |
| `timeoutMs` | integer | `600000` | 10,000–1,800,000 milliseconds. The process tree is terminated after timeout. |
| `maxOutputBytes` | integer | `1048576` | 1,024–4,194,304 bytes; final text limit. |
| `maxConcurrent` | integer | `1` | 1–4; the current TaskManager's global limit on running tasks. |

Key behavior:

- `mode: "plan"` runs with OpenCode `--agent plan`; it has been verified with `opencode-cli 2.4.4` that it does not write files, but it is **not an OS sandbox** and may still read files outside the workspace.
- `mode: "build"` runs with `--agent build`; non-interactive `run` auto-approves OpenCode's file and shell tools (directly verified with 2.4.4), so it must only be enabled for trusted workspaces.
- `--auto` is not passed; but `build` itself already auto-approves tools in non-interactive mode.
- The child process inherits the environment needed by the model provider, but removes `AGENT_BRIDGE_*`, `CONTROL_PLANE_API_KEY`, `NODE_OPTIONS`, `NODE_PATH`, `BUN_OPTIONS`, and the actual variable name specified by `server.authTokenEnv`.
- Each workspace must also have `permissions.agent.run = "allow"`; otherwise `agent_run` returns `PERMISSION_DENIED`.
- `agents` is read when Bridge starts; changes require restarting Bridge. OpenCode's own configuration may hot-reload, but Bridge does not re-read `agents`.

### `security`

`security` is the global security configuration. Defaults:

```json
{
  "allowOutsideWorkspace": false,
  "blockedPaths": [".env", ".env.*", ".git", "**/*.pem", "**/*.key"],
  "ignoredDirectories": [
    "node_modules", ".git", "dist", "build", "coverage", ".next",
    ".cache", ".venv", "venv", "__pycache__", "target", "vendor"
  ],
  "maxFileBytes": 1048576,
  "maxOutputBytes": 262144,
  "maxSearchResults": 100,
  "maxTreeEntries": 500
}
```

| Field | Type | Default | Constraint |
| --- | --- | --- | --- |
| `allowOutsideWorkspace` | boolean | `false` | **Must be `false`**; setting it to `true` is rejected. |
| `blockedPaths` | string[] | See above | Maximum 100 items; each 1–200 characters; relative glob (`picomatch` syntax); cannot be an absolute path, contain `..` segments, start with `!`, or contain NUL. |
| `ignoredDirectories` | string[] | See above | Maximum 100 items; each 1–255 characters; directory names only; cannot contain `/` or `\`, cannot be `.` or `..`, cannot contain NUL. |
| `maxFileBytes` | integer | `1048576` (1 MiB) | 1024–8,388,608 (1 KiB–8 MiB). |
| `maxOutputBytes` | integer | `262144` (256 KiB) | 1024–1,048,576 (1 KiB–1 MiB). |
| `maxSearchResults` | integer | `100` | 1–500; the default for `file_find` / `file_search`; each tool has its own additional limit. |
| `maxTreeEntries` | integer | `500` | 1–2000; the default limit for `workspace_tree`. |

`blockedPaths` and `.git` behavior:

- Matching is against workspace-relative POSIX paths; patterns without `/` match the basename, and patterns with `/` match the relative path.
- By default `.env`, `.env.*`, `**/*.pem`, and `**/*.key` are blocked; `.git` exists as a default pattern, but **`.git` is always blocked**, even if you change `blockedPaths` to `[]`.
- `.gitignore` is not blocked by default (it is not a `.git` component).
- On Windows matching is case-insensitive; on other platforms it is case-sensitive.
- `blockedPaths` is checked before workspace path resolution; `workspace_tree` / `file_find` / `file_search` skip matches and do not return them.

`ignoredDirectories` applies to traversal-style tools (`workspace_tree`, `file_find`, `file_search`): directories whose names match are not recursed into and do not appear in results. `.git` is always ignored.

### `tunnel`

`agent-bridge start` reads these fields and starts/stops `tunnel-client`. You do not need to set environment variables.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `provider` | `"openai"` | `openai` | The only currently supported value. |
| `enabled` | boolean | `false` | When `true`, `start` launches `tunnel-client`; `--local` still starts only Bridge. |
| `tunnelId` | string | `""` | Secure MCP Tunnel ID, maximum 512 characters. |
| `runtimeKey` | string | `""` | Plaintext runtime key, maximum 8192 characters. `start` passes it to `tunnel-client` via the child-process environment; it does not enter logs/health/MCP output. |
| `command` | string | `tunnel-client` | The `tunnel-client` executable. `setup` uses/downloads it to `%APPDATA%\agent-bridge\bin` and writes this field; it no longer probes existing paths such as `D:\Tools`. Do not point at a `.cmd` shim; do not add `run` yourself, because `start` executes `tunnel-client run`. |
| `proxy` | string | `""` | Optional HTTP(S) proxy for control-plane traffic; `start` sets it as `CONTROL_PLANE_HTTP_PROXY`. The local MCP channel stays direct so the startup probe does not go through the proxy. |

Health states: `disabled` when `tunnel.enabled=false`; starting/running/abnormal exit are `starting` / `running` / `failed` / `stopped`. `start` prints the tunnel state after startup.

### `logging`

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `level` | `"debug" \| "info" \| "warn" \| "error"` | `info` | Log level. Logs are written to stderr as JSON lines. |

Logs do not record request bodies, request headers, tokens, or runtime keys; sensitive field names are redacted. `debug` should not be interpreted as "sensitive content may be logged".

## 4. Migration (v1/v2/v3 → v4)

- v1: `server`, `tunnel`, `logging`
- v2: adds `workspaces`, `security`
- v3: adds `agents`, `agent.run`
- v4: `tunnel.runtimeKey`, `tunnel.command`; removes `runtimeKeyEnv`

Loading logic:

1. Read `config.json` and parse the JSON.
2. Validate v1/v2/v3 against the corresponding strict schema.
3. Build v4 in memory: keep existing fields; v1/v2 add default `agents` and `agent.run=deny`; v3 discards `runtimeKeyEnv`, sets `runtimeKey` empty, and defaults `command` to `tunnel-client`.
4. **Do not automatically write back to disk**; a plain `load` does not modify the old file.
5. `setup` / the first-run `start` wizard / `init --force` / any `saveConfig` writes v4.

Migration limitations:

- An old v3 configuration cannot recover the key value from `runtimeKeyEnv`; after migration, the first `setup` or `start` requires re-entering the runtime key.
- Migration does not automatically enable the Agent or Tunnel.
- v1 has no workspaces; after migration you need to run `workspace add` again.
- The old configuration's `server.host` must still be loopback only.
- A corrupted configuration or one with unknown fields fails to load; no guesswork repair is performed.

## 5. Strict Validation and Common Errors

Every object is `.strict()`, so the following all fail:

- Extra top-level fields, for example `"unexpected": true`
- Typos under `server`, for example `"allowedHost"` or `"token"`
- Extra fields in a `workspaces` item, for example `"permissions": { "extra": true }`
- Missing `version`
- `version: 5`, `version: "4"`, `version: null`
- `server.host` set to `0.0.0.0`, `192.168.x.x`, `example.com`, or `::`
- `allowedHosts: ["*"]`, `["http://localhost"]`, `[]`
- `authTokenEnv: "MY TOKEN"` or putting a real token in that field
- `tunnel.proxy` set to `ftp://...`, `https://user:pass@proxy...`, or a non-URL
- `tunnel.runtimeKey` containing NUL; `tunnel.command` empty or containing NUL
- Duplicate `workspaces[].id`
- `workspaces[].id` containing uppercase/spaces/an invalid first character
- `permissions.filesystem.read: "approval"` or `permissions.agent.run: "approval"`
- `agents.opencode.command` empty or containing NUL; `mode` not `plan` / `build`; timeout/output/concurrency out of range
- `security.allowOutsideWorkspace: true`
- `blockedPaths` containing an absolute path, `..`, a `!` prefix, or NUL
- `ignoredDirectories` containing `/`, `\`, `.`, or `..`
- Size/count limits out of range

Errors are printed as `ConfigError`. For example:

```text
Invalid Agent Bridge config: server: Unrecognized key: "unexpected"
```

When the configuration file is missing:

```text
Config not found at <path>. Run "agent-bridge init" to create it.
```

JSON syntax errors are reported as `not valid JSON`.

## 6. Environment Variable Overrides

Load order: read and validate `config.json` → (migrate in memory for v1/v2/v3) → apply environment variable overrides → **validate fully again**.

| Environment variable | Effect | Constraint |
| --- | --- | --- |
| `AGENT_BRIDGE_HOME` | Data directory (the directory containing the configuration file) | Non-empty; absolute path recommended |
| `AGENT_BRIDGE_HOST` | Overrides `server.host` | Still only the four loopback values; cannot be relaxed |
| `AGENT_BRIDGE_PORT` | Overrides `server.port` | Must be a decimal integer from 1–65535; `0`, negative numbers, decimals, and non-numbers are rejected |
| `AGENT_BRIDGE_LOG_LEVEL` | Overrides `logging.level` | `debug`, `info`, `warn`, `error` |

Example:

```powershell
$env:AGENT_BRIDGE_HOME = "$env:TEMP\agent-bridge-demo"
$env:AGENT_BRIDGE_HOST = "localhost"
$env:AGENT_BRIDGE_PORT = "18765"
$env:AGENT_BRIDGE_LOG_LEVEL = "debug"

bun src/index.ts start
```

When running `status`/`doctor` in another terminal, set the same `AGENT_BRIDGE_HOME` and port overrides; otherwise they query the default port/configuration.

Environment variables only override the three items above; `allowedHosts`, `authTokenEnv`, `tunnel.*`, `agents.*`, `workspaces`, and `security` cannot be overridden via environment variables. `tunnel.runtimeKey` is stored directly in the configuration, so no tunnel environment variables are needed.

**Note**: `workspace add/list/remove` use `loadConfigFile` and do not apply `AGENT_BRIDGE_HOST` / `AGENT_BRIDGE_PORT` / `AGENT_BRIDGE_LOG_LEVEL` overrides, nor do they write those override values into the configuration. This avoids writing temporary ports/hosts into persistent configuration.

## 7. Workspace CLI

```powershell
bun src/index.ts setup
bun src/index.ts start [--local]
bun src/index.ts tunnel install [--release <tag>] [--force]
bun src/index.ts workspace add <path> [--preset readonly|review|write|coding] [--id <id>] [--name <name>]
bun src/index.ts workspace set <id> --preset <preset>
bun src/index.ts workspace list
bun src/index.ts workspace remove <id>
```

`setup`:

- First-run wizard: tunnel ID, runtime key, OpenCode; setup always uses/downloads the official `tunnel-client` and does not probe existing installation paths. The OpenCode path is detected automatically and only asked for if not found.
- Workspaces are optional: the wizard asks `Add a workspace now?`, defaulting to no; use `workspace add` afterwards.
- Non-interactive is also possible: `--yes --tunnel-id ... --runtime-key ... [--workspace ... --preset ...]`.
- Creates v4 if the configuration does not exist; if it exists, preserves unrelated fields and saves atomically.

`start`:

- When `tunnel.enabled=true`, starts Bridge + `tunnel-client`; `Ctrl+C` stops both.
- `--local` starts only Bridge.
- If the configuration is missing and the process is a TTY, automatically enters the `setup` wizard.

`workspace add`:

- `<path>` must be an existing directory; it is canonicalized to an absolute path.
- `--preset` is recommended: `readonly`, `review`, `write`, `coding`.
- `--preset` cannot be combined with `--write` / `--agent`.
- `--write`: sets `filesystem.write` to `allow`.
- `--agent`: sets `agent.run` to `allow`; it does not automatically enable `agents.opencode.enabled` or change `mode`.
- Default permissions: `filesystem.read=allow`, `filesystem.write=deny`, `git.read=allow`, `agent.run=deny`.
- Preset mapping:

| preset | filesystem.read | filesystem.write | git.read | agent.run |
| --- | --- | --- | --- | --- |
| `readonly` | allow | deny | allow | deny |
| `review` | allow | deny | allow | allow |
| `write` | allow | allow | allow | deny |
| `coding` | allow | allow | allow | allow |

- Rejects filesystem roots, files, missing paths, duplicate canonical paths, duplicate ids, invalid ids, and empty/overlong names.
- On success, prints the workspace id, name, absolute path, and permission summary; the absolute path here appears only in local CLI output and does not enter MCP.

`workspace list`:

- Prints a local table: ID, NAME, AVAILABLE, READ, WRITE, GIT, AGENT, PATH.
- Unavailable workspaces show the reason (such as `path does not exist`, `path is not a directory`, `path is not absolute`), but do not make the command fail.
- Absolute paths appear only in local CLI output.

`workspace remove`:

- Only removes the registration from the configuration; **it does not delete files on disk**.
- An unknown id returns `WORKSPACE_NOT_FOUND`.
- Saves the v4 configuration after removal.

To change permissions, prefer `workspace set <id> --preset <preset>`; there is no need to remove/add first.

## 8. Initialization, Saving, and Permissions

```powershell
bun src/index.ts init          # Create a default v4 configuration
bun src/index.ts init --force  # Overwrite an existing configuration
```

- Refuses to overwrite when a configuration file exists and `--force` is not provided.
- Creates directories with `0700` and the configuration file with `0600` (best effort). Windows `mode` semantics differ from POSIX and cannot be treated as a complete ACL; if strict permissions are needed, restrict them separately with Windows ACLs.
- `init` only writes configuration; it does not start the service, create a token, or install dependencies.
- `saveConfig` uses a same-directory temporary file + rename for atomic writes, and re-runs `parseConfig` validation before writing; the temporary file is created with `0600` and cleaned up on a best-effort basis on failure.
- `start` automatically enters the `setup` wizard when the configuration is missing and the process is a TTY.
- `start` is a foreground process; when `tunnel.enabled=true` it starts/stops `tunnel-client` as well. There is no daemon, Windows service, or automatic restart.
- Configuration is loaded once at startup; changes require a restart. An unexpected exit of `tunnel-client` is not automatically restarted.

## 9. Version and Current Limitations

- Configuration version is `4`; `1` / `2` / `3` are only used for in-memory migration.
- The first Phase 2 slice has `agents.opencode`, but **no** `tasks`, `sessions`, `approval`, or persistent configuration sections; tasks exist only in memory.
- `tunnel.enabled`, `tunnel.tunnelId`, `tunnel.runtimeKey`, and `tunnel.command` drive the tunnel child process for `start`; `start` does not download `tunnel-client` automatically.
- There is no configuration hot reload, config validation command, or config export command; `doctor` reports whether the configuration is valid.
- There is no local TLS configuration option; the local link is HTTP.
- `security` is global, not configured per workspace; workspaces only have `permissions`.
- The Agent's `build` mode is not a security boundary; per-operation approval and an OS sandbox are still unimplemented.
