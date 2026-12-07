# Security Model (v0.8.1)

Agent Bridge v0.8.1 reads and writes workspace files, collects bounded context, reads Git information, applies explicit ChangeSets, persists tasks/sessions, can run a local OpenCode Agent, can hand off native sessions to the running OpenCode Desktop, can serve a limited local Web UI for approvals, monitoring, workspace administration, and first-run setup, and optionally supervises the headless service from a Windows tray. The service remains restricted to loopback. It provides direct file writes/patches with optional local one-shot approval, file move/delete only through a journaled ChangeSet, durable task/session files, non-inference Desktop queue/draft handoff, an opt-in local approval/monitoring/workspace-admin/setup UI, a Windows-only tray companion, and a per-user installer with bundled Node/tunnel-client, but **the Agent, Desktop, UI, and tray remain local surfaces without an OS sandbox**.

This is not a production-grade security design and does not constitute a "completely secure" claim. Path validation is not an operating-system sandbox; TOCTOU remains; there is no TLS, multi-user isolation, audit log, complete approval UI, or OS sandbox. OpenCode runs with the current user's permissions, and `build` mode can execute file and shell tools.

## 1. Assets and Trust Boundaries

| Asset | v0.8.0 status | Description |
| --- | --- | --- |
| Workspace files | Readable; writable/movable/deletable with separate policies | Core asset; contains source code, configuration, and potentially sensitive content |
| Workspace directory structure | Enumerable | `workspace_tree` / `file_find` / `file_search` |
| Workspace context | Bounded read | AGENTS.md, README, explicit files, optional Git/agent/task metadata |
| Git metadata/history | Read-only | status/diff/log/show/branch list; no write operations |
| ChangeSet journals and backups | Local plaintext files | Under `<dataDir>/changesets`; may contain workspace-relative paths and original file content |
| Soft-deleted files/trash | Local plaintext files | Under `<dataDir>/trash`; **deleted content remains on disk** |
| Approval records | Local plaintext one-shot records | Under `<dataDir>/approvals`; ids are bearer secrets, not encrypted |
| Agent prompt/output | Prompt is memory-only; output/logs persist | Prompts, model output, and file content read by OpenCode may be sent to the provider. Task output/results/logs are stored locally and may contain prompt fragments |
| Agent tool capabilities | Determined by OpenCode `plan`/`build` | `build` can write files and execute shell commands; this is not Bridge providing arbitrary shell tools |
| Task store | Local plaintext files | `<dataDir>/tasks/<taskId>/{meta.json,events.ndjson,result.json}`; may contain output, model text, tool names, ids, timestamps; no prompt field |
| Session store | Local plaintext files | `<dataDir>/sessions/<ags_uuid>.json`; contains public id, internal native `ses_` id, title, mode, status |
| Local token | Optional, environment variable | Shared secret; not multi-user authentication |
| UI token | In-memory per start; URL fragment | Local UI setup/config-admin bearer secret (approvals/workspace/Tunnel/Agent/Desktop setup); not multi-user authentication; not logged or persisted to config |
| Windows tray | Local per-user WinForms companion | Optional supervisor; holds the current UI URL/token in memory and opens the default browser; no listener; no admin |
| Windows installer | Per-user setup executable | Bundles Node/tunnel-client/app; writes default config only if missing; unsigned; no auto-update/service |
| Tray settings | `%APPDATA%\AgentBridgeTray\settings.ini` | `node.exe`/`dist/index.js`/optional data home only; never the token or runtime key |
| Tray control channel | Private stdin/stdout pipes | Ready line contains the UI token; `shutdown`/EOF control; not a TCP port; never logged by the tray |
| OpenAI runtime key | Plaintext in `config.json` | `start` passes it to `tunnel-client` via the child-process environment; it does not enter logs/health/MCP output and is not passed to the Agent |
| Model provider credentials | Managed by OpenCode/user environment | The Agent child process inherits the environment needed by the provider |
| Service version/platform info | Exposed via the health endpoint | Kept minimal |
| Audit records | None | No audit log or event dispatcher; task logs are not an audit trail |
| Native OpenCode session data | Outside Bridge | The native id is mapped internally; transcript content is not stored by Bridge |

Trust assumptions:

- The current operating-system user and local environment are basically trusted.
- Other processes on the same machine are **not necessarily** trusted; they may read environment variables, access loopback, forge Host/Origin, read/tamper with approval/journal/trash/task/session files, or race on filesystem paths as the same user.
- When using Secure MCP Tunnel, OpenAI is a party in the data path; MCP payloads (including file contents, context, diffs, ChangeSet plans, approval ids, Agent prompts/output) pass through OpenAI.
- When the Agent is enabled, the configured model provider is also a party in the data path; file content read by OpenCode, prompts, and output may be sent to the provider. Bridge task logs/results and session metadata are also returned through MCP and therefore traverse the Tunnel.
- Remote MCP clients and all tool inputs are untrusted; workspace content may also contain prompt injection or malicious repository configuration. Agent output is equally untrusted.

## 2. Threat Model

| Threat | Scenario | Current impact | Control | Residual risk |
| --- | --- | --- | --- | --- |
| Path traversal | Passing `../`, absolute paths, drive letters, UNC, file URLs | Read/write files outside the workspace | Relative-path normalization, reject absolute/UNC/control characters, reject `..`, realpath containment | TOCTOU; hard links; other reparse points |
| Symlink/junction escape | A link inside the workspace points to an external directory/file | Read/write external content | Per-path-component `lstat`, reject symlinks/junctions; root checked too; traversal does not follow links | Replacement between check and open (TOCTOU); not all Windows reparse points are identified separately |
| Sensitive file reads | Reading `.env`, private keys, `.git/config` | Leak credentials/repository information | Default blocked paths; `.git` always blocked; CLI/MCP errors contain no paths | Custom `blockedPaths` may relax non-`.git` patterns; hard links can bypass pathname rules |
| Unauthorized writes | A remote client overwrites source/configuration | Data destruction/backdoors | `filesystem.write/copy/move/delete` default to `deny`; `--write` grants write+copy; expected hashes; atomic writes; direct write/patch approval; ChangeSet policy/approval | Callers with write permission can change any unblocked file; approval is local and not an audit trail; read permissions cannot use approval |
| ChangeSet partial failure | A later change fails after earlier files were modified | Mixed on-disk state | Preflight, journal, per-file backups, staging, reverse rollback, startup recovery | Not a database transaction; rollback/recovery are best effort; external races; `ROLLBACK_FAILED` possible |
| Soft delete / trash exposure | A remote client deletes a file via ChangeSet | Deleted content remains on disk | Explicit `filesystem.delete` policy, approval support, soft delete to `<dataDir>/trash` | Not secure erasure; trash is readable by same-user processes; no automatic retention/purge policy |
| Approval replay/forgery | Reusing an approval for a different direct write/patch, ChangeSet, or Agent prompt; or editing a record | Unauthorized file/Agent operation | One-shot consume, TTL, stable `paramsHash`, status transitions, in-process serialization | Records are plaintext; same-user process can read/tamper; no signature, audit, or multi-user attribution |
| Approval id leakage | Approval id appears in logs/screenshots/shared docs | Local party can approve/consume or inspect the request | Ids are not logged; CLI validates `apr_<uuid>`; not exposed as an MCP tool | The id is a bearer secret when passed in MCP/CLI; same-user processes can see files/arguments |
| Malicious Git repository | `.gitattributes` configures a clean filter | `git status/diff` triggers arbitrary commands | Empty attribute source; `--no-ext-diff`/`--no-textconv`; fixed arguments; no shell | Git version/configuration behavior; child processes left by timeouts; no OS sandbox |
| Git ref/object-spec injection | Passing an option-like ref or a `:` path to `git_show` | Read the wrong object or inject an option | Ref validation, resolve to full OID, reject `..`/leading `-`/control chars, reject `:` in show paths | Git version differences; validated refs can still name unexpected commits if the repository is malicious |
| Git environment injection | Inheriting `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_CONFIG_*` | Operating on the wrong repository/injecting configuration | Environment allowlist; explicitly setting safe variables; `-C` workspace root | Git's own configuration/version differences |
| Repository root confusion | The workspace is a repository subdirectory | Read/write the parent repository | `rev-parse --show-toplevel` + exact realpath comparison; subdirectory returns `GIT_ROOT_MISMATCH` | The workspace root is replaced after the check (TOCTOU) |
| Output leakage | Errors/logs contain absolute paths, usernames | Leak host structure | Service-layer errors contain no paths; `tool-result.ts` fallback; safe details filtering; log redaction | Normal tool output still contains workspace-relative paths and file contents; error details may carry hashes/ids |
| Output/resource exhaustion | Huge files, directories, diffs, searches, batches, contexts | OOM/timeouts | `maxFileBytes`, `maxOutputBytes`, `maxBatchChanges`, `maxBatchBytes`, `maxContextBytes`, maxLines, maxEntries, maxResults, walk limits, Git timeout | Many small files/requests can still consume CPU/IO; no local rate limiting |
| Browser/DNS rebinding | A malicious web page requests loopback | Invoke local tools | Host/Origin validation; no CORS; optional token | Host/Origin are not authentication; same-machine processes can forge them |
| Local token leakage | The token appears in scripts/logs/screenshots | Unauthorized local invocation | Token is not in configuration/logs/health output; errors do not echo it; constant-time comparison | Environment variables are visible to same-user processes; a shared secret cannot be attributed |
| UI token leakage / drive-by request | A malicious page or local process obtains the UI URL/token | Approve/deny local approvals, read task/session data, edit workspace registration/permissions, or change Tunnel/Agent/Desktop Setup | Per-start token, URL fragment consumed once, `sessionStorage`, Host/Origin validation, no CORS, JSON-only RPC, custom header | Same-user processes/browser extensions can read terminal output or sessionStorage; the token is a setup/config-admin bearer secret, not identity or audit |
| UI workspace privilege escalation | A party with the UI token widens workspace permissions or registers a directory | Grant file/Agent/desktop access to a new path, then invoke MCP/Agent operations | Token is per-start and loopback-only; v6 schema validation; delete/path changes require idle workspace; changes apply only to subsequent operations | A same-user process can read the token/config; there is no multi-user authorization/audit; an already-running task keeps its old grant |
| UI workspace path disclosure | The admin page displays an absolute configured path | Leak local directory structure to a viewer of the local UI | Path appears only in token-protected workspace-admin RPC, never in MCP/health/logs/Tunnel output; browser URL contains no path | Shoulder surfing/screen sharing and same-user process access remain; the path is not a secret in the same-user threat model |
| UI Setup privilege escalation | A party with the UI token changes Tunnel/Agent/Desktop configuration or replaces the runtime key | Enable a tunnel, Agent mode, or Desktop handoff, or redirect the tunnel credential | Setup is token-protected and loopback-only; runtime key is write-only; active tasks block apply; server/security/approvals/logging are not editable; config writes are schema-validated/atomic | Same-user processes can read the token/config; an already-running task keeps its captured config; no attribution/audit |
| UI approval CSRF | A malicious web page attempts a cross-origin POST | Approve a pending destructive operation | No CORS, Origin validation, required custom token header, `application/json` body, no GET mutations | Browser/extension compromise or same-user process can still act; no audit trail |
| UI content injection | Task output/log text contains HTML/script | Execute script in the local UI | React text rendering, no `dangerouslySetInnerHTML`, CSP `script-src 'self'`; no external assets | A compromised local bundle or browser extension is outside this control |
| UI static traversal | Request `/ui/../...` or encoded separators | Read files outside `dist/web` | Decode once, reject control chars/backslashes/`..`, containment check, reject symlinks, realpath check | TOCTOU on build assets; the build directory is local and trusted |
| Tray token leakage | Tray writes the UI URL/token to settings, registry, a log, a tooltip, or an external URL | Local bearer secret disclosure; UI config-admin actions | Token is kept in memory, passed only over the private child pipe and to the validated loopback UI URL; never written to tray settings/logs | Browser history, crash dumps, screen sharing, and same-user process memory remain residual exposure |
| Tray control-channel spoofing | A same-user process injects text into the Bridge's stdin or reads stdout | Premature shutdown or token disclosure | Pipes are created by the tray parent/child; the tray does not use TCP; the ready line is not logged | A same-user process can already read/inject into processes or files; this is not a new isolation boundary |
| Tray orphan processes | Tray crashes/exits while Bridge/tunnel/Agent children run | Orphaned local work and resources | Windows Job Object with `KILL_ON_JOB_CLOSE`; graceful `shutdown` first; Job Object fallback | If job assignment fails (for example an existing job restriction), only the child process is killed; residual child cleanup is best effort |
| Tray autostart tampering | Another same-user process edits the HKCU Run value | Start a different executable at login | Per-user HKCU only, no admin; value is a quoted executable path; menu can remove it | Same-user processes can edit HKCU; there is no signature or integrity check |
| Tray settings tampering | `settings.ini` points Node/entry at a malicious executable | Arbitrary same-user code execution when the tray starts Bridge | Settings file is user-owned; tray runs `asInvoker`; paths are validated as existing files but not signed | Same-user code execution is already possible; the tray does not add privilege |
| Malicious workspace content | A file contains prompt injection | Induces the Agent to read/send sensitive content or perform operations | `plan` by default; `agent.plan`/`agent.build` denied by default; only final text/tool names returned; context is data | The model may still be injected; `build` can execute shell commands; no content classification/DLP |
| Agent over-authorization | Configuring `mode=build` or `agent.build=allow` | OpenCode modifies files, executes shell commands | Explicit policy; optional approval; plan default; documented warnings | Non-interactive `run` auto-approves tools; approval authorizes the task, not each tool; no OS sandbox |
| Agent approval bypass | Reusing an approval with a different prompt/mode | Run unintended build task | Hash binds workspace/agent/mode/prompt; one-shot/TTL | Same-user approval-store tampering; no signature; no audit |
| Agent environment leakage | The child process inherits Bridge/tunnel secrets | Credentials read by the Agent or injected content | Remove `AGENT_BRIDGE_*`, `CONTROL_PLANE_API_KEY`, `NODE_OPTIONS`, etc. | Provider credentials are inherited by design; same-user processes can still read the environment |
| Tunnel child-process management | `start` launches `tunnel-client` | Abnormal child, orphan processes, key in logs | Fixed command/arguments, no shell, process-tree termination, status reporting, no key printing | No automatic restart/Job Object; tunnel-client's own logs may contain sensitive information |
| Agent process leftovers | Timeout/cancellation/crash | Orphan processes continue executing | Timeout, AbortSignal, Windows `taskkill /T`, POSIX process group | Best effort; Job Object/stronger isolation unimplemented |
| Agent output leakage | The model repeats paths/secrets in text | Information exposed to the remote client | Only final text/tool names exposed; workspace root replaced with `<workspace>`; tool arguments/output not returned | The model may output other absolute paths or sensitive content; not DLP |
| Agent task ID abuse | A same-machine/same-client party obtains the task id | Read task output/logs or cancel the task | `task_<uuid>` is unguessable; task tools require the id; prompts are not returned | The task id is a bearer handle; no user/client binding; task files are readable by same-user processes |
| Task store/log exposure | A same-user process reads `<dataDir>/tasks` | Leak model output, file content, tool names, or prompt fragments | Local file permissions (0700/0600 best effort); docs warn that logs/results are sensitive; prompts are not persisted | Files are plaintext and not encrypted; no redaction/DLP of model output; task text can contain secrets read by the Agent |
| Task/session enumeration | A client with MCP access calls `task_list`/`agent_session_list` | Discover task/session ids and read summaries/logs/results across workspaces | Optional local token/Host/Origin guard the endpoint; ids are unguessable | Neither list tool is workspace-permission-scoped; treat the MCP endpoint as the access boundary |
| Session mapping exposure | A same-user process reads `<dataDir>/sessions` | Learn the internal native `ses_` id/title/mode and hijack native state | Public APIs return only `ags_` ids; session store is local | Native id is persisted plaintext; no encryption or audit; same-user tampering possible |
| Session concurrency/reuse | Two prompts race on one session | Interleaved native turns or duplicated work | In-process serialized SessionService; one active task per session; `SESSION_BUSY` | No cross-process lock; multiple Bridge processes on one data directory are not coordinated |
| Restart/interrupted tasks | The service restarts with active queued/running work | Orphaned processes or duplicate side effects | On startup active tasks become `interrupted`; no automatic retry; sessions reconcile to active/recovery_failed | Already-executed side effects cannot be rolled back; OpenCode child processes may survive a hard crash |
| Task/session resource growth | Many tasks/sessions accumulate | Disk exhaustion; unbounded local history | In-memory `maxTasks`/retention keep listings bounded; per-event text cap | No disk pruning/retention policy; task/session directories grow until manually managed |
| Tunnel/provider data exposure | Prompts, context, file contents, diffs, ChangeSet plans, task logs/results, output pass through Tunnel/provider | Data passes through OpenAI or the model provider | Documentation clearly states the data path; Tunnel uses HTTPS; the local token only protects the local segment | OpenAI/provider can see the payload; no end-to-end confidentiality |
| Supply chain | npm dependencies/Git binary/tunnel-client are replaced | Arbitrary code execution/credential theft | Pin dependencies; `bun.lock` uses the public registry; `tunnel install` downloads from the official GitHub release and verifies SHA-256; binaries are not committed | Only `SHA256SUMS.txt` is verified, not Sigstore/signatures; the OpenCode binary source must be verified by the user |

## 3. Permission Model (v6)

Write/copy/move/delete, Git stage/commit, Agent plan/build, `command.profiles`, and `artifact.upload` support `allow`, `deny`, and `approval`. Read fields (`filesystem.read`, `git.read`, `artifact.read`) are **allow/deny only**; there is no read-approval flow. `command.arbitrary` must always be `deny`:

```json
{
  "filesystem": {
    "read": "allow",
    "write": "deny",
    "copy": "deny",
    "move": "deny",
    "delete": "deny"
  },
  "git": { "read": "allow", "stage": "deny", "commit": "deny" },
  "agent": { "plan": "deny", "build": "deny" },
  "command": { "profiles": "deny", "arbitrary": "deny" },
  "artifact": { "read": "allow", "upload": "deny" }
}
```

- Defaults: `filesystem.read=allow`; all other filesystem actions `deny`; `git.read=allow`; `git.stage`/`git.commit=deny`; `agent.plan`/`agent.build=deny`; `command.*=deny`; `artifact.read=allow`; `artifact.upload=deny`.
- `command.arbitrary` **must always be `deny`**; the schema rejects `allow`/`approval`.
- `workspace add` is read-only by default; `--write` grants `filesystem.write` and `filesystem.copy`; move/delete stay denied. `--agent` grants only `agent.plan`.
- `approval` means the operation does not execute until a local, one-shot, TTL-bound approval with a matching parameter hash is consumed. It applies to direct `file_write`/`file_patch`, ChangeSet write/copy/move/delete, and Agent plan/build.
- `git.stage`, `git.commit`, `command.*`, and `artifact.*` are reserved fields. **No Git write/stage/commit, command, or artifact tool exists**; setting a policy does not create a capability.
- `workspace_list` / `workspace_info` / `workspace_status` do not require file/Git permissions; they return only safe summaries. `workspace_context` requires `filesystem.read`.
- `file_write` / `file_patch` require `filesystem.write` (`allow` or `approval`); `file_apply_changes` checks each change's write/copy/move/delete policy; Git read tools require `git.read`.
- `agent_run` checks `agent.plan` or `agent.build` for the selected mode; `agent_list` / `agent_task_status` / `agent_task_cancel` do not require workspace permissions but require an agent/task id.
- Task tools (`task_list`, `task_logs`, `task_result`, `task_cancel`) do not require a workspace permission; the task id is the access credential. `task_list` is not workspace-permission-scoped, so a caller that can reach the MCP endpoint can enumerate task ids and then read summaries/logs/results. The MCP endpoint/token is the effective access boundary, not per-workspace authorization.
- `agent_session_create` checks that the workspace and agent are registered/available but does not check `agent.plan`/`agent.build`; `agent_session_prompt` checks the session's fixed mode policy. Session list/info/messages/close require only the session id, and `agent_session_list` is not workspace-permission-scoped. Session prompt approval binds workspace/agent/mode/prompt, not the session id.
- Permission checks run after `WorkspaceManager.require()` and before any file/Git/Agent operation; errors contain only the workspace id and permission key, not paths.
- `approval` is not a sandbox; a caller with `allow` can execute directly, and OpenCode build still auto-approves its own tools.

## 4. Workspaces and Roots

- Only workspaces registered in `config.json` can serve as tool roots; tools cannot pass arbitrary absolute directories.
- `WorkspaceManager` runs `realpath` on each configured path at construction and captures the canonical root; unavailable workspaces record a short reason and do not prevent service startup.
- Unavailable reasons: path is not absolute, path does not exist, not a directory, filesystem root, cannot resolve/access.
- Filesystem roots (`C:\`, `/`) cannot be registered as workspaces.
- `WorkspaceManager.require()` re-runs `realpath` on the configured path before every tool operation, compares it with the canonical root captured at construction (case-insensitive on Windows), and confirms it is still a directory; a mismatch returns `WORKSPACE_CHANGED`.
- `workspace_status` reports an unavailable/moved root as `available: false` with a short reason instead of using it.
- MCP summaries return only id, name, `rootLabel` (basename), and v6 permissions (including `desktop`); no absolute paths. `workspace_context` may include the same safe summary on its first page.
- The local CLI `workspace list` prints paths; this is local-user-visible information and does not enter MCP.
- `workspace remove` removes only the registration, not files, approvals, journals, or trash.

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
- On Windows, any path segment containing `:` returns `INVALID_PATH` (NTFS alternate data stream). `git_show` rejects `:` on every platform because of Git object-spec syntax.

Note: percent-encoding (such as `%2e%2e`) is treated as a **literal filename** and is not decoded to `..`; if that file does not exist, `NOT_FOUND` is returned.

### 5.2 Blocked Paths and `.git`

- `isBlockedPath` runs before filesystem access and matches workspace-relative POSIX paths.
- Patterns without `/` match the basename; patterns with `/` match the relative path; case-insensitive on Windows.
- By default `.env`, `.env.*`, `.git`, `**/*.pem`, and `**/*.key` are blocked.
- **`.git` as a path component is always blocked**, even if `security.blockedPaths=[]`; `.gitignore` is not a `.git` component and is not blocked by default.
- Custom `blockedPaths` can add patterns but cannot unblock `.git`.
- `workspace_tree` / `file_find` / `file_search` skip blocked paths; direct read/write/stat/ChangeSet operations return `PATH_BLOCKED`.
- `security.ignoredDirectories` only affects traversal (tree/find/search): matching directory names are not recursed into or returned; `.git` is always ignored. `workspace_context` does not traverse directories, but every file it reads still goes through FileService and blocked-path checks.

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
- ChangeSet preflight, journal, backups, staging, and recovery add detection/repair but do not close the race.
- Reads have no file-handle lock; there are no platform-specific open flags such as `O_NOFOLLOW`.

Therefore: **path validation is not a complete isolation boundary**. Genuine high-assurance isolation requires an OS sandbox, container, dedicated low-privilege account, or file-handle-level validation.

## 6. File Limits, Writes, ChangeSets, and Soft Delete

- `security.maxFileBytes` defaults to 1 MiB, range 1 KiB–8 MiB; reads, writes, patches, ChangeSet content, and search are constrained by it.
- `security.maxOutputBytes` defaults to 256 KiB, range 1 KiB–1 MiB; used for output budgets of file reads, batch reads, context, tree, find/search, and Git.
- `security.maxBatchChanges` defaults to 50 (1–200); `security.maxBatchBytes` defaults to 4 MiB (1 KiB–16 MiB); `security.maxContextBytes` defaults to 64 KiB (1 KiB–1 MiB).
- `file_read` reads at most 200 lines by default and at most 2000 lines; output is truncated by complete lines.
- `file_read_batch` accepts at most 50 files and a total content budget; per-file failures do not abort the batch.
- `file_write`'s MCP schema limits `content` to 1,048,576 characters; the service also requires UTF-8 bytes ≤ `maxFileBytes`.
- Overwriting an existing file requires `expectedHash`; supplying `expectedHash` for a new file is rejected.
- Single-file writes use a `.agent-bridge-<pid>-<random>.tmp` temporary file, `fsync`, target revalidation, and `rename`; on failure, cleanup of the temporary file is best effort.
- Direct `file_write`/`file_patch` honor `filesystem.write=approval`; an approval binds the exact file parameters and is consumed once. A no-op patch does not consume an approval.
- **Move/delete are available only through `file_apply_changes`**, with separate permissions and expected hashes. There is no standalone delete/move tool and no recursive directory delete.
- ChangeSet move/delete may require `approval`. Approval is one-shot and bound to the exact change set.
- ChangeSet delete is a **soft delete** to `<dataDir>/trash/<transactionId>/...`; the file is not erased. Trash content is local plaintext and may contain sensitive data.
- ChangeSet journals/backups under `<dataDir>/changesets` may contain workspace-relative paths and original content; they are local plaintext. Completed transactions keep the journal; startup recovery cleans what it can.
- Rollback and startup recovery are best effort. A failed rollback returns `ROLLBACK_FAILED` and leaves the journal for recovery; do not claim that a multi-file ChangeSet is atomic or always fully reverted.
- `file_patch` is literal replacement, not a unified diff.
- There is no local rate limiting; a remote client can consume CPU/IO with many small requests.

## 7. Local Approvals

- Approval records are plaintext JSON files under `<dataDir>/approvals`, with `0700` directory/`0600` file permissions best effort.
- **They are not encrypted.** A same-user process — including an unsandboxed Agent — could read, modify, delete, or fabricate records. File permissions and in-process serialization are not tamper protection.
- Approval ids are local bearer secrets. They are not logged by Bridge and are never registered as an MCP tool, but they are sent in MCP requests when retrying and can be read from the store.
- Statuses are `pending`, `approved`, `denied`, `expired`, `used`. Reads expire stale pending/approved records; consume requires an approved, unexpired, unused record with a matching `paramsHash`.
- Direct `file_write` approvals bind `{ path, content, expectedHash, createParents }` (`fs.write`); direct `file_patch` approvals bind `{ path, expectedHash, edits }` (`fs.patch`).
- ChangeSet approvals bind the canonical ordered set (`fs.changeset`) and cover nested writes/patches without double consumption; Agent approvals bind workspace/agent/mode/prompt. Changing parameters changes the hash and invalidates the approval.
- TTL is `approvals.ttlSeconds` (default 300, 30–3600). There is no "approve once, allow forever" mode.
- `approvals.enabled=false` disables ChangeSet approval creation (`APPROVAL_DISABLED`); direct writes/patches and Agent tasks that require approval fail with `APPROVAL_REQUIRED` because local approvals are unavailable.
- There is no approval signature, audit log, user attribution, or remote approval API. The local CLI and the opt-in loopback UI are the only approval interfaces; the UI calls the same one-shot service and is not an audit system.

## 8. Read-Only Git Hardening

### 8.1 Root and Commands

- Only `git_status`, `git_diff`, `git_log`, `git_show`, and `git_branch_list` are implemented; there is no push/pull/fetch/reset/clean/checkout/stage/commit.
- The workspace must be the **exact root** of the repository: the realpath of `git -C <root> rev-parse --show-toplevel` must equal the workspace canonical root (case-insensitive on Windows). A subdirectory returns `GIT_ROOT_MISMATCH` and never operates on the parent repository.
- Every Git command passes `-c safe.directory=<canonical workspace root>`. This lets a registered workspace whose `.git` was created by another local account (for example a sandbox) work without reading the user's global Git config. The value is the revalidated canonical root, never `*`.
- If `.git` is a symlink/junction, `GIT_ROOT_MISMATCH` is returned.
- Only `spawn("git", args)` is used, with `shell: false` and fixed argument arrays; paths go after `--`.
- There are no arbitrary Git command arguments; user paths are only literal pathspecs.

### 8.2 Environment

The Git child process uses an allowlist environment and does not inherit arbitrary `GIT_*`:

- Only basic variables such as `PATH`, `PATHEXT`, `SYSTEMROOT`, `SYSTEMDRIVE`, `WINDIR`, `COMSPEC`, `TEMP`, `TMP`, `TMPDIR`, `LANG`, `LC_*`, `NUMBER_OF_PROCESSORS`, `OS`, and `PROCESSOR_*` are kept.
- Explicitly set: `GIT_OPTIONAL_LOCKS=0`, `GIT_PAGER=cat`, `GIT_TERMINAL_PROMPT=0`, `GIT_LITERAL_PATHSPECS=1`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_ATTR_NOSYSTEM=1`.
- `GIT_CONFIG_GLOBAL` points to `NUL` (Windows) or `/dev/null` to avoid reading user global configuration.
- Does not inherit `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_NAMESPACE`, object/alternate/quarantine/ceiling variables, `GIT_CONFIG_*`, `GIT_ATTR_*`, `GIT_EXTERNAL_DIFF`, or pager/askpass/SSH/proxy variables.

### 8.3 Command Hardening

All Git commands include:

- `--no-pager`
- `--no-optional-locks`
- `--literal-pathspecs`
- `-c color.ui=false`
- `-c core.fsmonitor=false`
- `-c core.untrackedCache=false`
- `--attr-source=<empty-tree>`

`status` additionally uses `--porcelain=v1 -z --branch --untracked-files=normal --ignore-submodules=all`; `diff` uses `--no-ext-diff --no-textconv --no-color --ignore-submodules=all`; `log` uses `-z --no-show-signature --no-color --ignore-submodules=all --no-ext-diff --no-textconv --format=%H%x00%an%x00%aI%x00%s`; `show` uses `--no-ext-diff --no-textconv`; `branch_list` uses `for-each-ref`.

### 8.4 Ref and Object-Spec Validation

- Every user ref is validated and resolved with `rev-parse --verify --quiet <ref>^{commit}` before use; the result must be a 40- or 64-character lowercase hex OID.
- Reject non-strings, empty/overlong refs, surrounding whitespace, leading `-`, `..`, and control characters. A validated ref can still point to an unexpected commit in a malicious repository; treating Git history as untrusted data remains necessary.
- `git_log` cursors embed offset + resolved OID and are rejected (`INVALID_CURSOR`) if invalid or if the ref no longer resolves to the same OID.
- `git_show` rejects `:` in every path segment because Git uses `<oid>:<path>` object-spec syntax; on Windows this also avoids NTFS alternate data streams.
- `git_branch_list` returns only ref names/OIDs/upstream names, never remote URLs.

### 8.5 Empty Attribute Source and Trade-offs

`--attr-source=<empty-tree>` makes Git use an empty tree as the attributes source, thereby **disabling clean/smudge filters, textconv, eol, working-tree-encoding, and diff attributes from the repository's `.gitattributes`**.

Motivation: a clean filter configured in the repository can execute arbitrary commands during `git status`/`git diff`, and `--no-ext-diff` and `--no-textconv` **cannot** block all filters. For untrusted repositories, security takes priority over attribute fidelity.

Cost: legitimate CRLF/LF conversion, working-tree-encoding, and custom diff attributes do not take effect as configured by the repository; diffs may show raw bytes. Documentation and callers must not rely on Git attributes to normalize content.

Empty-tree OID: SHA-1 repositories use `4b825dc642cb6eb9a060e54bf8d69288fbee4904`; SHA-256 repositories compute it via `git hash-object -t tree --stdin` (empty stdin).

### 8.6 Git Residual Risks

- Git versions, repository configuration, and platform behavior may have uncovered differences; hardening is not formal verification. The empty attribute source replaces worktree `.gitattributes`, but repository-local `core.attributesFile`, `.git/info/attributes`, and related Git behavior have not been exhaustively tested; do not treat the hardening as proof that no filter can ever run.
- Timeout only `SIGKILL`s the Git child process; filters/child processes spawned by Git may be left behind in extreme cases (filters are disabled, but Git's own implementation may still spawn child processes). There is no Windows Job Object/POSIX process-group cleanup.
- `safe.directory` trusts the registered workspace root's ownership. If an attacker can replace that root with a malicious repository despite the canonical revalidation, Git's ownership check will not block it; the remaining Git hardening still applies.
- There is no OS sandbox; the Git binary itself and its dependencies still run with the current user's permissions.
- Repository content may contain prompt injection; reading diffs/logs does not execute content, but a remote Agent may be induced to do so.
- Remote URLs are not returned; however, `.git/config` itself is blocked and cannot be read through file tools.

## 9. Agent Execution Security

The Agent is the high-privilege local execution surface. Bridge's controls:

- **Two-layer switch**: `agents.opencode.enabled=true` and per-task `agent.plan`/`agent.build` policy; both default to disabled.
- **Plan by default**: `mode=plan` uses OpenCode `--agent plan`; it has been verified with `opencode-cli 2.4.4` that it does not write files. But this is not an OS sandbox, and OpenCode may still read files outside the workspace.
- **Build is explicitly dangerous**: `mode=build` uses `--agent build`; non-interactive `run` auto-approves OpenCode's file and shell tools (verified). Bridge does not pass `--auto`, but that does not change build's auto-approval behavior. `agent.build` must be `allow` or `approval`; approval authorizes the task, not each OpenCode tool.
- **Per-run/session mode**: `agent_run.mode` selects plan/build per task; a managed session fixes its mode at creation. The TaskManager checks the matching policy and binds build approval to the prompt/mode.
- **Fixed process arguments**: `spawn` uses a fixed executable, argument array, `shell: false`, `cwd=workspace root`, `windowsHide`; the prompt is the last argument, and `--` terminates option parsing. One-off tasks pass `--archived`; managed sessions pass `--session <native ses_id>` and omit `--archived`.
- **Environment minimization**: removes `AGENT_BRIDGE_*`, `CONTROL_PLANE_API_KEY`, `NODE_OPTIONS`, `NODE_PATH`, `BUN_OPTIONS`, and the actual variable name specified by `server.authTokenEnv`; keeps the credentials needed by the model provider (a prerequisite for the Agent to work).
- **Lifecycle**: timeout, cancellation, and output overflow trigger process-tree termination; Windows `taskkill /PID <pid> /T /F`, POSIX process-group `SIGKILL`. This is best effort, not a Job Object.
- **Output boundary**: only final text and tool names are returned to MCP; tool arguments/output, native session ids, pids, or prompts are not returned; the workspace root is replaced with `<workspace>`. Error messages are further scrubbed of home directories/whitespace.
- **Task boundary**: `task_<uuid>` is a bearer handle. Metadata, ordered events, and terminal results are persisted under `<dataDir>/tasks` in plaintext; task logs/results may contain model output or prompt fragments. Prompt text is memory-only. On restart, active tasks become `interrupted` (`TASK_INTERRUPTED`) and are never retried; `task_retry` is not an MCP tool.
- **Concurrency boundary**: default 1, maximum 4; submissions above the limit are queued FIFO. `AGENT_BUSY` indicates the in-memory `maxTasks` limit, not the concurrency limit. At most 100 in-memory records, terminal eviction after 1 hour; no disk pruning.
- **Data path**: prompts, file content read by OpenCode, model output, task summaries/logs/results, and Bridge session summaries/messages are returned through MCP and therefore pass through the Tunnel. They are also sent to the configured model provider where applicable. Bridge does not log prompts or task log text, but the provider/OpenCode may persist its own sessions.
- **Session boundary**: a public `ags_<uuid>` maps to an internal native `ses_<uuid>`. The native id is persisted in `<dataDir>/sessions` but never returned by summaries, info, messages, or task snapshots; Bridge also does not write it to task logs by design. One active task per session; messages are Bridge task summaries, not the native transcript. Session records are plaintext. Real native `--session` resume is unverified.

Still unresolved:

- No OS sandbox/low-privilege account; the Agent runs with the current user's permissions.
- No content classification/DLP; model output and task logs may contain paths or sensitive content.
- Task/session files and approval records are plaintext, same-user-readable, and not encrypted; there is no audit log, event stream, or client/user binding.
- No signature/tamper protection for local approval records.
- No disk retention/pruning policy for task/session files; history grows until an operator manages it.
- No real native session resume verification; managed sessions may behave differently across OpenCode versions.
- Process-tree cleanup, output redaction, and workspace root replacement are all best effort.

## 10. HTTP, Token, and Transport

- Binds only `127.0.0.1`, `localhost`, `::1`, `[::1]`; rejects `0.0.0.0`, LAN IPs, and public domains.
- Both `/mcp` and `/health` perform Host and Origin validation; there are no CORS headers.
- Optional local token: when the environment variable named by `server.authTokenEnv` exists, `/mcp` additionally requires `X-Agent-Bridge-Token`; uses `crypto.timingSafeEqual`; 401 does not echo the expected value.
- Token validation runs after Host/Origin; a correct token cannot bypass an invalid Host/Origin.
- `/health` does not require a token but still performs Host/Origin validation; it contains no workspaces, paths, environment variable values, or secrets.
- Request body limit: `max(4 MiB, 2 × security.maxFileBytes)`; 4 MiB by default; up to 16 MiB when `maxFileBytes=8 MiB`.
- `maxToolInputElements=10,000`; `headersTimeout` 10s, `requestTimeout` 30s, `keepAliveTimeout` 5s, `maxHeadersCount` 100.
- Security response headers: `Cache-Control` contains `no-store` (measured `/mcp` value `no-store, no-cache, no-transform`) and `X-Content-Type-Options: nosniff`.
- No local TLS; a high-privilege process on the same machine can read loopback traffic.
- No local rate limiting, audit logs, multi-user isolation, or OS sandbox.

### 10.1 Local Web UI

- `agent-bridge start` serves `/ui/*` and `/api/rpc` on the same loopback server by default; `--no-ui` makes both return 404.
- The UI uses a per-start token generated from 32 random bytes. The token is printed only in the `/ui/#token=...` startup URL, stored by the browser in `sessionStorage`, and removed from the visible URL immediately.
- Every `/api/rpc` request requires `X-Agent-Bridge-UI-Token`; comparison uses `crypto.timingSafeEqual`. The token is not written to config, logs, `/health`, or MCP responses.
- `/ui` and `/api` reuse Host and Origin validation. No CORS headers are added.
- RPC accepts only `POST` + `application/json` with a 64 KiB body limit. Form/text bodies are rejected; there is no GET-based data access.
- Responses set a restrictive CSP (`default-src 'self'`, no inline scripts, no external assets), `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and no-store caching.
- The browser URL never contains approval/task/session ids; ids stay in the JSON body. RPC failure logs contain only the operation name, status, and safe error code, never ids or parameters.
- Approval mutations call the existing `ApprovalService`; one-shot, TTL, and paramsHash rules are unchanged. Approve/deny is blocked when `approvals.enabled=false`.
- Workspace administration loads the on-disk v6 config, validates through `parseConfig`, saves atomically, then calls `WorkspaceManager.applyConfig()` so new operations see the new workspace/path/name/permissions without a restart. The token therefore also authorizes local workspace config writes.
- Workspace admin responses include the configured absolute path for editing. This is limited to the token-protected local UI; it must never be added to MCP summaries, `/health`, logs, or Tunnel payloads. The safe `workspaces.list` RPC still uses basename labels only.
- Workspace deletion removes the registration only and never deletes files. Delete and path changes are refused while the workspace has active tasks or non-closed sessions. A task already running keeps its captured root/permissions until it finishes; the UI does not claim live revocation of in-flight work.
- External `config.json` edits are not watched; `workspaces.reload` applies them after the same busy guards. The Setup page can also write Tunnel, OpenCode Agent, and Desktop Handoff settings and trigger an in-process service reload.
- The Setup page's `setup.apply` writes Tunnel/Workspace/Agent/Desktop settings and rebuilds the service graph in the same process. It rejects with `BRIDGE_BUSY` while a task is queued/running. It does not expose server host/port, security, approvals, logging, arbitrary command paths, or runtime-key readback.
- The tunnel runtime key is a write-only field in the Setup UI. It is sent only in the loopback JSON body, stored in the plaintext config, cleared from the form after save, and must never appear in URLs, logs, `/health`, MCP responses, or `setup.status`. A same-user process can still read `config.json`.
- Enabling Agent/Desktop changes the MCP tool set on the next request; the UI token and HTTP listener stay the same. This is not a live revocation claim for tasks already running (the active-task guard prevents applying while they run).
- The UI is **not** an audit system, does not attribute approvals, has no multi-user authorization, and does not add TLS. It must not be exposed through the Tunnel.
- Task output, results, and logs are rendered as plain text and may contain sensitive model output; the UI shows a warning and does not render HTML or Markdown.

## 11. Secure MCP Tunnel Data Path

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

The current data path includes:

- **File contents** returned by `file_read` / `file_read_batch`.
- **Context content** returned by `workspace_context` (AGENTS.md, README, explicit files, Git status).
- Match-line previews returned by `file_search`.
- **Code diffs, commit metadata, file-at-commit content, and ref lists** returned by Git tools.
- **Written content** and ChangeSet plans/conflicts/results from `file_write` / `file_patch` / `file_apply_changes`.
- **Approval ids and parameter hashes** passed as tool arguments/errors when approving file/Agent operations.
- The **prompt** from `agent_run` / `agent_session_prompt`; file content read by the Agent is sent to the configured model provider. The prompt is not persisted by Bridge.
- **Model output** from `agent_task_status` / `task_result`; **task logs** from `task_logs`; **task summaries** from `task_list`; **session summaries/messages** from session tools. Task logs/results may contain prompt fragments, file content, or tool names. Bridge does not return tool arguments/output.
- Workspace names, basename labels, and permissions from `workspace_list` / `workspace_info` / `workspace_status` / `workspace_context`.
- Error messages, safe details, task/session ids, and tool arguments also pass through the Tunnel.

This must be clear:

- **Using the Tunnel does not mean "data stays local"**; OpenAI can see MCP payloads passing through the tunnel.
- The runtime key is a control-plane credential stored in the local `config.json` and passed by `start` to the `tunnel-client` child process; it does not enter Bridge logs/health/MCP output, but the same user can read the configuration file.
- The local token protects only the `tunnel-client → Bridge` segment and does not change the data path visible to OpenAI.
- Secure MCP Tunnel does not support "strict local auth / payload invisible to OpenAI"; if end-to-end confidentiality is required, do not use the Tunnel.
- The Tunnel's 10 MiB, 120-second, and 600-requests/minute limits are enforced by OpenAI; Bridge has its own body/output/timeout limits.
- Approval records, task/session files, and trash/journals stay local unless their content is explicitly included in a tool argument/response; they are still plaintext on the local disk. Task/session storage has no automatic retention or secure erasure.
- The local Web UI is outside the Tunnel data path. It reads the same local services in-process; it must not be exposed through the Tunnel, and doing so would add a second remote surface without TLS/multi-user authentication.

See [`tunnel-setup.md`](tunnel-setup.md) for details.

## 12. Explicit Non-Claims

- No claim of "completely secure", "zero trust", or "production ready".
- No claim that path checks can replace an OS sandbox, container, EDR, dedicated low-privilege account, or file-handle-level isolation.
- No claim that TOCTOU is solved; validation and I/O are separate system calls.
- No claim that hard links are solved; the code does not explicitly reject hard links.
- No claim that all Windows reparse points or Unicode normalization variants are identified.
- No claim that Host/Origin are identity authentication; they are only browser/DNS rebinding protection.
- No claim that the token can resist malicious same-machine processes, malicious administrators, or leaked environment variables.
- No claim that local HTTP is encrypted; loopback traffic has no TLS.
- No claim that rate limiting, audit logging, event streaming, or multi-user authorization currently exist.
- No claim that the local Web UI is an audit system or provides approval attribution, signing, multi-user authorization, or TLS. Its per-start token is a local convenience bearer secret, not identity.
- No claim that the UI token in terminal output or browser `sessionStorage` is safe from a same-user process, malicious browser extension, or shoulder surfing.
- No claim that the Setup page is a secure secret store: the tunnel runtime key is write-only in the UI but remains plaintext in the local `config.json`, and loopback HTTP is not TLS.
- No claim that UI workspace permission edits are audited, attributed, or revoke already-running tasks; they apply to subsequent operations through the shared `WorkspaceManager`.
- No claim that the workspace-admin absolute path is secret; it is shown in the local token-protected UI and the same-user threat model already exposes `config.json`.
- No claim that ChangeSets are database transactions or that rollback/recovery always succeed.
- No claim that file deletion is secure erasure; it is a soft delete to local trash.
- No claim that approval records are encrypted, signed, tamper-proof, or audited; they are plaintext local JSON.
- No claim that approval ids are safe to log/share; they are local bearer secrets.
- No claim that task/session files are encrypted, tamper-proof, or access-controlled beyond best-effort file modes; they are plaintext local JSON/NDJSON.
- No claim that task logs are an audit trail; they are task progress/output records that can contain sensitive content.
- No claim that task/session storage has a retention, pruning, or secure-erasure policy; it does not.
- No claim that read operations can require approval; `filesystem.read`, `git.read`, and `artifact.read` are allow/deny only.
- No claim that the Agent has an OS sandbox; OpenCode runs with the current user's permissions, and `build` can execute file and shell tools.
- No claim that `agent.build=approval` prevents OpenCode from auto-approving its own tools.
- No claim that Agent output goes through DLP or content classification; workspace root replacement is best-effort only.
- No claim that managed sessions resume a real OpenCode session; native `--session` behavior is unverified.
- No claim that the Tunnel provides end-to-end encryption; OpenAI is a party in the data path.
- No claim that the plaintext runtime key in `config.json` can resist same-user processes, backup software, or malicious administrators; `0600` is not a strong ACL on Windows.
- No claim that `tunnel-client` process management has automatic restart, Job Objects, or full crash recovery; after an unexpected exit, Bridge only marks it `failed`.
- No claim that tunnel connectivity or ChatGPT invocation is verified; the current environment has no tunnel ID/runtime key.
- No claim that the macOS/Linux runtime has been fully smoke-tested; only unit tests for configuration paths/path/Agent/Tunnel exist.
- No claim that the Agent provider does not retain prompts/file contents; the provider's data policy is determined by your account.

## 13. Capabilities That Still Need Work

v0.8.0 has implemented local direct file/ChangeSet/Agent approvals, a limited local Web UI for approvals, read-only monitoring, workspace registration/permission administration, first-run Setup for Tunnel/Agent/Desktop/Workspace with in-process reload, an optional Windows tray supervisor, a per-user installer with bundled Node/tunnel-client, ChangeSet journaling/soft delete, batch reads, workspace context/status, Git ref reads, file-backed task/session/handoff persistence, task logs/results/list/cancel and restart recovery, Bridge sessions with one active task, asynchronous execution, cancellation, timeout, output limits, process-tree termination, basic environment scrubbing, and partial Desktop Handoff. Still needed:

- **Task/session retention**: an explicit disk pruning/retention policy, quotas, secure deletion, and operational guidance. No SQLite is required by the current design; a database remains unimplemented.
- **Task event stream**: progress/event interfaces beyond polling/log pagination; recoverable queries after client disconnection.
- **Native session verification**: a real OpenCode `--session` resume test, plus clear behavior for versions that change the native contract.
- **Command security**: command profiles with fixed executable/argument contracts, environment allowlists, process-tree/log capture, and explicit policy; arbitrary command must remain denied. No command tool exists today.
- **Artifact security**: separate read/upload permissions, size/type controls, and an explicit data path. No artifact tool exists today.
- **Approval hardening**: signed/tamper-evident records, a complete approval UI with attribution and audit trail, and safer local storage. v0.7.0 provides only a limited local approve/deny UI and a tray that opens it; it does not provide attribution, audit, or tamper evidence.
- **Tray/installer hardening**: code signing, auto-update, browser-history avoidance (for example a validated embedded WebView2), and automated WinForms interaction tests. The current installer/tray are unsigned, installer build/clean-VM install is not yet verified, and menu interaction is manually verified only.
- **Git write security**: stage/commit permissions are reserved; any future Git write requires a separate threat model and must not enable push/force/reset/clean.
- **Auditing**: record who requested what and when, without logging tokens/runtime keys/full sensitive content. Current task logs are not an audit log.
- **Isolation enhancements**: evaluate OS sandbox, low-privilege account, file-handle-level open, hard-link/reparse-point checks, and TOCTOU mitigations.
- **Rate limiting/resource quotas**: local rate limiting and per-workspace quotas; currently only Agent concurrency and in-memory task limits exist, with no task/session disk quota.

## 13.1 Desktop Handoff Threat Notes

- Bridge reads the OpenCode Desktop service password from the official local state file. It is a bearer secret; do not log it, return it from MCP, or put it in shared documents. Windows file permissions are not a strong boundary against the same user.
- Native `ses_...` ids are bearer handles. Do not put them in URLs or shared documents.
- The native queue is **not** an isolated draft. `resume:false` prevents inference at handoff time, but the queued item is delivered the next time the session runs; a user who starts a different prompt may also deliver it. The UI should be used to remove unwanted queue items.
- The experimental `new-session` deep link with full prompt content can be retained by Desktop/OS logging and process arguments; it is disabled by default. Do not claim it is a native session draft.
- `agent_native_session_info` returns bounded assistant text and tool names only; tool arguments/output, user prompts, and absolute paths are omitted. Model output is still untrusted/sensitive.
- File fallback writes plaintext Markdown under `.agent-bridge/handoffs`; it is not encrypted or securely erased and may pollute Git. It requires `filesystem.write=allow` and `desktop.draft` permission.
- Do not modify `drafts.sqlite`, `opencode.db`, or other internal OpenCode files; do not simulate keyboard/mouse input; do not start an isolated server and call it the current Desktop.
- Navigation is a request, not a confirmed success. `desktopOpened` must remain false without a public acknowledgement.
- OpenCode project ids can change after `git init`/the first commit, and the loaded location cache can return a stale record. Bridge treats the location hint as advisory, validates the created session against `GET /api/project` and the canonical workspace root, and never weakens the directory check because a project id happens to match. A parent project root is accepted only for a Git repository record (`vcs: "git"`); a Git worktree with the main working tree's canonical is accepted only when the workspace's root commit equals the project id, and that internal check requires `git.read`.
- Mismatch diagnostics include the created native session id (a bearer handle) and path-free directory labels/fingerprints. Do not log the session id, expand the labels to absolute paths, or add the diagnostics to shared documents.
- Bridge never calls OpenCode's location reload/eviction endpoints automatically; they can cancel pending permission/form requests for loaded locations. A stale hint is reported, not mutated.

## 14. Operations and Incident Response

- If token leakage is suspected: immediately change `AGENT_BRIDGE_HTTP_TOKEN` and restart Bridge; inspect local processes and shell history.
- If runtime key leakage is suspected: revoke/rotate the key in the OpenAI Platform and inspect tunnel and account activity; do not look for the key in the repository or logs.
- If an approval id or the UI URL/token leaks: deny/consume the pending request locally, restart Bridge to rotate the UI token, inspect the approval store, and rotate the operation parameters if needed.
- If task/session data may contain leaked secrets: treat `<dataDir>/tasks` and `<dataDir>/sessions` as sensitive, stop sharing logs/results, rotate the exposed credentials, and decide on manual retention with the user. Bridge does not encrypt or auto-purge these files.
- If a ChangeSet fails with `ROLLBACK_FAILED`: stop making changes in the workspace, inspect `<dataDir>/changesets`, and let startup recovery run; restore from backups/trash or version control as needed.
- Do not use `tunnel-client --log.http-raw-unsafe`; it logs raw HTTP, which may contain PII, Authorization headers, tokens, file contents, and complete MCP payloads.
- Do not put `OPENAI_ADMIN_KEY` in a long-running daemon configuration; it is only for tunnel CRUD and has excessive permissions.
- Update `tunnel-client` regularly and verify the release's `SHA256SUMS.txt`; do not commit binaries.
- Do not use recursive delete commands to clean up tests/configuration/workspaces/trash; temporary file cleanup must use only the prefix-validated logic in `tests/helpers/temp.ts`. Documentation must likewise not recommend `Remove-Item -Recurse`, `rm -rf`, or `del /s`.
- When a security issue is found, first stop the service and tunnel, revoke credentials, preserve logs that contain no secrets, and then remediate.
