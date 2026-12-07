# Configuration (v0.8.1 / v6)

The current configuration is a strictly validated JSON file with `version: 6`, containing `server`, `tunnel`, `agents`, `workspaces`, `security`, `approvals`, and `logging`. v6 adds `agents.opencode.desktop` and a workspace `desktop` permission group. Unknown fields, non-loopback hosts, enabling `allowOutsideWorkspace`, invalid permissions, and similar issues all cause loading to fail.

`version: 1` / `2` / `3` / `4` / `5` files can still be loaded: the loader migrates them to v6 **in memory**, but a plain read does not rewrite the file on disk. `init`, `setup`, the first-run `start` wizard, and `workspace add/remove` write v6 when saving. v5 migration disables Desktop Handoff and denies all `desktop` permissions.

**Local convenience mode**: `tunnel.runtimeKey` is stored directly in plaintext in `config.json`, suitable for single-user local use. Do not commit or share this file; Bridge logs, health output, and MCP responses do not contain the key.

**Local approvals**: approval records are plaintext JSON under `<dataDir>/approvals`. They are not encrypted and a same-user process could read or tamper with them. The approval id is a local bearer secret and must not be logged or shared.

## 1. Configuration File Location

| Platform | Default path |
| --- | --- |
| Windows | `%APPDATA%\agent-bridge\config.json` |
| macOS | `~/Library/Application Support/agent-bridge/config.json` |
| Linux | `$XDG_DATA_HOME/agent-bridge/config.json`; when `XDG_DATA_HOME` is unset or not absolute, `~/.local/share/agent-bridge/config.json` |

On Windows, if `%APPDATA%` is unset, it falls back to `~/AppData/Roaming/agent-bridge`.

Use `AGENT_BRIDGE_HOME` to override the data directory (the directory containing the configuration file, approvals, change journals, and trash):

```powershell
$env:AGENT_BRIDGE_HOME = "$env:TEMP\agent-bridge-demo"
# Config path: $env:TEMP\agent-bridge-demo\config.json
# Approvals:   $env:TEMP\agent-bridge-demo\approvals
# ChangeSets:  $env:TEMP\agent-bridge-demo\changesets
# Trash:       $env:TEMP\agent-bridge-demo\trash
# Tasks:       $env:TEMP\agent-bridge-demo\tasks
# Sessions:    $env:TEMP\agent-bridge-demo\sessions
```

`AGENT_BRIDGE_HOME` is trimmed; a relative path technically works, but an absolute path is recommended to avoid resolving to different locations from different working directories. This variable affects config/data directory resolution for `init`, `start`, `status`, `doctor`, and the approval/workspace commands.

### 1.1 Data Directory Contents

Tasks and sessions are **not configuration fields**. They are durable local data under the same `AGENT_BRIDGE_HOME`:

```text
<dataDir>/
  config.json
  approvals/                       # apr_<uuid>.json (plaintext, one-shot)
  changesets/<cs_uuid>/journal.json
  trash/<transactionId>/...
  tasks/<taskId>/
    meta.json                      # status, timing, output, tools, error, ids
    events.ndjson                  # ordered lifecycle/text/tool events
    result.json                    # terminal result
  sessions/<sessionId>.json        # public ags_ id, internal ses_ id, title, mode, status
  handoffs/<handoffId>.json        # Desktop Handoff metadata; no prompt text
```

- Task metadata/results are written atomically; events are append-only NDJSON. Task directories are never pruned automatically.
- Session records are one JSON file per `ags_<uuid>` and are written atomically.
- Prompts are not written to either store. Task logs/results can contain model output or prompt fragments and are sensitive.
- Task statuses are `queued`, `running`, `awaiting_approval`, `cancelling`, `succeeded`, `failed`, `cancelled`, `timed_out`, and `interrupted`. Session statuses are `active`, `running`, `closed`, and `recovery_failed`.
- Neither store is encrypted, and neither is a database. Same-user processes can read the files.
- No `tasks` or `sessions` configuration section exists; storage location follows `AGENT_BRIDGE_HOME`. There is no SQLite.
- With the Agent and Desktop Handoff disabled, the MCP surface is 27 tools; enabling the Agent or Desktop Handoff adds six tools (33); enabling both adds 12 (39).

## 2. Complete Configuration Example

`bun src/index.ts init` generates a default v6 configuration. A simpler approach is usually to run `bun src/index.ts setup` or `bun src/index.ts start` and let the first-run wizard write it. The example below registers a `coding`-like workspace and enables the Agent:

```json
{
  "version": 6,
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
      "maxConcurrent": 1,
      "desktop": {
        "enabled": true,
        "command": "",
        "serverUrl": "",
        "serverPasswordEnv": "",
        "maxHandoffsPerMinute": 5,
        "contentMaxChars": 100000,
        "allowComposerDraftLink": false,
        "draftLinkMaxChars": 4000,
        "openTimeoutMs": 5000
      }
    }
  },
  "workspaces": [
    {
      "id": "example",
      "name": "Example Project",
      "path": "C:/path/to/project",
      "permissions": {
        "filesystem": {
          "read": "allow",
          "write": "allow",
          "copy": "allow",
          "move": "approval",
          "delete": "approval"
        },
        "git": {
          "read": "allow",
          "stage": "deny",
          "commit": "deny"
        },
        "agent": {
          "plan": "allow",
          "build": "approval"
        },
        "command": {
          "profiles": "deny",
          "arbitrary": "deny"
        },
        "artifact": {
          "read": "allow",
          "upload": "approval"
        },
        "desktop": {
          "create": "allow",
          "draft": "allow",
          "open": "allow",
          "read": "allow"
        }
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
    "maxTreeEntries": 500,
    "maxBatchChanges": 50,
    "maxBatchBytes": 4194304,
    "maxContextBytes": 65536
  },
  "approvals": {
    "enabled": true,
    "ttlSeconds": 300
  },
  "logging": {
    "level": "info"
  }
}
```

Do not add comments to the JSON; the loader does not accept them. Field names are case-sensitive. Except for `version`, the top-level sections may be omitted and the schema fills in defaults; `version` must be present and equal to `5`.

## 3. Field Semantics

### `version`

- Type: `5` (current version).
- Required. The loader also accepts `1` / `2` / `3` / `4` / `5` and migrates them to v6 in memory; other values, missing values, and the string `"6"` are rejected.
- Saving always writes `5`; do not silently accept unknown structures.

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
| `permissions` | object | No | v6 permission object; when omitted, all defaults below apply. |

#### Workspace Paths

- `workspace add` canonicalizes the path via `realpath`, rejecting files, missing paths, filesystem roots, and duplicate canonical paths.
- Manual configuration is not canonicalized automatically; `WorkspaceManager` runs `realpath` at construction. If the path is not absolute, does not exist, is not a directory, or is a filesystem root, the workspace is marked unavailable instead of failing the entire service startup.
- The same canonical path can only be registered once in the CLI; the schema itself only rejects duplicate ids, not duplicate paths. Manual configuration can contain duplicate paths (with different ids), but this is not recommended.
- MCP `workspace_list` / `workspace_info` / `workspace_status` / `workspace_context` return only basename labels and no absolute paths; the local CLI `workspace list` prints paths for user confirmation.
- The local Web UI (served by `agent-bridge start` by default) workspace administration canonicalizes paths, rejects duplicates/filesystem roots, validates the full v6 permission matrix, writes `config.json`, and calls `WorkspaceManager.applyConfig()` so new operations use the change immediately. It displays the configured absolute path only in the token-protected local admin page.
- UI workspace deletion removes the registration only; files are never deleted. Delete and path changes are blocked while active tasks or non-closed sessions exist. Other configuration sections remain startup-only.

#### `permissions` (v6)

```json
{
  "filesystem": {
    "read": "allow",
    "write": "deny",
    "copy": "deny",
    "move": "deny",
    "delete": "deny"
  },
  "git": {
    "read": "allow",
    "stage": "deny",
    "commit": "deny"
  },
  "agent": {
    "plan": "deny",
    "build": "deny"
  },
  "command": {
    "profiles": "deny",
    "arbitrary": "deny"
  },
  "artifact": {
    "read": "allow",
    "upload": "deny"
  }
}
```

Every permission value is one of:

| Value | Meaning |
| --- | --- |
| `allow` | Execute immediately (subject to path safety, hashes, size limits, and other controls). |
| `deny` | Reject with `PERMISSION_DENIED`. |
| `approval` | Do not execute. Create a pending local approval and return `APPROVAL_REQUIRED`; retry with `approvalId` after local approval. |

Read permissions are **allow/deny only**:

- `filesystem.read`, `git.read`, and `artifact.read` do **not** support `approval`; the schema rejects it.
- There is no "read once with approval" flow. Use the workspace `deny` policy to block reads entirely.
- `command.arbitrary` must always be `deny`; `allow` and `approval` are rejected.

`approval` is supported for `filesystem.write`, `filesystem.copy`, `filesystem.move`, `filesystem.delete`, `git.stage`, `git.commit`, `agent.plan`, `agent.build`, `desktop.create`, `desktop.draft`, `desktop.open`, `command.profiles`, and `artifact.upload` (the Git/command/artifact fields are reserved until a later phase).

Direct `file_write` and `file_patch` honor `filesystem.write=approval`: they accept `approvalId`, return `APPROVAL_REQUIRED` with `{ approvalId, paramsHash }` when no approval is supplied, and consume a one-shot approval bound to the exact path/content/hash/edit parameters. `file_apply_changes` checks write/copy/move/delete per change and consumes one approval for the whole ChangeSet; internally it marks the set authorized so the nested single-file write/patch does not double-consume.

Defaults and current enforcement:

| Category.action | Default | Enforced by |
| --- | --- | --- |
| `filesystem.read` | `allow` | File read/tree/find/search/stat, batch read, context, status. **Allow/deny only.** |
| `filesystem.write` | `deny` | `file_write`, `file_patch`, ChangeSet write/patch. May use `approval`. |
| `filesystem.copy` | `deny` | ChangeSet copy. May use `approval`. |
| `filesystem.move` | `deny` | ChangeSet move. May use `approval`. |
| `filesystem.delete` | `deny` | ChangeSet delete. May use `approval`. |
| `git.read` | `allow` | `git_status`, `git_diff`, `git_log`, `git_show`, `git_branch_list`. **Allow/deny only.** |
| `git.stage` | `deny` | **Reserved. No Git stage/write tool exists.** May use `approval` for a future phase. |
| `git.commit` | `deny` | **Reserved. No Git commit/write tool exists.** May use `approval` for a future phase. |
| `agent.plan` | `deny` | `agent_run` with plan mode (default mode). May use `approval`. |
| `agent.build` | `deny` | `agent_run` with build mode. May use `approval`. |
| `desktop.create` | `deny` | `agent_native_session_create` / native handoff session creation. May use `approval`. |
| `desktop.draft` | `deny` | `agent_native_session_set_draft` / handoff queue, draft or file fallback. May use `approval`. |
| `desktop.open` | `deny` | `agent_native_session_open` / handoff desktop navigation request. May use `approval`. |
| `desktop.read` | `deny` | `agent_native_session_info`. **Allow/deny only.** |
| `command.profiles` | `deny` | **Reserved. No command tools exist.** May use `approval` for a future phase. |
| `command.arbitrary` | `deny` | **Must always be `deny`; `allow`/`approval` is rejected by the schema.** |
| `artifact.read` | `allow` | **Reserved. No artifact tools exist.** **Allow/deny only.** |
| `artifact.upload` | `deny` | **Reserved. No artifact tools exist.** May use `approval` for a future phase. |

Notes:

- `workspace add --preset readonly|review|write|coding` is the recommended approach; `workspace set <id> --preset ...` can modify an existing workspace.
- `workspace add --write` grants `filesystem.write=allow` **and** `filesystem.copy=allow`; move/delete stay `deny`.
- `workspace add --agent` grants `agent.plan=allow` only; build stays `deny`. It does not enable `agents.opencode.enabled` or change the configured mode.
- `--preset` cannot be combined with `--write` or `--agent`.
- Permissions only determine whether an operation may execute; they do not change path safety, blocked paths, size limits, Git read-only hardening, ChangeSet recovery limits, or the Agent's OS permissions.
- `command.*` and `artifact.*` are configuration placeholders for later phases. Do not assume a tool exists because a permission field exists.
- `agent.build=approval` authorizes the Agent task, not each OpenCode tool. OpenCode build still auto-approves its own file/shell tools.

### `agents`

`agents.opencode` controls the OpenCode adapter. It is disabled by default; when disabled, `agent_list` still lists the adapter, but `agent_run` returns `AGENT_DISABLED`.

| Field | Type | Default | Constraint/Description |
| --- | --- | --- | --- |
| `enabled` | boolean | `false` | Only when enabled is a runnable adapter instantiated. |
| `command` | string | `opencode` | 1–4096 characters, no NUL. Must be an executable; on Windows do not point at an npm `.cmd` shim. |
| `model` | string | `""` | 0–200 characters, no NUL. When empty, OpenCode's own default model is used; the format is determined by OpenCode, for example `provider/model`. |
| `mode` | `"plan" \| "build"` | `"plan"` | Default mode for `agent_run`; a task may override it with `mode`. `plan` is read-only; `build` is local code execution. |
| `timeoutMs` | integer | `600000` | 10,000–7,200,000 milliseconds. The process tree is terminated after timeout. |
| `maxOutputBytes` | integer | `1048576` | 1,024–4,194,304 bytes; final text limit. |
| `maxConcurrent` | integer | `1` | 1–4; the TaskManager's global limit on running tasks. Additional submissions are queued FIFO, not rejected. |

Key behavior:

- `mode: "plan"` runs with OpenCode `--agent plan`; it has been verified with `opencode-cli 2.4.4` that it does not write files, but it is **not an OS sandbox** and may still read files outside the workspace.
- `mode: "build"` runs with `--agent build`; non-interactive `run` auto-approves OpenCode's file and shell tools (directly verified with 2.4.4), so it must only be enabled for trusted workspaces.
- `agent_run` may pass `mode: "plan" | "build"` per task. The TaskManager checks `agent.plan` or `agent.build`; when the policy is `approval`, a local approval is required.
- `--auto` is not passed; but `build` itself already auto-approves tools in non-interactive mode.
- The child process inherits the environment needed by the model provider, but removes `AGENT_BRIDGE_*`, `CONTROL_PLANE_API_KEY`, `NODE_OPTIONS`, `NODE_PATH`, `BUN_OPTIONS`, and the actual variable name specified by `server.authTokenEnv`.
- Each workspace must also allow the selected mode; otherwise `agent_run` returns `PERMISSION_DENIED` or `APPROVAL_REQUIRED`.
- `agents` is read when Bridge starts; changes require restarting Bridge. OpenCode's own configuration may hot-reload, but Bridge does not re-read `agents`.
- Enabling the Agent also registers six `agent_session_*` tools; enabling Desktop Handoff registers six `agent_native_session_*` tools. With either switch off, only the corresponding tools are exposed; with both on, 39 tools are exposed.
- Tasks are persisted per task under `<dataDir>/tasks`; a restart marks active tasks `interrupted` and never retries them. Prompts are not persisted.
- Bridge sessions are persisted under `<dataDir>/sessions`. A session has a public `ags_<uuid>` id and an internal native `ses_<uuid>` id; only the public id is returned. A session allows one active task at a time and does not auto-resume after restart.
- Managed session tasks pass `--session <ses_id>` to OpenCode; one-off `agent_run` tasks still pass `--archived`. Real native-session resume is not verified.
- Task/session storage is not pruned automatically, and there is no SQLite/database.

### `agents.opencode.desktop`

Desktop Handoff is disabled by default. It connects to the **running** OpenCode Desktop background service; Bridge does not start an isolated `opencode serve` process.

| Field | Type | Default | Constraint/Description |
| --- | --- | --- | --- |
| `enabled` | boolean | `false` | Registers six Desktop Handoff tools. Independent of `agents.opencode.enabled`. |
| `command` | string | `""` | Optional Desktop executable path. Empty means auto-detect (`%LOCALAPPDATA%\Programs\ai.opencode.desktop\OpenCode.exe` on Windows, `/Applications/OpenCode.app/...` on macOS). |
| `serverUrl` | string | `""` | Optional explicit loopback HTTP URL. Empty means the official state discovery file. Non-loopback URLs are rejected. |
| `serverPasswordEnv` | string | `""` | Environment variable name containing the Basic-auth password for an explicit server; never a secret value. |
| `maxHandoffsPerMinute` | integer | `5` | 1–60; in-process rate limit per workspace. |
| `contentMaxChars` | integer | `100000` | 1,024–200,000; handoff content limit. |
| `allowComposerDraftLink` | boolean | `false` | Opt-in for the experimental `opencode://new-session?...&prompt=...` path. Full prompt content enters a URL and may be logged; not a native session draft. |
| `draftLinkMaxChars` | integer | `4000` | 512–8,000; maximum content for the opt-in deep link. |
| `openTimeoutMs` | integer | `5000` | 1,000–30,000; launcher spawn timeout. |

Discovery file: `%USERPROFILE%\.local\state\opencode\service.json` or `$XDG_STATE_HOME/opencode/service.json`; it contains a local service URL and password. The password is never logged or returned. Native `ses_...` ids are bearer handles. Composer draft write for an existing session and navigation confirmation are not available in OpenCode Desktop 2.4.x; see [`mcp-tools.md`](mcp-tools.md) section 35. Project ids are resolved per handoff: a stale `/api/location` hint after `git init`/the first commit is not treated as authoritative, and the created session's directory and `projectID` are validated before any queue write.

### `approvals`

| Field | Type | Default | Constraint/Description |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | When `false`, approval-required ChangeSet operations fail with `APPROVAL_DISABLED`; direct `file_write`/`file_patch` and Agent approval requests fail with `APPROVAL_REQUIRED` because local approvals are unavailable. |
| `ttlSeconds` | integer | `300` | 30–3600 seconds. Pending/approved records expire after this TTL; expired records cannot be approved or consumed. |

Approval records are stored under `<dataDir>/approvals`, one JSON file per request named `apr_<uuid>.json`. The directory is `0700` and files are `0600` best effort. The store is **not encrypted** and same-user processes can read or tamper with it.

Approval statuses are `pending`, `approved`, `denied`, `expired`, and `used`. Consumption is one-shot and requires the exact `paramsHash`.

- Direct `file_write` approval binds path, content, `expectedHash` (if any), and `createParents`.
- Direct `file_patch` approval binds path, `expectedHash`, and the ordered edits.
- `file_apply_changes` approval binds the canonical ordered ChangeSet (one approval for the whole set); nested single-file operations do not consume a second approval.
- Agent approval binds workspace/agent/mode/prompt.
- `agent.plan`/`agent.build`, file write/copy/move/delete, and the reserved Git stage/commit and command/artifact fields may use approval; read permissions do not.

The approval id is a bearer secret and should not be logged or shared.

CLI:

```powershell
agent-bridge approvals list [--status pending|approved|denied|expired|used]
agent-bridge approvals show <apr_id>
agent-bridge approvals approve <apr_id>
agent-bridge approvals deny <apr_id>
```

With the local Web UI (served by default), the same records can be listed and approved/denied; it is not a configuration field and has no audit/attribution. See [`web-ui.md`](web-ui.md).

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
  "maxTreeEntries": 500,
  "maxBatchChanges": 50,
  "maxBatchBytes": 4194304,
  "maxContextBytes": 65536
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
| `maxBatchChanges` | integer | `50` | 1–200; maximum changes in one `file_apply_changes`. |
| `maxBatchBytes` | integer | `4194304` (4 MiB) | 1024–16,777,216 (1 KiB–16 MiB); total non-delete content bytes in one ChangeSet. |
| `maxContextBytes` | integer | `65536` (64 KiB) | 1024–1,048,576 (1 KiB–1 MiB); default content budget for one `workspace_context` page. |

`blockedPaths` and `.git` behavior:

- Matching is against workspace-relative POSIX paths; patterns without `/` match the basename, and patterns with `/` match the relative path.
- By default `.env`, `.env.*`, `**/*.pem`, and `**/*.key` are blocked; `.git` exists as a default pattern, but **`.git` is always blocked**, even if you change `blockedPaths` to `[]`.
- `.gitignore` is not blocked by default (it is not a `.git` component).
- On Windows matching is case-insensitive; on other platforms it is case-sensitive.
- `blockedPaths` is checked before workspace path resolution; `workspace_tree` / `file_find` / `file_search` skip matches and do not return them. `workspace_context` reports blocked explicit/instruction candidates as per-file errors or skips missing implicit files.

`ignoredDirectories` applies to traversal-style tools (`workspace_tree`, `file_find`, `file_search`): directories whose names match are not recursed into and do not appear in results. `.git` is always ignored. `workspace_context` does not traverse directories, so it does not use this list for discovery; FileService still enforces blocked paths.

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

Logs do not record request bodies, request headers, tokens, runtime keys, approval ids, prompts, or file content; sensitive field names are redacted. `debug` should not be interpreted as "sensitive content may be logged".

## 4. Migration (v1/v2/v3/v4/v5 → v6)

Version history:

- v1: `server`, `tunnel`, `logging`
- v2: adds `workspaces`, `security`
- v3: adds `agents`, `agent.run`
- v4: `tunnel.runtimeKey`, `tunnel.command`; removes `runtimeKeyEnv`
- v5: granular `allow`/`deny`/`approval` permissions, `approvals`, `maxBatchChanges`, `maxBatchBytes`, `maxContextBytes`
- v6: `agents.opencode.desktop`, workspace `desktop` permissions (`create`, `draft`, `open`, `read`)

v5 → v6 migration:

- `agents.opencode.desktop` defaults to disabled with the defaults documented above.
- Every workspace gets `desktop: { create: "deny", draft: "deny", open: "deny", read: "deny" }`.
- Existing v5 permissions are preserved; no existing file/Git/Agent permission is widened.

v4 → v5 workspace migration:

- `filesystem.read` and `filesystem.write` are preserved.
- `filesystem.copy`, `filesystem.move`, and `filesystem.delete` default to `deny`.
- `git.read` is preserved; `git.stage` and `git.commit` default to `deny`.
- `agent.run=deny` → `agent.plan=deny`, `agent.build=deny`.
- `agent.run=allow` + configured `mode=plan` → `agent.plan=allow`, `agent.build=deny`.
- `agent.run=allow` + configured `mode=build` → `agent.plan=allow`, `agent.build=approval`.
- `command.profiles`/`command.arbitrary` default to `deny`; `artifact.read` defaults to `allow`; `artifact.upload` defaults to `deny`.
- `approvals` defaults to `{ "enabled": true, "ttlSeconds": 300 }`.

v1/v2/v3:

- v1 keeps `server`/`tunnel`/`logging`; adds default `agents`, empty `workspaces`, default `security`, and default `approvals`.
- v2 keeps workspaces/security; adds default `agents` (plan mode) and applies the v4→v5 workspace mapping with `agent.run=deny`.
- v3 keeps `agents` and applies the mode-aware mapping (`agent.run` + `mode=build` → `agent.build=approval`).
- v2/v3 `runtimeKeyEnv` is discarded; `runtimeKey` becomes empty and `command` defaults to `tunnel-client`. The key value cannot be recovered and must be re-entered.

Loading logic:

1. Read `config.json` and parse the JSON.
2. Validate the matching strict version schema.
3. Build v6 in memory (v5 first if needed, then v6).
4. **Do not automatically write back to disk**; a plain load does not modify the old file.
5. `setup` / the first-run `start` wizard / `init --force` / any `saveConfig` writes v6.

Migration limitations:

- An old v3 configuration cannot recover the key value from `runtimeKeyEnv`; after migration, the first `setup` or `start` requires re-entering the runtime key.
- Migration does not automatically enable the Agent or Tunnel.
- v1 has no workspaces; after migration you need to run `workspace add` again.
- v5-only fields (for example `filesystem.copy`, `agent.plan`, `approvals`, `maxBatchChanges`) are rejected inside a v4 file; they must not silently be accepted by the v4 schema.
- The old configuration's `server.host` must still be loopback only.
- A corrupted configuration or one with unknown fields fails to load; no guesswork repair is performed.

## 5. Strict Validation and Common Errors

Every object is `.strict()`, so the following all fail:

- Extra top-level fields, for example `"unexpected": true`
- Typos under `server`, for example `"allowedHost"` or `"token"`
- Extra fields in a `workspaces` item, for example `"permissions": { "extra": true }`
- Extra fields under `approvals`, for example `"storePath"`
- Missing `version`
- `version: 6`, `version: "5"`, `version: null`
- `server.host` set to `0.0.0.0`, `192.168.x.x`, `example.com`, or `::`
- `allowedHosts: ["*"]`, `["http://localhost"]`, `[]`
- `authTokenEnv: "MY TOKEN"` or putting a real token in that field
- `tunnel.proxy` set to `ftp://...`, `https://user:pass@proxy...`, or a non-URL
- `tunnel.runtimeKey` containing NUL; `tunnel.command` empty or containing NUL
- Duplicate `workspaces[].id`
- `workspaces[].id` containing uppercase/spaces/an invalid first character
- A permission value outside `allow` / `deny` / `approval`; `filesystem.read`/`git.read`/`artifact.read` set to `approval`; `command.arbitrary` set to `allow` or `approval`
- `agents.opencode.command` empty or containing NUL; `mode` not `plan` / `build`; timeout/output/concurrency out of range
- `security.allowOutsideWorkspace: true`
- `blockedPaths` containing an absolute path, `..`, a `!` prefix, or NUL
- `ignoredDirectories` containing `/`, `\`, `.`, or `..`
- `maxBatchChanges` outside 1–200; `maxBatchBytes` outside 1 KiB–16 MiB; `maxContextBytes` outside 1 KiB–1 MiB
- `approvals.ttlSeconds` outside 30–3600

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

Load order: read and validate `config.json` → (migrate in memory for v1/v2/v3/v4) → apply environment variable overrides → **validate fully again**.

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

Environment variables only override the three items above; `allowedHosts`, `authTokenEnv`, `tunnel.*`, `agents.*`, `workspaces`, `security`, and `approvals` cannot be overridden via environment variables. `tunnel.runtimeKey` is stored directly in the configuration, so no tunnel environment variables are needed.

**Note**: `workspace` and `approvals` commands use `loadConfigFile` and do not apply `AGENT_BRIDGE_HOST` / `AGENT_BRIDGE_PORT` / `AGENT_BRIDGE_LOG_LEVEL` overrides, nor do they write those override values into the configuration.

## 7. Workspace and Approval CLI

```powershell
bun src/index.ts setup
bun src/index.ts start [--local]
bun src/index.ts tunnel install [--release <tag>] [--force]
bun src/index.ts workspace add <path> [--preset readonly|review|write|coding] [--id <id>] [--name <name>] [--write] [--agent]
bun src/index.ts workspace set <id> --preset <preset>
bun src/index.ts workspace list
bun src/index.ts workspace remove <id>
bun src/index.ts approvals list [--status <status>]
bun src/index.ts approvals show <id>
bun src/index.ts approvals approve <id>
bun src/index.ts approvals deny <id>
```

`setup`:

- First-run wizard: tunnel ID, runtime key, OpenCode; setup always uses/downloads the official `tunnel-client` and does not probe existing installation paths. The OpenCode path is detected automatically and only asked for if not found.
- Workspaces are optional: the wizard asks `Add a workspace now?`, defaulting to no; use `workspace add` afterwards.
- Non-interactive is also possible: `--yes --tunnel-id ... --runtime-key ... [--workspace ... --preset ...]`.
- Creates v6 if the configuration does not exist; if it exists, preserves unrelated fields and saves atomically.

`start`:

- When `tunnel.enabled=true`, starts Bridge + `tunnel-client`; `Ctrl+C` stops both.
- `--local` starts only Bridge.
- If the configuration is missing and the process is a TTY, automatically enters the `setup` wizard.
- Runs ChangeSet startup recovery before accepting requests.

`workspace add`:

- `<path>` must be an existing directory; it is canonicalized to an absolute path.
- `--preset` is recommended: `readonly`, `review`, `write`, `coding`.
- `--preset` cannot be combined with `--write` / `--agent`.
- `--write`: sets `filesystem.write=allow` and `filesystem.copy=allow`; move/delete stay `deny`.
- `--agent`: sets `agent.plan=allow`; build stays `deny`; it does not automatically enable `agents.opencode.enabled` or change `mode`.
- Default permissions: `filesystem.read=allow`, all other filesystem actions deny, `git.read=allow`, `git.stage/commit=deny`, `agent.plan/build=deny`, `desktop.create/draft/open/read=deny`, `command.*=deny`, `artifact.read=allow`, `artifact.upload=deny`.
- Preset mapping:

| preset | FS read | FS write | FS copy | FS move | FS delete | Agent plan | Agent build | Artifact upload |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `readonly` | allow | deny | deny | deny | deny | deny | deny | deny |
| `review` | allow | deny | deny | deny | deny | allow | deny | deny |
| `write` | allow | allow | allow | deny | deny | deny | deny | allow |
| `coding` | allow | allow | allow | approval | approval | allow | approval | approval |

- `git.read` and `artifact.read` are `allow` in every preset; `git.stage`, `git.commit`, `command.profiles`, and `command.arbitrary` are `deny` in every preset. `review` and `coding` grant `desktop.create/draft/open/read=allow`; `readonly` and `write` deny them. `--desktop-handoff` grants the group explicitly.
- Rejects filesystem roots, files, missing paths, duplicate canonical paths, duplicate ids, invalid ids, and empty/overlong names.
- On success, prints the workspace id, name, absolute path, and permission summary; the absolute path here appears only in local CLI output and does not enter MCP.

`workspace list`:

- Prints a local table with availability and permission values.
- Unavailable workspaces show the reason (such as `path does not exist`, `path is not a directory`, `path is not absolute`), but do not make the command fail.
- Absolute paths appear only in local CLI output.

`workspace remove`:

- Only removes the registration from the configuration; **it does not delete files on disk, approval records, change journals, or trash**.
- An unknown id returns `WORKSPACE_NOT_FOUND`.
- Saves the v6 configuration after removal.

`approvals`:

- `list` sorts newest first and marks stale pending/approved records expired. `--status` filters by one of `pending`, `approved`, `denied`, `expired`, `used`.
- `approve` approves a pending request once; approving an already-approved request is idempotent. Denied/expired/used requests cannot be approved.
- `deny` marks a pending/approved request denied; an already-denied request is idempotent.
- Approval ids must match `apr_<uuid>`. Unknown or malformed ids return `APPROVAL_NOT_FOUND` without exposing paths.
- Approval records and ids are local secrets; do not log or share them.

## 8. Initialization, Saving, and Permissions

```powershell
bun src/index.ts init          # Create a default v6 configuration
bun src/index.ts init --force  # Overwrite an existing configuration
```

- Refuses to overwrite when a configuration file exists and `--force` is not provided.
- Creates directories with `0700` and the configuration file with `0600` (best effort). Windows `mode` semantics differ from POSIX and cannot be treated as a complete ACL; if strict permissions are needed, restrict them separately with Windows ACLs.
- `init` only writes configuration; it does not start the service, create a token, or install dependencies.
- `saveConfig` uses a same-directory temporary file + rename for atomic writes, and re-runs `parseConfig` validation before writing; the temporary file is created with `0600` and cleaned up on a best-effort basis on failure.
- `start` automatically enters the `setup` wizard when the configuration is missing and the process is a TTY.
- `start` is a foreground process; when `tunnel.enabled=true` it starts/stops `tunnel-client` as well. There is no daemon, Windows service, or automatic restart.
- Configuration is loaded once at startup; changes require a restart, **except workspace registration/permissions edited through the local Web UI**, which are saved to `config.json` and applied immediately to new operations via `WorkspaceManager.applyConfig()`. External workspace config edits can be applied with the UI’s “Reload config” (`workspaces.reload`). An unexpected exit of `tunnel-client` is not automatically restarted.

## 9. Version and Current Limitations

- Configuration version is `6`; `1` / `2` / `3` / `4` / `5` are only used for in-memory migration. v0.5.0 added `agents.opencode.desktop` and the workspace `desktop` permission group; v0.6.0, v0.7.0, and v0.8.0 add **no configuration fields**. The optional Windows tray has its own `%APPDATA%\AgentBridgeTray\settings.ini` and does not edit `config.json`.
- The local Web UI is served by `agent-bridge start` by default; `--no-ui` disables it. It is not a configuration section and cannot be enabled/disabled persistently through `config.json`. See [`web-ui.md`](web-ui.md).
- `agents.opencode`, local `approvals`, ChangeSet limits, workspace status/context, task persistence, and Bridge sessions are implemented.
- `git.stage`/`git.commit`, `command.profiles`, and `artifact.read`/`artifact.upload` are permission placeholders. **No Git write/stage/commit, command, artifact, audit, or event tool exists.**
- There is no `tasks`, `sessions`, `audit`, `events`, or `commandProfiles` configuration section. Task/session data is stored under `<dataDir>`; there is no SQLite or task database.
- Task/session storage has no disk retention/pruning configuration; `maxTasks` and the 1-hour retention are in-memory only. Task output/logs/results and session records are plaintext and may be sensitive; prompts are not persisted.
- `tunnel.enabled`, `tunnel.tunnelId`, `tunnel.runtimeKey`, and `tunnel.command` drive the tunnel child process for `start`; `start` does not download `tunnel-client` automatically.
- There is no general configuration hot reload, config validation command, or config export command; `doctor` reports whether the configuration is valid. The Web UI workspace admin is the exception: it applies the workspace section live via `WorkspaceManager.applyConfig()`, while server/tunnel/Agent/approval/security sections remain startup-only.
- There is no local TLS configuration option; the local link is HTTP.
- `security` is global, not configured per workspace; workspaces only have `permissions`.
- Local approvals are plaintext, one-shot, and TTL-bound. There is no approval signature, audit trail, or multi-user attribution. The opt-in local Web UI provides a limited approve/deny view, not a complete approval console.
- The Agent's `build` mode is not a security boundary; `agent.build=approval` authorizes a task but does not sandbox OpenCode.
