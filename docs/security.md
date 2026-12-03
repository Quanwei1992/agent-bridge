# Security Model (Phase 2 First Slice)

The Phase 1 security goal is to read/write files and read Git information within user-registered workspaces; the Phase 2 first slice adds the OpenCode Agent and asynchronous tasks. The service remains restricted to loopback; Bridge still does not provide file deletion or arbitrary shell tools, but **the Agent is a new local execution surface**.

This is not a production-grade security design and does not constitute a "completely secure" claim. Path validation is not an operating-system sandbox; there is no per-operation approval, auditing, multi-user isolation, or TLS. OpenCode runs with the current user's permissions, and `build` mode can execute file and shell tools.

## 1. Assets and Trust Boundaries

| Asset | Phase 2 status | Description |
| --- | --- | --- |
| Workspace files | Readable; writable (requires `filesystem.write=allow`) | Core asset; contains source code, configuration, and potentially sensitive content |
| Workspace directory structure | Enumerable | `workspace_tree` / `file_find` / `file_search` |
| Git metadata/history | Read-only | status/diff/log; no write operations |
| Agent prompt/output | In-memory task state; may pass through Tunnel | Prompts, model output, and file content read by OpenCode may be sent to the provider |
| Agent tool capabilities | Determined by OpenCode `plan`/`build` | `build` can write files and execute shell commands; this is not Bridge providing arbitrary shell tools |
| Local token | Optional, environment variable | Shared secret; not multi-user authentication |
| OpenAI runtime key | Plaintext in `config.json` | `start` passes it to `tunnel-client` via the child-process environment; it does not enter logs/health/MCP output and is not passed to the Agent |
| Model provider credentials | Managed by OpenCode/user environment | The Agent child process inherits the environment needed by the provider |
| Service version/platform info | Exposed via the health endpoint | Kept minimal |
| Audit records | None | Phase 3 |
| Approval records | None | Remaining Phase 2 |

Trust assumptions:

- The current operating-system user and local environment are basically trusted.
- Other processes on the same machine are **not necessarily** trusted; they may read environment variables, access loopback, forge Host/Origin, or race on filesystem paths as the same user.
- When using Secure MCP Tunnel, OpenAI is a party in the data path; MCP payloads (including file contents, diffs, Agent prompts/output) pass through OpenAI.
- When the Agent is enabled, the configured model provider is also a party in the data path; file content read by OpenCode, prompts, and output may be sent to the provider.
- Remote MCP clients and all tool inputs are untrusted; workspace content may also contain prompt injection or malicious repository configuration. Agent output is equally untrusted.

## 2. Threat Model

| Threat | Scenario | Current impact | Control | Residual risk |
| --- | --- | --- | --- | --- |
| Path traversal | Passing `../`, absolute paths, drive letters, UNC, file URLs | Read/write files outside the workspace | Relative-path normalization, reject absolute/UNC/control characters, reject `..`, realpath containment | TOCTOU; hard links; other reparse points |
| Symlink/junction escape | A link inside the workspace points to an external directory/file | Read/write external content | Per-path-component `lstat`, reject symlinks/junctions; the root is checked too; traversal does not follow links | Replacement between check and open (TOCTOU); not all Windows reparse points are identified separately |
| Sensitive file reads | Reading `.env`, private keys, `.git/config` | Leak credentials/repository information | Default blocked paths; `.git` always blocked; CLI/MCP errors contain no paths | Custom `blockedPaths` may relax non-`.git` patterns; hard links can bypass pathname rules |
| Unauthorized writes | A remote client overwrites source/configuration | Data destruction/backdoors | `filesystem.write` defaults to `deny`; `--write` explicitly enables it; overwrites require `expectedHash`; atomic writes | Callers with write permission can overwrite any unblocked file; no per-request approval |
| Malicious Git repository | `.gitattributes` configures a clean filter | `git status/diff` triggers arbitrary commands | Empty attribute source; `--no-ext-diff`/`--no-textconv`; fixed arguments; no shell | Git version/configuration behavior; child processes left by timeouts; no OS sandbox |
| Git environment injection | Inheriting `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_CONFIG_*` | Operating on the wrong repository/injecting configuration | Environment allowlist; explicitly setting safe variables; `-C` workspace root | Git's own configuration/version differences |
| Repository root confusion | The workspace is a repository subdirectory | Read/write the parent repository | `rev-parse --show-toplevel` + exact realpath comparison; subdirectory returns `GIT_ROOT_MISMATCH` | The workspace root is replaced after the check (TOCTOU) |
| Output leakage | Errors/logs contain absolute paths, usernames | Leak host structure | Service-layer errors contain no paths; `tool-result.ts` fallback; log redaction | Normal tool output still contains workspace-relative paths and file contents |
| Output/resource exhaustion | Huge files, directories, diffs, searches | OOM/timeouts | `maxFileBytes`, `maxOutputBytes`, maxLines, maxEntries, maxResults, walk limits, Git timeout | Many small files can still consume CPU; no local rate limiting |
| Browser/DNS rebinding | A malicious web page requests loopback | Invoke local tools | Host/Origin validation; no CORS; optional token | Host/Origin are not authentication; same-machine processes can forge them |
| Local token leakage | The token appears in scripts/logs/screenshots | Unauthorized local invocation | Token is not in configuration/logs/health output; errors do not echo it; constant-time comparison | Environment variables are visible to same-user processes; a shared secret cannot be attributed |
| Malicious workspace content | A file contains prompt injection | Induces the Agent to read/send sensitive content or perform operations | `plan` by default; `agent.run` denied by default; only final text and tool names returned; no automatic execution | The model may still be injected; `build` can execute shell commands; no content classification/DLP |
| Agent over-authorization | Configuring `mode=build` | OpenCode modifies files, executes shell commands | Explicit configuration; workspace-level `agent.run`; `plan` by default; documented warnings | Non-interactive `run` auto-approves tools; no per-operation approval or OS sandbox |
| Agent environment leakage | The child process inherits Bridge/tunnel secrets | Credentials read by the Agent or injected content | Remove `AGENT_BRIDGE_*`, `CONTROL_PLANE_API_KEY`, `NODE_OPTIONS`, etc. | Provider credentials are inherited by design; same-user processes can still read the environment |
| Tunnel child-process management | `start` launches `tunnel-client` | Abnormal child, orphan processes, key in logs | Fixed command/arguments, no shell, process-tree termination, status reporting, no key printing | No automatic restart/Job Object; tunnel-client's own logs may contain sensitive information |
| Agent process leftovers | Timeout/cancellation/crash | Orphan processes continue executing | Timeout, AbortSignal, Windows `taskkill /T`, POSIX process group | Best effort; Job Object/stronger isolation unimplemented |
| Agent output leakage | The model repeats paths/secrets in text | Information exposed to the remote client | Only final text/tool names exposed; workspace root replaced with `<workspace>`; tool arguments/output not returned | The model may output other absolute paths or sensitive content; not DLP |
| Agent task ID abuse | A same-machine/same-client party obtains the task id | Read task output or cancel the task | `task_<uuid>` is unguessable; tasks are memory-only; prompts are not returned | The task id is a bearer token; no user/client binding |
| Tunnel/provider data exposure | Prompts, file contents, diffs, output pass through Tunnel/provider | Data passes through OpenAI or the model provider | Documentation clearly states the data path; Tunnel uses HTTPS; the local token only protects the local segment | OpenAI/provider can see the payload; no end-to-end confidentiality |
| Supply chain | npm dependencies/Git binary/tunnel-client are replaced | Arbitrary code execution/credential theft | Pin dependencies; `bun.lock` uses the public registry; `tunnel install` downloads from the official GitHub release and verifies SHA-256; binaries are not committed | Only `SHA256SUMS.txt` is verified, not Sigstore/signatures; the OpenCode binary source must be verified by the user |

## 3. Permission Model

Currently there is only static `allow` / `deny`, with no per-request approval:

```json
{
  "filesystem": { "read": "allow", "write": "deny" },
  "git": { "read": "allow" },
  "agent": { "run": "deny" }
}
```

- Defaults: `filesystem.read=allow`, `filesystem.write=deny`, `git.read=allow`, `agent.run=deny`.
- `workspace add` is read-only by default; `workspace add --write` explicitly enables write permission; `workspace add --agent` explicitly enables the Agent.
- `git.write` is not a supported permission; Git writes are always denied.
- `approval` is not a permission value; its presence in the configuration is rejected by the schema. Per-operation approval remains unimplemented.
- `workspace_list` / `workspace_info` do not require file/Git permissions; they return only safe summaries.
- `file_write` / `file_patch` require `filesystem.write=allow`; the other file tools require `filesystem.read=allow`; Git tools require `git.read=allow`.
- `agent_run` requires `agent.run=allow`; `agent_list` / `agent_task_status` / `agent_task_cancel` do not require workspace permissions but require a task id.
- Permission checks run after `WorkspaceManager.require()` and before any file/Git/Agent operation; errors contain only the workspace id and permission key, not paths.

There is no "delete" permission because Bridge has no delete tools. There is no "write-after-approval/execute-after-approval" flow; callers with write permission can directly write unblocked files, and workspaces with `agent.run` can let OpenCode perform local operations.

## 4. Workspaces and Roots

- Only workspaces registered in `config.json` can serve as tool roots; tools cannot pass arbitrary absolute directories.
- `WorkspaceManager` runs `realpath` on each configured path at construction and captures the canonical root; unavailable workspaces record a short reason and do not prevent service startup.
- Unavailable reasons: path is not absolute, path does not exist, not a directory, filesystem root, cannot resolve/access.
- Filesystem roots (`C:\`, `/`) cannot be registered as workspaces.
- `WorkspaceManager.require()` re-runs `realpath` on the configured path before every tool operation, compares it with the canonical root captured at construction (case-insensitive on Windows), and confirms it is still a directory; a mismatch returns `WORKSPACE_CHANGED`.
- MCP summaries return only id, name, `rootLabel` (basename), and permissions; no absolute paths.
- The local CLI `workspace list` prints paths; this is local-user-visible information and does not enter MCP.
- `workspace remove` removes only the registration, not files.

The workspace root itself is checked too: it must be a real directory, not a symlink/junction; after `lstat`, `realpath` must still be inside the registered root.

## 5. Path Safety Implementation

### 5.1 Input Normalization

`resolveWorkspacePath` does the following before any filesystem access:

- Requires the input to be a string; rejects control characters (code point < 0x20 or 0x7f), including NUL.
- Trims; the empty string maps to `"."` only when `allowRoot` is set.
- Rejects absolute POSIX paths, Windows absolute paths, drive letters (`C:\`, `C:/`, `C:relative`), UNC (`\\server\share`, `//server/share`), and `\\?\` device paths.
- Rejects `~` home-directory shorthand prefixes and `file:` URLs.
- Normalizes backslashes to `/`, then normalizes with `posix.normalize`.
- `..` or a leading `../` returns `PATH_OUTSIDE_WORKSPACE`.
- On Windows, any path segment containing `:` returns `INVALID_PATH` (NTFS alternate data stream).

Note: percent-encoding (such as `%2e%2e`) is treated as a **literal filename** and is not decoded to `..`; if that file does not exist, `NOT_FOUND` is returned.

### 5.2 Blocked Paths and `.git`

- `isBlockedPath` runs before filesystem access and matches workspace-relative POSIX paths.
- Patterns without `/` match the basename; patterns with `/` match the relative path; case-insensitive on Windows.
- By default `.env`, `.env.*`, `.git`, `**/*.pem`, and `**/*.key` are blocked.
- **`.git` as a path component is always blocked**, even if `security.blockedPaths=[]`; `.gitignore` is not a `.git` component and is not blocked by default.
- Custom `blockedPaths` can add patterns but cannot unblock `.git`.
- `workspace_tree` / `file_find` / `file_search` skip blocked paths; direct read/write/stat returns `PATH_BLOCKED`.
- `security.ignoredDirectories` only affects traversal (tree/find/search): matching directory names are not recursed into or returned; `.git` is always ignored.

### 5.3 Symlinks, Junctions, and realpath

- Per-segment `lstat` starts from the workspace root; if any existing component is a symbolic link (Windows junctions are also reported as symbolic links by `lstat`), `SYMLINK_NOT_ALLOWED` is returned.
- Even if the link points inside the workspace, it is rejected; it is not allowed through after `realpath`.
- The final target `realpath` must still be inside the canonical root, otherwise `PATH_OUTSIDE_WORKSPACE`.
- With `allowMissing`, the nearest existing ancestor's realpath is validated to be inside the root before returning; containment is not skipped just because the target does not exist.
- The workspace root itself cannot be a link; `assertWorkspaceRoot` checks `lstat` and realpath.
- `resolveWorkspacePath` is re-run before traversing a directory; a directory replaced by a link during traversal is not followed, and the traversal is marked `truncated`.
- Windows is case-insensitive: root path comparison and blocked/ignored matching use case-insensitive comparison; other platforms are case-sensitive.
- Unicode normalization is not handled separately; different Unicode representations may behave differently on different filesystems, which is a residual risk.
- **Hard links are not explicitly rejected**: a hard link inside the workspace is a regular file under `lstat`, and path rules cannot determine whether it shares an inode with a file outside the workspace. An attacker with local filesystem permissions may use hard links to read/overwrite external content.
- Other Windows reparse points (types that are not symlinks/junctions) have no separate detection logic; `lstat` behavior depends on the platform, which is a residual risk.

### 5.4 TOCTOU

Path validation and the actual `open`/`readFile`/`rename` are separate system calls. An attacker who replaces a path between "validation" and "operation" (for example, swapping a directory for a link) may still bypass the check.

Current mitigations:

- `WorkspaceManager.require()` revalidates the root before every operation.
- `resolveWorkspacePath` runs `realpath` validation again before returning.
- Each directory is re-resolved during traversal.
- Writes use a same-directory temporary file; before `rename`, the target is re-resolved and the hash revalidated; this narrows the "replace after validation" window but does not eliminate it.
- Reads have no file-handle lock; there are no platform-specific open flags such as `O_NOFOLLOW`.

Therefore: **path validation is not a complete isolation boundary**. Genuine high-assurance isolation requires an OS sandbox, container, dedicated low-privilege account, or file-handle-level validation.

## 6. File Limits, Writes, and No Deletion

- `security.maxFileBytes` defaults to 1 MiB, range 1 KiB–8 MiB; reads, writes, patches, and search are all constrained by it.
- `security.maxOutputBytes` defaults to 256 KiB, range 1 KiB–1 MiB; used for output budgets of file reads, tree, find/search, and Git status/diff/log.
- `file_read` reads at most 200 lines by default and at most 2000 lines; output is truncated by complete lines.
- `workspace_tree` depth 1–5, maxEntries 1–2000; `file_find` maxResults 1–500; `file_search` maxResults 1–200.
- `file_write`'s MCP schema limits `content` to 1,048,576 characters; the service also requires UTF-8 bytes ≤ `maxFileBytes`.
- Overwriting an existing file requires `expectedHash`; supplying `expectedHash` for a new file is rejected.
- Writes use a `.agent-bridge-<pid>-<random>.tmp` temporary file, `fsync`, target revalidation, and `rename`; on failure, cleanup of the temporary file is best effort.
- **There are no delete, move, rename, or batch-write tools**; do not "delete" by passing empty content to `file_write`, because an empty file is still a file.
- `file_patch` is literal replacement, not a unified diff; there is no line/file deletion semantic.
- There is no local rate limiting; a remote client can consume CPU/IO with many small requests.

## 7. Read-Only Git Hardening

### 7.1 Root and Commands

- Only `git_status`, `git_diff`, and `git_log` are implemented; there is no push/pull/fetch/reset/clean/checkout/stage.
- The workspace must be the **exact root** of the repository: the realpath of `git -C <root> rev-parse --show-toplevel` must equal the workspace canonical root (case-insensitive on Windows). A subdirectory returns `GIT_ROOT_MISMATCH` and never operates on the parent repository.
- Every Git command passes `-c safe.directory=<canonical workspace root>`. This lets a registered workspace whose `.git` was created by another local account (for example a sandbox) work without reading the user's global Git config. The value is the revalidated canonical root, never `*`.
- If `.git` is a symlink/junction, `GIT_ROOT_MISMATCH` is returned.
- Only `spawn("git", args)` is used, with `shell: false` and fixed argument arrays; paths go after `--`.
- There are no arbitrary Git command arguments; user paths are only literal pathspecs.

### 7.2 Environment

The Git child process uses an allowlist environment and does not inherit arbitrary `GIT_*`:

- Only basic variables such as `PATH`, `PATHEXT`, `SYSTEMROOT`, `SYSTEMDRIVE`, `WINDIR`, `COMSPEC`, `TEMP`, `TMP`, `TMPDIR`, `LANG`, `LC_*`, `NUMBER_OF_PROCESSORS`, `OS`, and `PROCESSOR_*` are kept.
- Explicitly set: `GIT_OPTIONAL_LOCKS=0`, `GIT_PAGER=cat`, `GIT_TERMINAL_PROMPT=0`, `GIT_LITERAL_PATHSPECS=1`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_ATTR_NOSYSTEM=1`.
- `GIT_CONFIG_GLOBAL` points to `NUL` (Windows) or `/dev/null` to avoid reading user global configuration.
- Does not inherit `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_NAMESPACE`, object/alternate/quarantine/ceiling variables, `GIT_CONFIG_*`, `GIT_ATTR_*`, `GIT_EXTERNAL_DIFF`, or pager/askpass/SSH/proxy variables.

### 7.3 Command Hardening

All Git commands include:

- `--no-pager`
- `--no-optional-locks`
- `--literal-pathspecs`
- `-c color.ui=false`
- `-c core.fsmonitor=false`
- `-c core.untrackedCache=false`
- `--attr-source=<empty-tree>`

`status` additionally uses `--porcelain=v1 -z --branch --untracked-files=normal --ignore-submodules=all`; `diff` uses `--no-ext-diff --no-textconv --no-color --ignore-submodules=all`; `log` uses `-z --no-show-signature --no-color --ignore-submodules=all --no-ext-diff --no-textconv --format=%H%x00%an%x00%aI%x00%s`.

### 7.4 Empty Attribute Source and Trade-offs

`--attr-source=<empty-tree>` makes Git use an empty tree as the attributes source, thereby **disabling clean/smudge filters, textconv, eol, working-tree-encoding, and diff attributes from the repository's `.gitattributes`**.

Motivation: a clean filter configured in the repository can execute arbitrary commands during `git status`/`git diff`, and `--no-ext-diff` and `--no-textconv` **cannot** block all filters. For untrusted repositories, security takes priority over attribute fidelity.

Cost: legitimate CRLF/LF conversion, working-tree-encoding, and custom diff attributes do not take effect as configured by the repository; diffs may show raw bytes. Documentation and callers must not rely on Git attributes to normalize content.

Empty-tree OID: SHA-1 repositories use `4b825dc642cb6eb9a060e54bf8d69288fbee4904`; SHA-256 repositories compute it via `git hash-object -t tree --stdin` (empty stdin).

### 7.5 Git Residual Risks

- Git versions, repository configuration, and platform behavior may have uncovered differences; hardening is not formal verification.
- Timeout only `SIGKILL`s the Git child process; filters/child processes spawned by Git may be left behind in extreme cases (Phase 1 has disabled filters, but Git's own implementation may still spawn child processes). There is no Windows Job Object/POSIX process-group cleanup.
- `safe.directory` trusts the registered workspace root's ownership. If an attacker can replace that root with a malicious repository despite the canonical revalidation, Git's ownership check will not block it; the remaining Git hardening still applies.
- There is no OS sandbox; the Git binary itself and its dependencies still run with the current user's permissions.
- Repository content may contain prompt injection; reading diffs/logs does not execute content, but a remote Agent may be induced to do so.
- Remote URLs are not returned; however, `.git/config` itself is blocked and cannot be read through file tools.

## 8. Agent Execution Security

The Agent is the high-privilege local execution surface added in Phase 2. Bridge's controls:

- **Two-layer switch**: `agents.opencode.enabled=true` and workspace `agent.run=allow`; both are disabled by default.
- **Plan by default**: `mode=plan` uses OpenCode `--agent plan`; it has been verified with `opencode-cli 2.4.4` that it does not write files. But this is not an OS sandbox, and OpenCode may still read files outside the workspace.
- **Build is explicitly dangerous**: `mode=build` uses `--agent build`; non-interactive `run` auto-approves OpenCode's file and shell tools (verified). Bridge does not pass `--auto`, but that does not change build's auto-approval behavior.
- **Fixed process arguments**: `spawn` uses a fixed executable, argument array, `shell: false`, `cwd=workspace root`, `windowsHide`; the prompt is the last argument, and `--` terminates option parsing.
- **Environment minimization**: removes `AGENT_BRIDGE_*`, `CONTROL_PLANE_API_KEY`, `NODE_OPTIONS`, `NODE_PATH`, `BUN_OPTIONS`, and the actual variable name specified by `server.authTokenEnv`; keeps the credentials needed by the model provider (a prerequisite for the Agent to work).
- **Lifecycle**: timeout, cancellation, and output overflow trigger process-tree termination; Windows `taskkill /PID <pid> /T /F`, POSIX process-group `SIGKILL`. This is best effort, not a Job Object.
- **Output boundary**: only final text and tool names are returned to MCP; tool arguments/output, session ids, pids, or prompts are not returned; the workspace root is replaced with `<workspace>`. Error messages are further scrubbed of home directories/whitespace.
- **Task boundary**: `task_<uuid>` is a bearer token; tasks exist only in memory, at most 100, with completed tasks evicted after 1 hour; restarts lose them.
- **Concurrency boundary**: default 1, maximum 4; reaching the limit returns `AGENT_BUSY`, with no queue.
- **Data path**: prompts, file content read by OpenCode, and model output are sent to the configured model provider; when using Tunnel, they also pass through OpenAI. Bridge does not log prompts/output, but the provider/OpenCode may persist sessions.

Still unresolved:

- No per-operation approval; `agent.run` is a workspace-level switch.
- No OS sandbox/low-privilege account; the Agent runs with the current user's permissions.
- No content classification/DLP; model output may contain paths or sensitive content.
- No task persistence, auditing, or client/user binding.
- Process-tree cleanup, output redaction, and workspace root replacement are all best effort.

## 9. HTTP, Token, and Transport

- Binds only `127.0.0.1`, `localhost`, `::1`, `[::1]`; rejects `0.0.0.0`, LAN IPs, and public domains.
- Both `/mcp` and `/health` perform Host and Origin validation; there are no CORS headers.
- Optional local token: when the environment variable named by `server.authTokenEnv` exists, `/mcp` additionally requires `X-Agent-Bridge-Token`; uses `crypto.timingSafeEqual`; 401 does not echo the expected value.
- Token validation runs after Host/Origin; a correct token cannot bypass an invalid Host/Origin.
- `/health` does not require a token but still performs Host/Origin validation; it contains no workspaces, paths, environment variable values, or secrets.
- Request body limit: `max(4 MiB, 2 × security.maxFileBytes)`; 4 MiB by default; up to 16 MiB when `maxFileBytes=8 MiB`. The old 1 MiB limit in older documentation no longer applies.
- `maxToolInputElements=10,000`; `headersTimeout` 10s, `requestTimeout` 30s, `keepAliveTimeout` 5s, `maxHeadersCount` 100.
- Security response headers: `Cache-Control` contains `no-store` (measured `/mcp` value `no-store, no-cache, no-transform`) and `X-Content-Type-Options: nosniff`.
- No local TLS; a high-privilege process on the same machine can read loopback traffic.
- No local rate limiting, audit logs, multi-user isolation, or OS sandbox.

## 10. Secure MCP Tunnel Data Path

```text
ChatGPT (OpenAI-hosted)
   │  HTTPS
   ▼
OpenAI Secure MCP Tunnel endpoint (OpenAI infrastructure)
   │  queue/forward
   ▼
tunnel-client (user machine, outbound HTTPS)
   │  local HTTP
   ▼
Agent Bridge (127.0.0.1:8765)
```

The current data path is more sensitive than Phase 0:

- **File contents** returned by `file_read` pass through the Tunnel.
- Match-line previews returned by `file_search` pass through the Tunnel.
- **Code diffs and commit metadata** returned by `git_diff` / `git_log` pass through the Tunnel.
- **Written content** from `file_write` / `file_patch` passes through the Tunnel as tool arguments.
- The **prompt** from `agent_run` passes through the Tunnel; file content read by the Agent is sent to the configured model provider.
- **Model output** from `agent_task_status` passes through the Tunnel; Bridge does not return tool arguments/output, but model text may contain file content.
- Workspace names, basename labels, and permissions from `workspace_list` / `workspace_info` pass through the Tunnel.
- Error messages and tool arguments also pass through the Tunnel.

This must be clear:

- **Using the Tunnel does not mean "data stays local"**; OpenAI can see MCP payloads passing through the tunnel.
- The runtime key is a control-plane credential stored in the local `config.json` and passed by `start` to the `tunnel-client` child process; it does not enter Bridge logs/health/MCP output, but the same user can read the configuration file.
- The local token protects only the `tunnel-client → Bridge` segment and does not change the data path visible to OpenAI.
- Secure MCP Tunnel does not support "strict local auth / payload invisible to OpenAI"; if end-to-end confidentiality is required, do not use the Tunnel.
- The Tunnel's 10 MiB, 120-second, and 600-requests/minute limits are enforced by OpenAI; Bridge has its own body/output/timeout limits.

See [`tunnel-setup.md`](tunnel-setup.md) for details.

## 11. Explicit Non-Claims

- No claim of "completely secure", "zero trust", or "production ready".
- No claim that path checks can replace an OS sandbox, container, EDR, dedicated low-privilege account, or file-handle-level isolation.
- No claim that TOCTOU is solved; validation and I/O are separate system calls.
- No claim that hard links are solved; the code does not explicitly reject hard links.
- No claim that all Windows reparse points or Unicode normalization variants are identified.
- No claim that Host/Origin are identity authentication; they are only browser/DNS rebinding protection.
- No claim that the token can resist malicious same-machine processes, malicious administrators, or leaked environment variables.
- No claim that local HTTP is encrypted; loopback traffic has no TLS.
- No claim that per-request approval, auditing, rate limiting, or multi-user authorization currently exist.
- No claim that the Agent has an OS sandbox; OpenCode runs with the current user's permissions, and `build` can execute file and shell tools.
- No claim that Agent output goes through DLP or content classification; workspace root replacement is best-effort only.
- No claim that the Tunnel provides end-to-end encryption; OpenAI is a party in the data path.
- No claim that the plaintext runtime key in `config.json` can resist same-user processes, backup software, or malicious administrators; `0600` is not a strong ACL on Windows.
- No claim that `tunnel-client` process management has automatic restart, Job Objects, or full crash recovery; after an unexpected exit, Bridge only marks it `failed`.
- No claim that tunnel connectivity or ChatGPT invocation is verified; the current environment has no tunnel ID/runtime key.
- No claim that the macOS/Linux runtime has been fully smoke-tested; only unit tests for configuration paths/path/Agent/Tunnel exist.
- No claim that the Agent provider does not retain prompts/file contents; the provider's data policy is determined by your account.

## 12. Capabilities That Must Still Be Added in the Remainder of Phase 2

The Phase 2 first slice has implemented the Agent adapter, asynchronous tasks, cancellation, timeout, output limits, process-tree termination, and basic environment scrubbing. Still needed:

- **Approval model**: bound to a specific operation, arguments, workspace, and validity period; must not "approve once, allow forever"; deny/timeout behavior must be explicit.
- **Task event stream**: progress/event interfaces beyond polling; recoverable queries after client disconnection.
- **Delete/destructive operation policy**: if deletion is introduced in the future, it must have a separate permission, approval, backup/recovery, and auditing; Bridge does not provide it today.
- **Auditing**: record who requested what and when, without logging tokens/runtime keys/full sensitive content.
- **Persistence**: SQLite schema/migrations; crash recovery marks incomplete tasks `interrupted` and does not automatically retry tasks with side effects.
- **Isolation enhancements**: evaluate OS sandbox, low-privilege account, file-handle-level open, hard-link/reparse-point checks, and TOCTOU mitigations.
- **Rate limiting/resource quotas**: local rate limiting and per-workspace quotas; currently only the Agent concurrency limit and in-memory task limit exist.

## 13. Operations and Incident Response

- If token leakage is suspected: immediately change `AGENT_BRIDGE_HTTP_TOKEN` and restart Bridge; inspect local processes and shell history.
- If runtime key leakage is suspected: revoke/rotate the key in the OpenAI Platform and inspect tunnel and account activity; do not look for the key in the repository or logs.
- Do not use `tunnel-client --log.http-raw-unsafe`; it logs raw HTTP, which may contain PII, Authorization headers, tokens, file contents, and complete MCP payloads.
- Do not put `OPENAI_ADMIN_KEY` in a long-running daemon configuration; it is only for tunnel CRUD and has excessive permissions.
- Update `tunnel-client` regularly and verify the release's `SHA256SUMS.txt`; do not commit binaries.
- Do not use recursive delete commands to clean up tests/configuration/workspaces; temporary file cleanup must use only the prefix-validated logic in `tests/helpers/temp.ts`. Documentation must likewise not recommend `Remove-Item -Recurse`, `rm -rf`, or `del /s`.
- When a security issue is found, first stop the service and tunnel, revoke credentials, preserve logs that contain no secrets, and then remediate.
