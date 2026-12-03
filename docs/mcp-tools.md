# MCP Tools (Phase 2)

The Phase 2 first slice registers **17 tools**: `bridge_health`, 3 workspace tools, 6 file tools, 3 read-only Git tools, and 4 Agent tools. There are no resources, prompts, sampling, or elicitation.

All path parameters must be **workspace-relative paths**; MCP success/error output from file/Git tools must not contain absolute host paths. Agent output replaces known workspace roots, but model-generated content must still be treated as untrusted data.

## 1. Transport and General Conventions

| Item | Value |
| --- | --- |
| Endpoint | `http://127.0.0.1:8765/mcp` (default) |
| Transport | MCP Streamable HTTP |
| Modern protocol | MCP `2026-07-28` |
| 2025-era clients | Stateless compatibility |
| Health endpoint | `GET/HEAD http://127.0.0.1:8765/health` |
| Authentication | Optional `X-Agent-Bridge-Token` (when the `authTokenEnv` environment variable exists) |
| Tool count | 17 |

The server creates a new `McpServer` for every HTTP request; tool calls themselves are stateless. The SDK's `maxToolInputElements` is 10,000, limiting the total number of array elements and object members in the `arguments` of a single `tools/call`.

### 1.1 Success Results

All tools return the following on success:

```json
{
  "content": [
    {
      "type": "text",
      "text": "{\"...\":\"...\"}"
    }
  ],
  "structuredContent": {
    "...": "..."
  }
}
```

`content[0].text` is the JSON string of `structuredContent`; clients that only support text content can also read it. Every tool has a strict `outputSchema`; `structuredContent` is validated against that schema.

### 1.2 Error Results

Business errors are converted from `BridgeError` to:

```json
{
  "content": [
    {
      "type": "text",
      "text": "{\"error\":{\"code\":\"PATH_BLOCKED\",\"message\":\"Path is blocked by the workspace security policy.\"}}"
    }
  ],
  "isError": true
}
```

- Error results have **no** `structuredContent`.
- The MCP error payload contains only `code` and `message`; internal `FileServiceError.details` (such as `currentHash`, `index`, `count`) do not appear in the MCP JSON. To obtain the current hash, call `file_stat` / `file_read` again.
- If the error message contains drive-letter/absolute-path characteristics, `tool-result.ts` replaces the message with `The operation failed.` while preserving `code`.
- Inputs that do not match the schema are rejected by the SDK/protocol before reaching the handler; no filesystem access occurs.

Common business error codes:

| code | Meaning |
| --- | --- |
| `WORKSPACE_NOT_FOUND` | Workspace id is not registered |
| `WORKSPACE_UNAVAILABLE` | Workspace was unavailable at startup |
| `WORKSPACE_CHANGED` | Workspace path was moved/replaced after startup |
| `PERMISSION_DENIED` | Workspace permission is `deny` |
| `INVALID_PATH` | Invalid path format (absolute, drive letter, UNC, control characters, etc.) |
| `PATH_OUTSIDE_WORKSPACE` | `..` or realpath escapes the workspace |
| `PATH_BLOCKED` | Matches blocked paths or `.git` |
| `SYMLINK_NOT_ALLOWED` | A path component is a symlink/junction |
| `NOT_FOUND` | Path does not exist |
| `NOT_A_DIRECTORY` | Expected a directory but got a file |
| `NOT_A_FILE` | Expected a regular file but got a directory/other type |
| `INVALID_ARGUMENT` | Invalid argument value |
| `INVALID_HASH` | `expectedHash` is not 64 hexadecimal characters |
| `HASH_REQUIRED` | Overwriting an existing file without providing `expectedHash` |
| `HASH_MISMATCH` | `expectedHash` does not match the current content |
| `FILE_TOO_LARGE` | File/content exceeds `maxFileBytes` |
| `BINARY_FILE` | File contains NUL bytes and is rejected as binary |
| `FILE_READ_FAILED` | Read failed (raw OS error not exposed) |
| `WRITE_FAILED` | Write failed |
| `INVALID_PATTERN` | Invalid glob pattern |
| `INVALID_PATCH` | Invalid edit structure (empty `oldText`, too many edits, etc.) |
| `PATCH_NOT_APPLIED` | An `oldText` was not found |
| `PATCH_AMBIGUOUS` | An `oldText` matched multiple places without `replaceAll` |
| `NOT_A_GIT_REPOSITORY` | Workspace is not a Git repository |
| `GIT_ROOT_MISMATCH` | Workspace is not the repository root, or `.git` is a link |
| `GIT_COMMAND_FAILED` | Git execution failed/timed out/Git is unavailable |
| `GIT_OUTPUT_TOO_LARGE` | Git output exceeds the configured limit |
| `AGENT_NOT_FOUND` | `agentId` is not registered |
| `AGENT_DISABLED` | The adapter exists but `enabled=false` |
| `AGENT_BUSY` | `maxConcurrent` or the task limit has been reached |
| `AGENT_SHUTDOWN` | The service is shutting down and cannot accept new tasks |
| `AGENT_COMMAND_NOT_FOUND` | `agents.opencode.command` cannot be found |
| `AGENT_START_FAILED` | Agent process failed to start |
| `AGENT_PROVIDER_ERROR` | Model provider/agent returned an error |
| `AGENT_TIMEOUT` | Task exceeded `agents.opencode.timeoutMs` |
| `AGENT_OUTPUT_LIMIT` | Text or raw event stream exceeded the limit |
| `AGENT_CANCELLED` | Task was cancelled |
| `AGENT_FAILED` | Agent exited non-zero or another failure occurred |
| `TASK_NOT_FOUND` | Task id does not exist (or has been evicted) |
| `INTERNAL_ERROR` | Unexpected exception (response contains no details) |

### 1.3 Annotations

Read-only tools (13, including `agent_list` and `agent_task_status`):

```json
{
  "readOnlyHint": true,
  "destructiveHint": false,
  "idempotentHint": true,
  "openWorldHint": false
}
```

File-writing tools (`file_write`, `file_patch`):

```json
{
  "readOnlyHint": false,
  "destructiveHint": true,
  "idempotentHint": false,
  "openWorldHint": false
}
```

`agent_run`:

```json
{
  "readOnlyHint": false,
  "destructiveHint": true,
  "idempotentHint": false,
  "openWorldHint": true
}
```

`agent_task_cancel`:

```json
{
  "readOnlyHint": false,
  "destructiveHint": false,
  "idempotentHint": true,
  "openWorldHint": false
}
```

`destructiveHint: true` means files may be overwritten or local Agent operations may be triggered; Bridge still has no file-deletion tools. `agent_run`'s `openWorldHint: true` means it invokes the local Agent and its model provider.

### 1.4 Permissions and Paths

| Tool group | Required permission |
| --- | --- |
| `bridge_health`, `workspace_list`, `workspace_info` | None |
| `workspace_tree`, `file_read`, `file_find`, `file_search`, `file_stat` | `filesystem.read = allow` |
| `file_write`, `file_patch` | `filesystem.write = allow` |
| `git_status`, `git_diff`, `git_log` | `git.read = allow` |
| `agent_run` | `agent.run = allow` |
| `agent_list`, `agent_task_status`, `agent_task_cancel` | None (the task id itself is the access credential) |

Path rules (all file/Git tools):

- Accepts only paths relative to the workspace root; Windows backslashes are normalized to `/`.
- Rejects absolute POSIX paths, Windows drive/drive-relative paths, UNC, `file:` URLs, `~`, and control characters (including NUL).
- Rejects `..` traversal; the final `realpath` must still be inside the workspace.
- Every existing path component is checked with `lstat`; symbolic links and Windows junctions are always rejected.
- `.git` components are always blocked; by default `.env`, `.env.*`, `**/*.pem`, and `**/*.key` are also blocked.
- On Windows, path segments containing `:` are rejected (to prevent NTFS alternate data streams).
- Traversal tools skip directories in `security.ignoredDirectories` and blocked paths; they do not follow links.

For the detailed security model, see [`security.md`](security.md).

## 2. Tool Overview

| Tool | Input | Output | Permission | Annotation |
| --- | --- | --- | --- | --- |
| `bridge_health` | None | Health snapshot | None | Read-only |
| `workspace_list` | None | Workspace summary array | None | Read-only |
| `workspace_info` | `workspaceId` | Single summary | None | Read-only |
| `workspace_tree` | `workspaceId`, `path?`, `depth?`, `maxEntries?` | Tree entries | read | Read-only |
| `file_read` | `workspaceId`, `path`, `startLine?`, `maxLines?` | Text, line numbers, hash | read | Read-only |
| `file_write` | `workspaceId`, `path`, `content`, `expectedHash?`, `createParents?` | Created/bytes/hash | write | Write |
| `file_patch` | `workspaceId`, `path`, `expectedHash`, `edits[]` | Bytes/hash/edit count | write | Write |
| `file_find` | `workspaceId`, `pattern`, `path?`, `maxResults?` | File list | read | Read-only |
| `file_search` | `workspaceId`, `query`, `path?`, `caseSensitive?`, `maxResults?` | Match list | read | Read-only |
| `file_stat` | `workspaceId`, `path`, `includeHash?` | Metadata/hash | read | Read-only |
| `git_status` | `workspaceId` | Branch/ahead/behind/files | git.read | Read-only |
| `git_diff` | `workspaceId`, `path?`, `staged?`, `maxBytes?` | Diff | git.read | Read-only |
| `git_log` | `workspaceId`, `path?`, `maxCount?` | Commit list | git.read | Read-only |
| `agent_list` | None | Adapter list | None | Read-only |
| `agent_run` | `workspaceId`, `prompt`, `agentId?` | Task snapshot (running) | agent.run | Agent write |
| `agent_task_status` | `taskId` | Task snapshot | None | Read-only |
| `agent_task_cancel` | `taskId` | Task snapshot | None | Agent cancel |

## 3. `bridge_health`

| Item | Value |
| --- | --- |
| Name | `bridge_health` |
| Title | `Bridge Health` |
| Input | No parameters |
| Permission | None |
| Annotation | Read-only |

The input schema is an empty object:

```json
{
  "type": "object",
  "properties": {}
}
```

Output fields:

| Field | Type | Description |
| --- | --- | --- |
| `status` | `"ok"` | Always `ok` at present. |
| `name` | `"agent-bridge"` | Application name. |
| `version` | string | Currently `0.2.0`. |
| `uptimeSeconds` | integer >= 0 | Whole seconds since startup. |
| `transport` | `"streamable-http"` | Fixed value. |
| `protocol.modern` | `"2026-07-28"` | Modern protocol version. |
| `protocol.legacy` | `"stateless"` | 2025-era service mode. |
| `tunnel.enabled` | boolean | From `config.tunnel.enabled`. |
| `tunnel.state` | `"disabled" \| "starting" \| "running" \| "stopping" \| "failed" \| "stopped" \| "unavailable"` | Live state of the tunnel-client supervised by `start`; `disabled` with `--local` or when not enabled; there is no `connected`. |
| `tunnel.detail` | string, optional | Short status description (such as running or an exit code) without the runtime key/pid. |
| `runtime.node` | string | Node version; under Bun this is the Node-compatible version emulated by Bun. |
| `runtime.bun` | string, optional | Only present under Bun. |
| `runtime.platform` | string | Such as `win32`. |
| `runtime.arch` | string | Such as `x64`. |
| `capabilities` | string[] | Base is `["bridge.health","workspace","filesystem","git.read"]`; when `agents.opencode.enabled=true`, `agent.opencode` and `agent.tasks` are appended. |

Example output (Node):

```json
{
  "status": "ok",
  "name": "agent-bridge",
  "version": "0.2.0",
  "uptimeSeconds": 12,
  "transport": "streamable-http",
  "protocol": {
    "modern": "2026-07-28",
    "legacy": "stateless"
  },
  "tunnel": {
    "enabled": false,
    "state": "disabled"
  },
  "runtime": {
    "node": "22.19.0",
    "platform": "win32",
    "arch": "x64"
  },
  "capabilities": ["bridge.health", "workspace", "filesystem", "git.read"]
}
```

Errors/boundaries:

- There are no business error branches; protocol/transport errors are handled by HTTP/MCP.
- Even with `tunnel.enabled=true`, `connected` is not output.
- The output contains no paths, usernames, environment variable values, tokens, runtime keys, tunnel IDs, or proxy URLs.
- It exposes the version, platform, architecture, and uptime; do not treat them as secrets.

## 4. `workspace_list`

| Item | Value |
| --- | --- |
| Title | `List Workspaces` |
| Input | None |
| Permission | None |
| Annotation | Read-only |

Output:

```json
{
  "workspaces": [
    {
      "id": "example",
      "name": "Example Project",
      "rootLabel": "project",
      "permissions": {
        "filesystem": { "read": "allow", "write": "deny" },
        "git": { "read": "allow" }
      },
      "available": true
    },
    {
      "id": "missing",
      "name": "missing",
      "rootLabel": "missing",
      "permissions": {
        "filesystem": { "read": "allow", "write": "deny" },
        "git": { "read": "allow" }
      },
      "available": false,
      "unavailableReason": "path does not exist"
    }
  ]
}
```

- `rootLabel` is the basename of the canonical root (possibly the id when unavailable), **not an absolute path**.
- `available` is captured when the service is constructed; `workspace_list` does not re-probe.
- Unavailable workspaces are still listed with `unavailableReason`.
- No workspace permission is required; this is a safe summary and does not read files.
- There are no business errors; when the configuration is empty, it returns `{"workspaces":[]}`.

## 5. `workspace_info`

| Item | Value |
| --- | --- |
| Title | `Workspace Info` |
| Input | `workspaceId` |
| Permission | None |
| Annotation | Read-only |

Input:

```json
{
  "workspaceId": "example"
}
```

The output is the same as a single summary in `workspace_list` (the summary object is returned directly, not wrapped in a `workspace` field).

Errors:

- `WORKSPACE_NOT_FOUND`: the id is not registered.
- Unavailable workspaces do **not** raise an error; they return `available: false` and `unavailableReason`.
- No absolute paths are returned.

## 6. `workspace_tree`

| Item | Value |
| --- | --- |
| Title | `Workspace Tree` |
| Input | `workspaceId`, `path?`, `depth?`, `maxEntries?` |
| Permission | `filesystem.read` |
| Annotation | Read-only |

Input:

| Field | Type | Required | Default | Constraint |
| --- | --- | --- | --- | --- |
| `workspaceId` | string | Yes | — | Registered id |
| `path` | string | No | `"."` | Workspace-relative directory |
| `depth` | integer | No | `2` | 1–5 |
| `maxEntries` | integer | No | `security.maxTreeEntries` (default 500) | 1–2000 |

Output:

```json
{
  "workspaceId": "example",
  "path": ".",
  "entries": [
    { "path": "src", "name": "src", "type": "directory" },
    { "path": "src/index.ts", "name": "index.ts", "type": "file", "size": 1234 },
    { "path": "linked", "name": "linked", "type": "symlink" }
  ],
  "truncated": false
}
```

Behavior:

- Entries sort "directories first, then by name".
- `type` is `file`, `directory`, or `symlink`; `size` appears only for regular files.
- Symlinks/junctions are listed as `symlink` entries but are **not recursed into**.
- Blocked paths and `ignoredDirectories` are not returned or recursed into; `.git` is always ignored.
- `depth` is the maximum depth of returned entries; direct children of the root are depth 1.
- When depth, `maxEntries`, the traversal limit (20,000 entries), or `maxOutputBytes` is reached, `truncated` is `true`, and the result is a complete subset of entries, not truncated JSON.
- The `path` field is a workspace-relative path; the root is `"."`.

Errors:

- `WORKSPACE_NOT_FOUND`, `WORKSPACE_UNAVAILABLE`, `WORKSPACE_CHANGED`
- `PERMISSION_DENIED`
- `INVALID_PATH`, `PATH_OUTSIDE_WORKSPACE`, `PATH_BLOCKED`
- `SYMLINK_NOT_ALLOWED` (if the starting path is a link)
- `NOT_FOUND`, `NOT_A_DIRECTORY`
- `INVALID_ARGUMENT` (invalid depth/maxEntries)

## 7. `file_read`

| Item | Value |
| --- | --- |
| Title | `Read File` |
| Input | `workspaceId`, `path`, `startLine?`, `maxLines?` |
| Permission | `filesystem.read` |
| Annotation | Read-only |

Input:

| Field | Type | Required | Default | Constraint |
| --- | --- | --- | --- | --- |
| `workspaceId` | string | Yes | — | Registered id |
| `path` | string | Yes | — | Workspace-relative file path |
| `startLine` | integer | No | `1` | ≥1; tool schema upper limit 1,000,000 |
| `maxLines` | integer | No | `200` | 1–2000 |

Output:

```json
{
  "workspaceId": "example",
  "path": "src/index.ts",
  "content": "line 1\nline 2",
  "startLine": 1,
  "endLine": 2,
  "totalLines": 2,
  "truncated": false,
  "sha256": "<64-hex full-file hash>"
}
```

Behavior/limits:

- Reads only regular text files; content containing NUL bytes is treated as binary and returns `BINARY_FILE`.
- File size limit is `security.maxFileBytes` (default 1 MiB); exceeding it returns `FILE_TOO_LARGE`.
- Reads by logical line (LF/CRLF/CR). **Original line endings between selected lines are preserved**, but the last selected line's ending is excluded; therefore multi-line `content` can be used directly as `file_patch.oldText` (including for CRLF files).
- `totalLines` is the logical line count; a trailing newline does not produce an extra empty line.
- When `startLine` exceeds the total line count, `content` is empty, `endLine = startLine - 1`, and `truncated: false`.
- When `maxLines` or `maxOutputBytes` triggers truncation, `truncated: true` and `content` contains only complete lines.
- `sha256` is always the SHA-256 of the **entire file**, not the selected fragment.
- Empty file: `content: ""`, `totalLines: 0`, `endLine: startLine - 1`.
- A directory returns `NOT_A_FILE`.
- Symlinks, blocked paths, `.git`, and out-of-bounds paths are rejected by the general rules.

Errors:

- `WORKSPACE_NOT_FOUND`, `WORKSPACE_UNAVAILABLE`, `WORKSPACE_CHANGED`
- `PERMISSION_DENIED`
- `INVALID_PATH`, `PATH_OUTSIDE_WORKSPACE`, `PATH_BLOCKED`, `SYMLINK_NOT_ALLOWED`
- `NOT_FOUND`, `NOT_A_FILE`
- `BINARY_FILE`, `FILE_TOO_LARGE`, `FILE_READ_FAILED`
- `INVALID_ARGUMENT`

## 8. `file_write`

| Item | Value |
| --- | --- |
| Title | `Write File` |
| Input | `workspaceId`, `path`, `content`, `expectedHash?`, `createParents?` |
| Permission | `filesystem.write` |
| Annotation | Write (`destructiveHint: true`) |

Input:

| Field | Type | Required | Default | Constraint |
| --- | --- | --- | --- | --- |
| `workspaceId` | string | Yes | — | Registered id |
| `path` | string | Yes | — | Workspace-relative file path |
| `content` | string | Yes | — | UTF-8 text; tool schema maximum 1,048,576 characters; the service also requires UTF-8 bytes ≤ `security.maxFileBytes` |
| `expectedHash` | string | No | — | 64 hexadecimal SHA-256; required when overwriting an existing file |
| `createParents` | boolean | No | `false` | Create missing parent directories for new files only |

Output:

```json
{
  "workspaceId": "example",
  "path": "src/new.ts",
  "created": true,
  "bytesWritten": 42,
  "sha256": "<64-hex hash of new content>"
}
```

Hash rules:

- **New file**: `expectedHash` is not required; if provided, returns `HASH_MISMATCH` (a new file has no old hash to match).
- **Existing file**: `expectedHash` is required and must equal the SHA-256 of the current full file content; missing returns `HASH_REQUIRED`, mismatch returns `HASH_MISMATCH`.
- If an existing file exceeds `maxFileBytes`, returns `FILE_TOO_LARGE` and does not truncate/overwrite.
- The `HASH_MISMATCH` MCP response contains only code/message, not the current hash; call `file_stat` / `file_read` again if needed.

Write behavior:

- Revalidates the path and target before writing; uses a temporary file in the target directory (`.agent-bridge-<pid>-<random>.tmp`, `0600`), `fsync`s, rechecks target safety and hash, then `rename`s over the target.
- Windows `rename` can replace an existing regular file; if the target is not a regular file, it is rejected.
- The existing file mode is preserved on a best-effort basis; new files use `0644` (subject to umask/platform).
- Temporary files are cleaned up on failure on a best-effort basis; no partially written target file is left behind.
- `createParents: true` only takes effect for new files; each directory level is path-safety checked before creation and link components are rejected. With the default `false`, the parent directory must already exist, otherwise `NOT_FOUND`.
- `bytesWritten` is the UTF-8 byte count; `sha256` is the hash of the new content.
- When two writes to the same file run concurrently, the later one fails the hash recheck and returns `HASH_MISMATCH`; it never silently overwrites.

Errors:

- `WORKSPACE_NOT_FOUND`, `WORKSPACE_UNAVAILABLE`, `WORKSPACE_CHANGED`
- `PERMISSION_DENIED`
- `INVALID_PATH`, `PATH_OUTSIDE_WORKSPACE`, `PATH_BLOCKED`, `SYMLINK_NOT_ALLOWED`
- `NOT_FOUND`, `NOT_A_DIRECTORY`, `NOT_A_FILE`
- `INVALID_HASH`, `HASH_REQUIRED`, `HASH_MISMATCH`
- `FILE_TOO_LARGE`, `WRITE_FAILED`
- `INVALID_ARGUMENT`

## 9. `file_patch`

| Item | Value |
| --- | --- |
| Title | `Patch File` |
| Input | `workspaceId`, `path`, `expectedHash`, `edits[]` |
| Permission | `filesystem.write` |
| Annotation | Write (`destructiveHint: true`) |

Input:

| Field | Type | Required | Constraint |
| --- | --- | --- | --- |
| `workspaceId` | string | Yes | Registered id |
| `path` | string | Yes | Existing regular text file |
| `expectedHash` | string | Yes | 64 hexadecimal SHA-256; must match the current full file |
| `edits` | array | Yes | 1–50 items |
| `edits[].oldText` | string | Yes | Non-empty, at most 65,536 characters; the service also limits UTF-8 bytes ≤65,536 |
| `edits[].newText` | string | Yes | At most 65,536 characters; the service also limits UTF-8 bytes ≤65,536 |
| `edits[].replaceAll` | boolean | No | Defaults to `false`; when `true`, replaces all matches |

Output:

```json
{
  "workspaceId": "example",
  "path": "src/index.ts",
  "bytesWritten": 123,
  "sha256": "<64-hex hash after patch>",
  "editsApplied": 2,
  "changed": true
}
```

Behavior/limits:

- **This is literal replacement, not a unified diff.** `oldText` must match the file content character by character, including whitespace and line endings; hunks, context lines, line numbers, and patch headers are not supported.
- All edits are applied in array order; a later edit sees the content after the previous edits.
- An empty `oldText` returns `INVALID_PATCH`.
- Zero matches returns `PATCH_NOT_APPLIED`; the error message includes the edit index.
- More than one match with `replaceAll !== true` returns `PATCH_AMBIGUOUS`; the error message includes the index and match count.
- `replaceAll: true` uses literal split/join and does not interpret regular expressions.
- When the content after application is exactly the same as the original (for example, `oldText` and `newText` are identical), **no file is written**, and it returns `changed: false`, the original hash, and the original byte count; `editsApplied` is still counted.
- Re-reads and validates `expectedHash` before writing; a mismatch returns `HASH_MISMATCH` and nothing is written.
- If the content after patching exceeds `maxFileBytes`, returns `FILE_TOO_LARGE`.
- The file must exist and be a regular text file; binary returns `BINARY_FILE`; a file larger than `maxFileBytes` returns `FILE_TOO_LARGE`.
- Atomic writing is the same as `file_write`; the existing mode is preserved.

Errors:

- `WORKSPACE_NOT_FOUND`, `WORKSPACE_UNAVAILABLE`, `WORKSPACE_CHANGED`
- `PERMISSION_DENIED`
- `INVALID_PATH`, `PATH_OUTSIDE_WORKSPACE`, `PATH_BLOCKED`, `SYMLINK_NOT_ALLOWED`
- `NOT_FOUND`, `NOT_A_FILE`
- `INVALID_HASH`, `HASH_MISMATCH`
- `INVALID_PATCH`, `PATCH_NOT_APPLIED`, `PATCH_AMBIGUOUS`
- `BINARY_FILE`, `FILE_TOO_LARGE`, `WRITE_FAILED`

## 10. `file_find`

| Item | Value |
| --- | --- |
| Title | `Find Files` |
| Input | `workspaceId`, `pattern`, `path?`, `maxResults?` |
| Permission | `filesystem.read` |
| Annotation | Read-only |

Input:

| Field | Type | Required | Default | Constraint |
| --- | --- | --- | --- | --- |
| `workspaceId` | string | Yes | — | Registered id |
| `pattern` | string | Yes | — | 1–200 characters; `picomatch` glob |
| `path` | string | No | `"."` | Search starting directory |
| `maxResults` | integer | No | `security.maxSearchResults` (default 100) | 1–500 |

Output:

```json
{
  "workspaceId": "example",
  "path": ".",
  "pattern": "*.ts",
  "results": [
    { "path": "src/index.ts", "size": 1234, "mtime": "2026-12-03T00:00:00.000Z" }
  ],
  "truncated": false,
  "scannedEntries": 42
}
```

Behavior/limits:

- Returns only regular files; directories and symlinks are not returned.
- Patterns without `/` (or `\`) match the basename; patterns containing `/` match the path relative to `path`.
- On Windows matching is case-insensitive; on other platforms it is case-sensitive.
- Skips blocked paths, `ignoredDirectories`, and symlinks; does not recurse into links.
- Visits at most 10,000 entries with a maximum depth of 20; `truncated: true` when `maxResults` is reached, a traversal limit is reached, or `maxOutputBytes` is hit.
- `scannedEntries` is the number of visited entries, not the number of matches.
- Result paths are workspace-relative POSIX paths; `mtime` is an ISO time.

Errors:

- `WORKSPACE_NOT_FOUND`, `WORKSPACE_UNAVAILABLE`, `WORKSPACE_CHANGED`
- `PERMISSION_DENIED`
- `INVALID_PATH`, `PATH_OUTSIDE_WORKSPACE`, `PATH_BLOCKED`, `SYMLINK_NOT_ALLOWED`
- `NOT_FOUND`, `NOT_A_DIRECTORY`
- `INVALID_PATTERN`
- `INVALID_ARGUMENT`

## 11. `file_search`

| Item | Value |
| --- | --- |
| Title | `Search Files` |
| Input | `workspaceId`, `query`, `path?`, `caseSensitive?`, `maxResults?` |
| Permission | `filesystem.read` |
| Annotation | Read-only |

Input:

| Field | Type | Required | Default | Constraint |
| --- | --- | --- | --- | --- |
| `workspaceId` | string | Yes | — | Registered id |
| `query` | string | Yes | — | 1–200 characters; **literal text**, not a regular expression |
| `path` | string | No | `"."` | Search starting directory |
| `caseSensitive` | boolean | No | `false` | Whether matching is case-sensitive |
| `maxResults` | integer | No | `security.maxSearchResults` (default 100) | 1–200 |

Output:

```json
{
  "workspaceId": "example",
  "path": ".",
  "query": "marker",
  "results": [
    { "path": "src/a.ts", "line": 3, "column": 8, "preview": "const marker = 1;" }
  ],
  "truncated": false,
  "scannedFiles": 12
}
```

Behavior/limits:

- Literal substring search; `.`, `*`, etc. in `query` have no regex meaning, so there is no ReDoS risk.
- Case-insensitive by default; case-sensitive when `caseSensitive: true`.
- Skips binary files (containing NUL), files larger than `maxFileBytes`, blocked paths, `ignoredDirectories`, and symlinks.
- Visits at most 10,000 entries and 5,000 files, with a maximum depth of 20.
- `line` and `column` are 1-based; `preview` is the first 200 characters of the line (not a matching context window).
- Result paths are workspace-relative POSIX paths.
- `truncated: true` when `maxResults`, the file/entry limit, or `maxOutputBytes` is reached.
- `scannedFiles` is the number of regular files visited during traversal.

Errors:

- `WORKSPACE_NOT_FOUND`, `WORKSPACE_UNAVAILABLE`, `WORKSPACE_CHANGED`
- `PERMISSION_DENIED`
- `INVALID_PATH`, `PATH_OUTSIDE_WORKSPACE`, `PATH_BLOCKED`, `SYMLINK_NOT_ALLOWED`
- `NOT_FOUND`, `NOT_A_DIRECTORY`
- `INVALID_ARGUMENT`

## 12. `file_stat`

| Item | Value |
| --- | --- |
| Title | `File Stat` |
| Input | `workspaceId`, `path`, `includeHash?` |
| Permission | `filesystem.read` |
| Annotation | Read-only |

Input:

| Field | Type | Required | Default | Constraint |
| --- | --- | --- | --- | --- |
| `workspaceId` | string | Yes | — | Registered id |
| `path` | string | Yes | — | Workspace-relative file or directory path; cannot be `.` |
| `includeHash` | boolean | No | `true` | Returns SHA-256 for regular files with size ≤ `maxFileBytes` |

Output (file):

```json
{
  "workspaceId": "example",
  "path": "src/index.ts",
  "type": "file",
  "size": 1234,
  "mtime": "2026-12-03T00:00:00.000Z",
  "mode": 420,
  "sha256": "<64-hex>"
}
```

Output (directory):

```json
{
  "workspaceId": "example",
  "path": "src",
  "type": "directory",
  "size": 0,
  "mtime": "2026-12-03T00:00:00.000Z",
  "mode": 493
}
```

Behavior/limits:

- Accepts only regular files or directories; symlinks/junctions return `SYMLINK_NOT_ALLOWED`.
- The workspace root `.` cannot be stat'ed and returns `INVALID_PATH`.
- Directories do not return `sha256`.
- Regular files larger than `maxFileBytes` do not return `sha256` (no error), unless `size` itself cannot be obtained via `lstat`.
- `mode` is the numeric value of `mode & 0o777`.
- `mtime` is an ISO time.

Errors:

- `WORKSPACE_NOT_FOUND`, `WORKSPACE_UNAVAILABLE`, `WORKSPACE_CHANGED`
- `PERMISSION_DENIED`
- `INVALID_PATH`, `PATH_OUTSIDE_WORKSPACE`, `PATH_BLOCKED`, `SYMLINK_NOT_ALLOWED`
- `NOT_FOUND`, `NOT_A_FILE`
- `INVALID_ARGUMENT`

## 13. `git_status`

| Item | Value |
| --- | --- |
| Title | `Git Status` |
| Input | `workspaceId` |
| Permission | `git.read` |
| Annotation | Read-only |

Output:

```json
{
  "workspaceId": "example",
  "branch": "main",
  "ahead": 1,
  "behind": 0,
  "files": [
    { "path": "src/index.ts", "index": " ", "worktree": "M" },
    { "path": "new.txt", "index": "R", "worktree": " ", "origPath": "old.txt" },
    { "path": "untracked.txt", "index": "?", "worktree": "?" }
  ]
}
```

Behavior/limits:

- The workspace must be the **exact root** of the Git repository; if a repository subdirectory is registered, returns `GIT_ROOT_MISMATCH` and never operates on the parent repository.
- Every Git command passes `-c safe.directory=<canonical workspace root>`, so a repository whose `.git` was created by another local account (for example a sandbox) still works; the user's global Git config is not read.
- If `.git` is a symlink/junction, returns `GIT_ROOT_MISMATCH`.
- Uses `git status --porcelain=v1 -z --branch --untracked-files=normal --ignore-submodules=all`.
- `branch` may be `HEAD` (detached) or the branch name parsed from `No commits yet on <branch>`.
- `ahead` / `behind` appear only when upstream tracking information exists; remote URLs are not returned.
- `files[].index` / `files[].worktree` are porcelain status characters; renames/copies include `origPath`.
- If output exceeds `security.maxOutputBytes`, returns `GIT_OUTPUT_TOO_LARGE`; no partial status is returned.
- A Git timeout (10 seconds), unavailable Git, or execution failure returns `GIT_COMMAND_FAILED`.
- No absolute paths are returned; error messages also contain no workspace paths.

Errors:

- `WORKSPACE_NOT_FOUND`, `WORKSPACE_UNAVAILABLE`, `WORKSPACE_CHANGED`
- `PERMISSION_DENIED`
- `NOT_A_GIT_REPOSITORY`, `GIT_ROOT_MISMATCH`
- `GIT_COMMAND_FAILED`, `GIT_OUTPUT_TOO_LARGE`

## 14. `git_diff`

| Item | Value |
| --- | --- |
| Title | `Git Diff` |
| Input | `workspaceId`, `path?`, `staged?`, `maxBytes?` |
| Permission | `git.read` |
| Annotation | Read-only |

Input:

| Field | Type | Required | Default | Constraint |
| --- | --- | --- | --- | --- |
| `workspaceId` | string | Yes | — | Registered id |
| `path` | string | No | — | Optional path filter; workspace-relative, cannot be empty |
| `staged` | boolean | No | `false` | When `true`, shows the index (staged) diff |
| `maxBytes` | integer | No | `security.maxOutputBytes` (default 256 KiB) | 1024–1,048,576; also constrained by `security.maxOutputBytes` |

Output:

```json
{
  "workspaceId": "example",
  "path": "src/index.ts",
  "staged": false,
  "diff": "diff --git a/src/index.ts b/src/index.ts\n...",
  "truncated": false
}
```

Behavior/limits:

- The workspace must be the repository root; a subdirectory returns `GIT_ROOT_MISMATCH`.
- Uses `git diff [--cached] --no-ext-diff --no-textconv --no-color --ignore-submodules=all -- <path>`.
- When `path` is not specified, outputs the diff for the entire workspace; when `path` is omitted, the output object also has no `path`.
- `path` goes through path-safety and blocked-path validation; an empty string returns `INVALID_PATH`.
- `maxBytes` is further truncated by `security.maxOutputBytes`: for example, with the default `maxOutputBytes=262144`, even `maxBytes=1048576` still has an effective limit of 256 KiB.
- When output reaches the limit, `truncated: true` and `diff` may be cut off midway; a complete diff is never fabricated.
- External diff, textconv, color, and submodule diffs are not enabled.
- Output is a text diff; binary files may show a binary notice.
- A Git timeout/failure returns `GIT_COMMAND_FAILED`.

Errors:

- `WORKSPACE_NOT_FOUND`, `WORKSPACE_UNAVAILABLE`, `WORKSPACE_CHANGED`
- `PERMISSION_DENIED`
- `NOT_A_GIT_REPOSITORY`, `GIT_ROOT_MISMATCH`
- `INVALID_PATH`, `PATH_OUTSIDE_WORKSPACE`, `PATH_BLOCKED`
- `GIT_COMMAND_FAILED`

## 15. `git_log`

| Item | Value |
| --- | --- |
| Title | `Git Log` |
| Input | `workspaceId`, `path?`, `maxCount?` |
| Permission | `git.read` |
| Annotation | Read-only |

Input:

| Field | Type | Required | Default | Constraint |
| --- | --- | --- | --- | --- |
| `workspaceId` | string | Yes | — | Registered id |
| `path` | string | No | — | Optional path filter; workspace-relative, cannot be empty |
| `maxCount` | integer | No | `20` | 1–100 |

Output:

```json
{
  "workspaceId": "example",
  "path": "src/index.ts",
  "commits": [
    {
      "hash": "<40-or-64-hex>",
      "author": "Example Author",
      "date": "2026-12-03T00:00:00+00:00",
      "subject": "Add feature"
    }
  ],
  "truncated": false
}
```

Behavior/limits:

- The workspace must be the repository root; a subdirectory returns `GIT_ROOT_MISMATCH`.
- Uses the NUL-separated `%H%x00%an%x00%aI%x00%s` format; author emails are not returned.
- Supports an optional path filter; the path goes through safety/blocked validation.
- `maxCount` defaults to 20 and is at most 100.
- `truncated: true` when output exceeds `security.maxOutputBytes` or records are incomplete; only complete records are returned.
- `--no-show-signature`, no color, no external diff/textconv, and submodules ignored.
- A Git timeout/failure returns `GIT_COMMAND_FAILED`.

Errors:

- `WORKSPACE_NOT_FOUND`, `WORKSPACE_UNAVAILABLE`, `WORKSPACE_CHANGED`
- `PERMISSION_DENIED`
- `NOT_A_GIT_REPOSITORY`, `GIT_ROOT_MISMATCH`
- `INVALID_PATH`, `PATH_OUTSIDE_WORKSPACE`, `PATH_BLOCKED`
- `GIT_COMMAND_FAILED`

## 16. `agent_list`

| Item | Value |
| --- | --- |
| Title | `List Agents` |
| Input | No parameters |
| Permission | None |
| Annotation | Read-only |

Output:

```json
{
  "agents": [
    {
      "id": "opencode",
      "name": "OpenCode",
      "mode": "plan",
      "enabled": true
    }
  ]
}
```

- Does not return command paths, model names, provider credentials, or absolute workspace paths.
- When `enabled=false`, the adapter is still listed; `agent_run` returns `AGENT_DISABLED`.
- There is currently only one adapter: `opencode`.

## 17. `agent_run`

| Item | Value |
| --- | --- |
| Title | `Run Agent Task` |
| Input | `workspaceId`, `prompt`, `agentId?` |
| Permission | `agent.run` |
| Annotation | Agent write |

Input:

| Field | Type | Required | Default | Constraint |
| --- | --- | --- | --- | --- |
| `workspaceId` | string | Yes | — | Registered and available workspace |
| `prompt` | string | Yes | — | 1–16,384 characters; cannot contain NUL |
| `agentId` | string | No | `opencode` | `^[a-z0-9][a-z0-9_-]{0,31}$` |

A successful output is a task snapshot, usually `running`:

```json
{
  "taskId": "task_...",
  "agentId": "opencode",
  "workspaceId": "example",
  "status": "running",
  "createdAt": "2026-12-03T00:00:00.000Z",
  "output": "",
  "outputTruncated": false,
  "toolsUsed": [],
  "cancelRequested": false
}
```

Behavior/limits:

- Returns immediately without waiting for the Agent to finish; use `agent_task_status` to poll. This avoids the Tunnel's 120-second absolute deadline.
- The workspace must have `agent.run = allow`; otherwise `PERMISSION_DENIED`.
- When `agents.opencode.maxConcurrent` is reached, returns `AGENT_BUSY`; there is no queue.
- `mode=plan` is read-only; `mode=build` allows OpenCode to modify files and execute shell commands, and non-interactive `run` auto-approves tools.
- The child process uses the workspace root as cwd, but OpenCode is not an OS sandbox and may access files outside the workspace.
- The prompt does not enter the status response and is not written to Bridge logs; OpenCode/the provider may persist the session.
- Output contains only final text and tool names, not tool arguments/output; the workspace root is replaced with `<workspace>`.
- Timeout, output overflow, cancellation, or provider errors return the corresponding error code; the task status becomes `failed` / `cancelled`.
- Tasks exist only in memory, at most 100, with completed tasks evicted after 1 hour; restarts lose them.

Errors:

- `WORKSPACE_NOT_FOUND`, `WORKSPACE_UNAVAILABLE`, `WORKSPACE_CHANGED`
- `PERMISSION_DENIED`
- `AGENT_NOT_FOUND`, `AGENT_DISABLED`, `AGENT_BUSY`, `AGENT_SHUTDOWN`
- `AGENT_COMMAND_NOT_FOUND`, `AGENT_START_FAILED`
- `AGENT_PROVIDER_ERROR`, `AGENT_TIMEOUT`, `AGENT_OUTPUT_LIMIT`
- `INVALID_ARGUMENT`

## 18. `agent_task_status`

| Item | Value |
| --- | --- |
| Title | `Agent Task Status` |
| Input | `taskId` |
| Permission | None (the task id itself is the access credential) |
| Annotation | Read-only |

Input:

| Field | Type | Required | Constraint |
| --- | --- | --- | --- |
| `taskId` | string | Yes | `task_` + UUID form |

The output is the complete task snapshot:

```json
{
  "taskId": "task_...",
  "agentId": "opencode",
  "workspaceId": "example",
  "status": "succeeded",
  "createdAt": "2026-12-03T00:00:00.000Z",
  "startedAt": "2026-12-03T00:00:00.000Z",
  "finishedAt": "2026-12-03T00:00:08.000Z",
  "durationMs": 8000,
  "output": "final text",
  "outputTruncated": false,
  "toolsUsed": ["read"],
  "cancelRequested": false
}
```

- `status` is `running`, `succeeded`, `failed`, or `cancelled`.
- `output` may contain partial text while running; after completion it is the final text. Limited by `agents.opencode.maxOutputBytes`.
- `toolsUsed` contains only tool names (at most 50), not arguments/output.
- On failure, `error: { code, message }`; the message is path-redacted and may be replaced with generic text.
- Does not return prompts, absolute paths, OpenCode session ids, or process ids.
- If the task does not exist or has been evicted, returns `TASK_NOT_FOUND`.

## 19. `agent_task_cancel`

| Item | Value |
| --- | --- |
| Title | `Cancel Agent Task` |
| Input | `taskId` |
| Permission | None (the task id itself is the access credential) |
| Annotation | Agent cancel |

- Running task: sets `cancelRequested: true`, terminates the Agent process tree, and the final status is `cancelled`.
- Task already in a terminal state: idempotently returns the current snapshot without an error.
- Cancellation is best effort; Windows uses `taskkill /T /F`, POSIX uses process-group signals.
- A non-existent or evicted task id returns `TASK_NOT_FOUND`.

## 20. Future Tools (Unimplemented)

The following capabilities have **no settled names, parameters, or return schemas**. Do not write clients against them or implement them early:

| Group | Expected phase | Status |
| --- | --- | --- |
| Task event stream, per-operation approval, approval validity period | Remaining Phase 2 | Unimplemented; schema undecided |
| Task persistence, sessions/history, crash recovery | Phase 3 | Unimplemented; schema undecided |
| File delete/move/rename | Unplanned | Unimplemented; explicitly not provided |
| Arbitrary command/shell | Unplanned | Not provided by Bridge; OpenCode `build` mode may execute on its own |

The Phase 2 first slice has no per-operation approval: `filesystem.write` and `agent.run` are workspace-level static `allow`/`deny`. Approval must bind a specific operation, arguments, workspace, and validity period, and remains unimplemented.

## 21. Client Integration

MCP clients that support Streamable HTTP can use it directly:

```text
http://127.0.0.1:8765/mcp
```

Local example:

```powershell
bun examples/call-bridge-health.ts
```

If a local token is enabled, the example reads it from `AGENT_BRIDGE_HTTP_TOKEN` (or `AGENT_BRIDGE_TOKEN`) and sends `X-Agent-Bridge-Token`. If the port was changed, set `AGENT_BRIDGE_URL`.

Using MCP Inspector:

```powershell
npx -y @modelcontextprotocol/inspector
```

Select Streamable HTTP and enter the URL; if a token is enabled, add `X-Agent-Bridge-Token` to the request headers. The Phase 2 integration tests verify via real local HTTP that `tools/list` returns 17 tools; `agent_list`, `agent_run`, `agent_task_status`, and `agent_task_cancel` all have integration tests. A real OpenCode `plan` task has also been verified. **Online Tunnel/ChatGPT is unverified.**

Agent example:

```powershell
$env:AGENT_BRIDGE_WORKSPACE_ID = "demo"
$env:AGENT_BRIDGE_PROMPT = "Read README.md and summarize it."
bun examples/run-agent-task.ts
```

When troubleshooting tool calls:

- `401`: local token missing/mismatched.
- `403`: Host/Origin not in `allowedHosts`.
- `PATH_BLOCKED` / `SYMLINK_NOT_ALLOWED`: the path was rejected by the security policy, not a Bridge configuration error.
- `PERMISSION_DENIED`: the workspace does not have the corresponding `allow` permission.
- `GIT_ROOT_MISMATCH`: a repository subdirectory was registered; change it to the repository root.
