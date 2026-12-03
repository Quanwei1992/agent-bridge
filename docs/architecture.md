# Architecture (v0.3.0)

This document describes the structures and decisions **implemented in Agent Bridge 0.3.0** (Phase 1 foundation plus the OpenCode Agent adapter). Future phases are explicitly marked as "future" and are not part of the current API.

## 1. Context and Goals

Phase 1 added user-registered workspaces, bounded file reads, explicit file changes, workspace context/status, and read-only Git. The OpenCode Agent adapter and in-memory tasks from the earlier Phase 2 slice remain part of the release:

```text
Remote MCP client (ChatGPT, etc.)
        │
        │ Optional: OpenAI Secure MCP Tunnel
        ▼
tunnel-client (local child process, started/stopped by start)
        │
        ▼
Local Streamable HTTP MCP service
        │
        ├─ bridge_health
        ├─ workspace_list / workspace_info / workspace_tree / workspace_status / workspace_context
        ├─ file_read / file_read_batch / file_write / file_patch / file_apply_changes
        ├─ file_find / file_search / file_stat
        ├─ git_status / git_diff / git_log / git_show / git_branch_list
        └─ agent_list / agent_run / agent_task_status / agent_task_cancel
                   │
                   ├─ ChangeSetService ── ApprovalService (file-backed)
                   │        │
                   │        └─ journal / backups / trash under the data directory
                   │
                   ▼
            TaskManager (in memory)
                   │
                   ▼
            OpenCodeAdapter
                   │ fixed arguments, no shell, per-run plan/build
                   ▼
            opencode CLI (plan / build)
```

Goals:

- Let remote clients read files, collect bounded project context, inspect read-only Git, and apply explicitly described file changes within user-authorized workspaces.
- Make destructive file changes explicit: separate file permissions, preflight, expected hashes, approvals where configured, a journal, backups, soft delete, and best-effort rollback.
- Keep local approvals local: a file-backed CLI flow, never an MCP tool.
- Keep Agent execution explicit: plan/build policy per workspace, optional local approval for build, process-tree cleanup, environment scrubbing, and output limits.
- Preserve stateless MCP, loopback binding, Host/Origin/token protections, and testability.

Non-goals (Phase 2–4): shared Task/Session persistence, SQLite, task event streams, multiple Agents, Bridge arbitrary command/shell tools, Git write/stage/commit tools, artifact read/upload tools, audit/event infrastructure, approval UI, automatic Tunnel restart/full crash recovery, TLS, multi-user isolation, and Agent OS sandbox.

## 2. Component Flow

### 2.1 Startup

```text
CLI start
  │
  ├─ loadConfig() ── config v5 (v1/v2/v3/v4 migrated in memory)
  │
  ├─ TunnelSupervisor(config.tunnel)
  ├─ createBridgeServices(config, logger, tunnelStatus, { dataDir })
  │    ├─ WorkspaceManager(config)
  │    │    └─ realpath + lstat each workspace, record canonical root/availability
  │    ├─ FileService(workspaceManager, security, approvalService)
  │    ├─ GitService(workspaceManager, security)
  │    ├─ ApprovalService(dataDir, approvals.ttlSeconds)
  │    ├─ ChangeSetService(workspaceManager, fileService, security, dataDir,
  │    │                    FileChangeSetPolicy(permissions + approvals))
  │    ├─ AgentRegistry(config.agents) → OpenCodeAdapter
  │    ├─ TaskManager(workspaceManager, registry, approvalService)
  │    ├─ WorkspaceStatusService(workspaceManager, taskManager)
  │    ├─ ContextService(workspaceManager, fileService, gitService, security, metadata)
  │    └─ HealthService(config)
  │
  ├─ changeSetService.recoverPendingChangesets()
  │    └─ scan <dataDir>/changesets; roll back/clean only validated transactions
  │
  └─ startBridgeServer({ config, services })
       ├─ createBridgeMcpHandler(services)
       ├─ node:http server (loopback)
       └─ per request → new McpServer → register 23 tools
```

### 2.2 Tool Invocation

```text
POST /mcp
  │
  ├─ Host validation → Origin validation → optional token validation
  ├─ toNodeHandler (body limit max(4 MiB, 2×maxFileBytes))
  ├─ create McpServer per request
  │
  └─ tool handler
       ├─ workspaceManager.require(id)       # re-realpath/revalidate root
       ├─ permissionFor/assertPermission(...) # v5 file/Git/Agent policies
       ├─ resolveWorkspacePath(...)          # relative path + blocked + symlink + realpath
       ├─ FileService / ChangeSetService / ContextService / WorkspaceStatusService
       │   or GitService
       │   or TaskManager.submit/status/cancel → OpenCodeAdapter
       └─ toolOk / toolError (safe details only)
```

### 2.3 ChangeSet and Approval Flow

```text
file_apply_changes
  │
  ├─ normalize changes, enforce maxBatchChanges, resolve workspace
  ├─ preflight every change in order
  │    ├─ v5 policy: allow / deny / approval (patch counts as write)
  │    ├─ resolve paths with path safety; regular files only
  │    ├─ expectedHash checks, size limits, patch application to memory
  │    ├─ duplicate/path-overlap conflicts
  │    └─ total maxBatchBytes limit
  │
  ├─ dryRun ── return plan/conflicts/approvalRequired; no writes/journal/approval
  │
  ├─ conflicts ── POLICY_DENIED or CHANGESET_CONFLICT
  │
  ├─ approval required and no approvalId
  │    ├─ create pending apr_<uuid> bound to paramsHash
  │    └─ throw APPROVAL_REQUIRED with safe details { approvalId, paramsHash }
  │
  ├─ approvalId supplied ── consume one-shot approval against paramsHash
  │
  ├─ write journal (applying) under <dataDir>/changesets/<cs_uuid>
  ├─ apply steps in order
  │    ├─ write/patch: backup original then atomic replace
  │    ├─ copy/move: stage in destination directory, revalidate, rename
  │    └─ delete: move/copy regular file to <dataDir>/trash/<txn>/...
  ├─ success ── journal completed; clean backups/staging
  └─ failure ── roll back from journal/backups/trash; CHANGESET_FAILED or ROLLBACK_FAILED
```

### 2.4 Direct File Write/Patch Approval Flow

```text
file_write / file_patch
  │
  ├─ workspaceManager.require + validate path, content/edits, expectedHash
  ├─ filesystem.write policy
  │    ├─ allow ── write/patch
  │    ├─ deny  ── PERMISSION_DENIED
  │    └─ approval
  │         ├─ no approvalId
  │         │    ├─ create apr_<uuid> bound to exact file parameters
  │         │    └─ throw APPROVAL_REQUIRED { approvalId, paramsHash }
  │         └─ approvalId ── consume against the exact paramsHash
  └─ atomic write/patch
```

A no-op `file_patch` returns `changed: false` before the approval step and does not consume an approval. ChangeSet nested writes/patches pass `skipApprovalCheck` because the whole ChangeSet was already authorized with one approval. When local approvals are disabled/unavailable, direct write/patch returns `APPROVAL_REQUIRED`; ChangeSet approval creation returns `APPROVAL_DISABLED`.

### 2.5 Agent Approval Flow

```text
agent_run(workspaceId, prompt, mode?, approvalId?)
  │
  ├─ workspaceManager.require + adapter lookup
  ├─ mode = request mode ?? configured agent mode
  ├─ policy = agent.plan | agent.build
  ├─ deny ── PERMISSION_DENIED
  ├─ approval and no approvalId
  │    ├─ create apr_<uuid> bound to workspace/agent/mode/prompt hash
  │    └─ throw APPROVAL_REQUIRED { approvalId, paramsHash }
  ├─ approvalId ── consume against the exact hash
  ├─ concurrency/task limit check
  ├─ store task_<uuid> in memory and run in background
  └─ OpenCodeAdapter(per-run mode, fixed args, shell=false, process-tree cleanup)
```

### 2.6 Workspace Context Flow

```text
workspace_context
  │
  ├─ workspaceManager.require + filesystem.read
  ├─ resolve target directory (default ".")
  ├─ collect candidates:
  │    ├─ AGENTS.md from root down to target (fixed names only)
  │    ├─ root README.md and target README.md
  │    └─ up to 20 explicit workspace-relative files
  ├─ read every candidate through FileService
  │    └─ path safety, blocked paths, binary/size limits, per-file errors
  ├─ accumulate complete files until the page byte budget
  ├─ first page only:
  │    ├─ optional workspace summary { id, name, rootLabel, permissions }
  │    ├─ optional read-only Git status
  │    ├─ safe agent metadata
  │    └─ up to 10 task metadata entries
  └─ return opaque nextCursor when more files remain
```

`workspace_context` does **not** traverse the repository tree and does **not** recursively scan child directories for `AGENTS.md`. It only checks the fixed instruction/README names along the target ancestry, plus explicit files. Content is returned as data, not instructions.

## 3. Code Structure

It remains a **modular monolith**: single process, single repository, directories organized by responsibility.

| Module | Responsibility |
| --- | --- |
| `src/cli` | `init`/`setup`/`start`/`status`/`doctor`/`workspace`/`approvals` commands; presets and shared services |
| `src/config` | Data directory, v5 schema, v1–v4 migration, load/atomic save, environment variable overrides |
| `src/core/health.ts` | Transport-agnostic `HealthService`; appends capabilities when the Agent is enabled |
| `src/core/workspace` | `WorkspaceManager`, v5 permissions, path safety, workspace types |
| `src/approval` | File-backed one-shot approval records, stable params hash, TTL/status transitions, CLI formatting |
| `src/agents` | `AgentAdapter`, registry, OpenCode adapter, process cleanup, in-memory TaskManager |
| `src/services/filesystem` | File tree/read/batch/write/patch/find/search/stat, ChangeSet, journal, shared walker/output budget |
| `src/services/context` | Bounded AGENTS.md/README/explicit-file context, optional metadata, cursor pagination |
| `src/services/workspace` | Live workspace status/availability/permission snapshots |
| `src/services/git` | Read-only Git status/diff/log/show/branch list; ref/OID validation and Git hardening |
| `src/services/process` | `runCommand` (Git) and `probeCommand` (doctor) |
| `src/mcp` | MCP server factory, HTTP transport, shared service construction, tool registration, result wrapping |
| `src/shared` | Errors, safe details, logging, redaction, version constants |
| `src/tunnel` | Official `tunnel-client` release download/verification, `TunnelSupervisor` start/stop and health state |

Future phases add persistence, command, artifact, audit, and sandbox modules within the same process, preserving "one local service + clear module boundaries". Microservices are not introduced until there is an independent scaling requirement.

## 4. WorkspaceManager

- At construction, reads `config.workspaces` and runs `realpathSync.native` on each path, capturing the canonical root.
- Unavailable workspaces do not prevent the service from starting; a short reason is recorded (`path does not exist`, `path is not a directory`, `path is not absolute`, `filesystem root is not allowed as a workspace`).
- `list()` returns MCP-safe summaries: id, name, `rootLabel` (basename), full v5 permissions, available, and optional unavailableReason. **No absolute paths.**
- `require(id)` on every call:
  1. Confirms the id is registered and has a canonical root;
  2. `realpath(config.path)` and compares it with the root captured at construction (case-insensitive on Windows);
  3. `stat` confirms it is still a directory;
  4. Returns the canonical root and a copy of the v5 permissions.
- Returns `WORKSPACE_CHANGED` when the root has been moved/replaced/become a link; error messages contain no paths.
- `WorkspaceStatusService` uses `list()` plus `require()` to report availability and permissions without throwing for a moved root.

## 5. Path Safety

`src/core/workspace/path-safety.ts` is the single entry point for file/Git paths:

1. **Input normalization**: reject control characters, absolute POSIX/Windows paths, drive-relative paths, UNC, `~`, and `file:` URLs; convert backslashes to `/`; `posix.normalize`; reject `..` traversal.
2. **Blocked paths**: match `security.blockedPaths` before any filesystem access; `.git` components are always blocked.
3. **Root check**: `lstat` the workspace root, reject symlinks/junctions and non-directories; `realpath` must be inside the root.
4. **Per-segment lstat**: reject symbolic links at every existing path component (Windows junctions are also reported as symlinks); intermediate components must be directories.
5. **realpath containment**: the target `realpath` must still be inside the canonical root; with `allowMissing`, validate the nearest existing ancestor.
6. **Return**: `{ absolute, relative }`; `relative` is a POSIX-style workspace-relative path.

Traversal utilities (tree/find/search) re-run path safety before reading each directory; directories that disappear/become links are not recursed into and are marked `truncated`. Blocked paths and `ignoredDirectories` are skipped during traversal. `workspace_context` does not use traversal; each candidate file goes through FileService.

ChangeSet preflight uses the same resolver for every source, destination, parent directory, staging file, and recovery path. ChangeSet data-directory paths are separately validated as safe relative paths under `<dataDir>`.

## 6. FileService

`src/services/filesystem/file-service.ts` provides:

```text
tree(workspaceId, { path?, depth?, maxEntries? })
read(workspaceId, { path, startLine?, maxLines? })
readBatch(workspaceId, { files[], maxBytes? })
write(workspaceId, { path, content, expectedHash?, createParents? })
patch(workspaceId, { path, expectedHash, edits[] })
find(workspaceId, { pattern, path?, maxResults? })
search(workspaceId, { query, path?, caseSensitive?, maxResults? })
stat(workspaceId, { path, includeHash? })
```

### 6.1 Reading

- `read` first `lstat`s to confirm a regular file and size ≤ `maxFileBytes`, then reads; it checks the size again after reading.
- Content containing NUL bytes is treated as binary (`BINARY_FILE`).
- `splitLinesWithEndings` preserves each line's original `\r\n` / `\n` / `\r`; `file_read` returns the original line endings between selected lines, but excludes the final selected line's ending, so a multi-line `oldText` can be used with `file_patch`.
- `sha256` is the full-file hash; `maxOutputBytes` truncates by complete lines.
- `totalLines` is the logical line count; a trailing newline does not produce an extra empty line.

### 6.2 Batch Reads

- `readBatch` checks `filesystem.read` once, accepts at most 50 files, and calls `read` per file.
- Each entry reports its own path, content/hash/line range/size or `error`; a bad file does not abort the batch.
- `maxBytes` is clamped to `security.maxOutputBytes`. Content is accumulated until the next complete file would exceed the budget; that entry is returned without `content` and marked `truncated`, and later files are not read.
- The batch response reports `totalBytes`, `maxBytes`, and a batch-level `truncated` flag.
- Entry encoding is always `"utf-8"`.

### 6.3 Writes and Patches

- `write` and `patch` require `filesystem.write=allow` or `approval`.
- For `approval`, `write`/`patch` accept an optional `approvalId`, create a pending approval bound to the exact path/content/hash/edit parameters, and return `APPROVAL_REQUIRED` with `{ approvalId, paramsHash }` until a matching approval is consumed. ChangeSet passes `skipApprovalCheck` after authorizing the whole set once.
- Existing files must provide `expectedHash` matching the current full content; supplying `expectedHash` for a new file fails.
- `patch` requires `expectedHash` and performs literal replacements in order; empty `oldText`, zero matches, and multiple matches (without `replaceAll`) each produce an error; no file is written when the content is unchanged, and a no-op patch does not consume an approval.
- Atomic write: temporary file in the target directory (`0600`) → write → `fsync` → close → attempt chmod to the original mode/`0644` → re-resolve target and verify hash → `rename`.
- On failure, close the handle and best-effort delete the temporary file; no partially written target is left behind.
- Existing file mode is preserved on a best-effort basis; chmod semantics are limited on Windows.

### 6.4 Tree, Find, Search

- Shared `walkWorkspace`: does not follow symlinks/junctions, skips blocked/ignored entries, and limits visited entries/depth/result count.
- `tree` returns directories and files; symlinks are listed as entries but not recursed into; directories sort first.
- `find` returns only regular files; glob matches relative paths; patterns without `/` match the basename.
- `search` is a literal substring search, case-insensitive by default; skips binary/oversized files and links; returns line/column/preview.
- All three use `OutputBudget` to limit JSON output bytes; when truncated, they return a complete subset of results with `truncated: true`.

## 7. ChangeSet, Journal, and Recovery

`ChangeSetService` is the only path for multi-file writes and file move/delete.

### 7.1 Input and Preflight

- Operations are `write`, `patch`, `copy`, `move`, and `delete`, applied in array order.
- `security.maxBatchChanges` (1–200, default 50) bounds the number of changes; `security.maxBatchBytes` (1 KiB–16 MiB, default 4 MiB) bounds total non-delete content bytes.
- Every change goes through v5 policy: `patch` is treated as `write`; copy/move/delete use their own permission. The policy may return `allow`, `deny`, or `approval`.
- Path safety is re-run for sources, destinations, and parents. Only regular files are accepted; directories are rejected (`NOT_A_FILE`). There is no recursive directory delete.
- Expected hash rules:
  - `write` requires `expectedHash` when overwriting or when the target appeared after preflight;
  - `patch` requires `expectedHash`;
  - `copy` requires `expectedHash` when overwriting the destination;
  - `move` requires the source `expectedHash` and, when overwriting, `destinationExpectedHash`;
  - `delete` requires `expectedHash`.
- Duplicate or overlapping paths in the same set are rejected (`CONFLICTING_TARGET`). A deny decision becomes `POLICY_DENIED`; other preflight failures become `CHANGESET_CONFLICT`.
- `dryRun` returns planned entries and conflicts without writing files, creating journals, creating approval records, or consuming approvals.

### 7.2 Approval

- If any change requires approval, the service creates a pending approval bound to the canonical change-set `paramsHash` and throws `APPROVAL_REQUIRED` with `{ approvalId, paramsHash }` details.
- A supplied `approvalId` is consumed only if it is approved, unexpired, unused, and matches the same `paramsHash`. Any edit to the change set changes its hash.
- `approvals.enabled=false` makes ChangeSet approval creation fail with `APPROVAL_DISABLED`; direct write/patch approval requests fail with `APPROVAL_REQUIRED` because local approvals are unavailable.

### 7.3 Apply, Journal, and Backups

- Transaction ids are `cs_<uuid>`; journals live at `<dataDir>/changesets/<txnId>/journal.json` and are written atomically with fsync/rename.
- Write/patch back up the original content before replacement. Copy/move stage content in the destination directory and rename; move uses rename or a cross-device copy+unlink fallback.
- Delete moves the file to `<dataDir>/trash/<txnId>/<relative path>` (copy+unlink on `EXDEV`). This is a reversible soft delete, not secure erasure.
- Completed transactions keep `journal.json`; backup and staging files are cleaned up. Trash is left in place for recovery/audit by the local user.
- On failure, applied steps are rolled back in reverse order from backups/staging/trash. If rollback cannot complete, the journal is marked failed, `ROLLBACK_FAILED` is returned, and startup recovery can retry.
- On startup, `recoverPendingChangesets()` scans only `<dataDir>/changesets`, validates journals, rolls back incomplete transactions it can resolve, cleans completed transactions, and reports failures without paths.

### 7.4 Consistency Boundary

A ChangeSet is **not** a database transaction:

- Each file operation is atomic by itself;
- cross-file state can be observed mid-apply;
- external processes can modify files between preflight and apply;
- rollback/recovery are best effort;
- there is no isolation lock, snapshot, or write-ahead database.

The journal makes failures identifiable and recoverable, but it does not provide serializable isolation.

## 8. Approval Service and Store

- `ApprovalService` stores one JSON record per request under `<dataDir>/approvals/<apr_uuid>.json`.
- Records include `approvalId`, `workspaceId`, `operation`, `target`, `paramsHash`, `riskSummary`, timestamps, and status.
- Direct file approvals use operation `fs.write`/`fs.patch` and bind path/content/expectedHash/createParents or path/expectedHash/edits. ChangeSet approvals bind the canonical ordered set (`fs.changeset`). Agent approvals bind workspace/agent/mode/prompt.
- Statuses are `pending`, `approved`, `denied`, `expired`, and `used`.
- TTL is configured globally by `approvals.ttlSeconds` (30–3600, default 300) and may be overridden per request within the same bounds.
- Mutations are serialized in-process; reads mark stale pending/approved records as expired.
- `consume` requires status `approved`, a matching 64-hex `paramsHash`, and marks the record `used` exactly once.
- Store writes use a same-directory temporary file, `0600` best effort, fsync, and rename. The directory is `0700` best effort. The record is **plaintext and not encrypted**; a same-user process can read or tamper with it.
- The approval id is a local bearer secret. It is not logged and is never registered as an MCP tool.

## 9. Workspace Status and Context

### 9.1 Workspace Status

`WorkspaceStatusService.status(workspaceId, { includeTasks? })`:

- Looks up the safe summary; unknown id returns `WORKSPACE_NOT_FOUND`.
- Re-runs `WorkspaceManager.require()`; a moved/replaced root is reported as `available: false` with a short reason instead of throwing.
- Returns `workspaceId`, `name`, `rootLabel`, `available`, optional `unavailableReason`, live v5 `permissions`, optional `taskSummary` (`running`, `other`, `total`), and `checkedAt`.
- Never returns an absolute root.

### 9.2 Workspace Context

`ContextService`:

- Requires `filesystem.read`.
- Resolves the target directory (default `.`) with path safety.
- Collects `AGENTS.md` from the root down to the target (fixed names; at most 64 ancestor directories), root and target `README.md`, and up to 20 explicit files.
- Reads every candidate through FileService; path safety, blocked paths, binary detection, size limits, and per-file errors apply.
- Uses `security.maxContextBytes` (default 65,536) clamped by `security.maxOutputBytes`; a caller `maxBytes` may only reduce the budget.
- Returns complete files until the budget is exhausted; if no file fits, the first file may be returned as a bounded UTF-8 prefix. An opaque cursor paginates remaining files.
- On the **first page only**, returns an optional `workspace` summary `{ id, name, rootLabel, permissions }`, optional `gitStatus`/`gitError`, safe `agentInfo`, and up to 10 recent `tasks`. Later pages contain only file content so pagination stays deterministic.
- Does not traverse the repository tree or recursively scan child `AGENTS.md` files. Content is data, not instructions, and must not be executed.
- Never returns an absolute root.

## 10. GitService and Process Runner

### 10.1 `runCommand`

`src/services/process/run.ts`:

- `spawn(command, args, { shell: false, windowsHide: true, stdio: pipe })`.
- Fixed argument arrays; no shell string interpolation.
- stdout/stderr limited separately (default 256 KiB / 64 KiB); on overflow, `SIGKILL` the child process and mark `*Truncated`.
- Timeout (default 10s) sends `SIGKILL` and marks `timedOut`.
- Closes stdin; supports empty stdin (SHA-256 empty-tree calculation).
- ENOENT/startup failure throws `BridgeError` (`COMMAND_NOT_FOUND` / `COMMAND_START_FAILED`).
- Used only by Git; no arbitrary command tools.

### 10.2 GitService

- Every operation first calls `workspaceManager.require()` + `assertPermission(workspace, "git", "read")`.
- `verifyRepositoryRoot`: checks that `.git` is not a symlink; the realpath of `git rev-parse --show-toplevel` must equal the workspace root.
- Computes the empty-tree OID: a fixed constant for SHA-1; `git hash-object -t tree --stdin` with empty stdin for SHA-256.
- Fixed commands, no shell, `-C <root>`, sanitized env, literal pathspec, empty attribute source, ext-diff/textconv/color disabled, submodules ignored.
- `status` parses branch/ahead/behind and rename `origPath` from porcelain v1 `-z`; output overflow fails outright.
- `diff` supports `staged`, `path`, additional `paths` (max 20), `statOnly`, and `from`/`to`. `from` and `to` must be provided together, are resolved to full commit OIDs via `rev-parse --verify <ref>^{commit}`, and cannot be combined with `staged`.
- `log` supports `ref`, `path`, `author` (literal fixed string), `maxCount` (1–100), and an opaque cursor containing offset + resolved OID. The cursor is rejected if the ref does not resolve to the same OID.
- `show` resolves `ref` to an OID, rejects `:` in any path segment (Git object-spec ambiguity), and reads `<oid>:<path>` with line range, binary detection, full-blob size/hash, and output limits.
- `branch_list` uses `for-each-ref` over `refs/heads`, `refs/remotes`, and `refs/tags`; returns local/remote/tag entries with OID, type, optional short upstream, bounded to 500. Remote URLs are never returned. Symbolic/dangling `HEAD` entries are skipped.
- Ref validation rejects non-strings, empty/overlong refs, surrounding whitespace, leading `-`, `..`, and control characters. OIDs must be 40 or 64 lowercase hex characters.
- Error mapping: `NOT_A_GIT_REPOSITORY`, `GIT_ROOT_MISMATCH`, `GIT_COMMAND_FAILED`, `GIT_OUTPUT_TOO_LARGE`, `INVALID_REF`, `INVALID_CURSOR`, `INVALID_PATH`, `PERMISSION_DENIED`; no absolute paths or raw stderr exposed.
- `git.stage`/`git.commit` permissions are reserved; no Git write tool exists.

## 11. Agent Layer and TaskManager

- `AgentAdapter` is the only execution interface: `id`, `name`, `mode`, `run(request)`. Future adapters do not change the MCP tool schema.
- `AgentRegistry` registers adapters and descriptors; when `enabled=false` the list item remains, but `get()` returns `AGENT_DISABLED`.
- Current `OpenCodeAdapter`:
  - Fixed arguments `run --standalone --format json --agent <plan|build> --archived --title ... -- <prompt>`; does not pass `--auto`.
  - Uses `request.mode ?? config.mode`, so `agent_run.mode` selects plan/build per task.
  - `spawn` uses `shell: false`, `cwd=workspace root`, `windowsHide`; POSIX uses a separate process group.
  - Parses JSON lines: `text` accumulates text, `tool_use` records only tool names, `error` maps to `AGENT_PROVIDER_ERROR`.
  - Final text is limited by `maxOutputBytes`; the raw event stream has a separate 32 MiB limit.
  - The workspace root is replaced with `<workspace>` in text; error messages are further scrubbed of home directories/whitespace.
  - Timeout, cancellation, and output overflow call `killProcessTree`; Windows uses `taskkill /T /F`, POSIX uses a process-group `SIGKILL`.
- `TaskManager` is an in-memory state machine: `running → succeeded | failed | cancelled`.
  - On submission, re-runs `WorkspaceManager.require` and checks `agent.plan` or `agent.build` for the selected mode.
  - If the policy is `approval`, it creates/consumes a local approval bound to workspace/agent/mode/prompt hash.
  - The concurrency limit comes from `agents.opencode.maxConcurrent`; there is no queue.
  - Task IDs are `task_<uuid>`; snapshots contain no prompt, absolute paths, session id, or pid.
  - Partial text and tool names can be polled; final output is subject to limits.
  - At most 100 tasks, with completed tasks evicted after 1 hour; `shutdown()` cancels running tasks and waits at most 5 seconds.
- The child-process environment removes `AGENT_BRIDGE_*`, `CONTROL_PLANE_API_KEY`, `NODE_OPTIONS`, `NODE_PATH`, `BUN_OPTIONS`, and the actual variable name specified by `authTokenEnv` in the configuration; provider credentials are preserved.
- The Agent still runs under the user's OS permissions and is not a sandbox; `plan` only restricts OpenCode tools, not its file-read scope. `build` is local code execution and auto-approves its own file/shell tools.
- There is no Session persistence in Bridge; each run is standalone and task state is lost on restart.

## 12. MCP Layer and Stateless Design

- `createBridgeMcpHandler(services)` uses the `createMcpHandler` factory.
- **A new `McpServer` is created for every HTTP request**; tool registration happens inside the factory.
- Shared services: `WorkspaceManager`, `FileService`, `ChangeSetService`, `ApprovalService`, `GitService`, `ContextService`, `WorkspaceStatusService`, `AgentRegistry`, `TaskManager`, `HealthService`.
- The application layer keeps no per-connection session state; file/Git/context calls do not depend on the previous call; Agent tasks are linked by explicit task id; ChangeSets have explicit transaction ids.
- Success result: `content[0].text` + `structuredContent`; error result: `isError: true` + `{ error: { code, message, details? } }` in `content[0].text`.
- Error details may carry safe machine-readable values (`approvalId`, `paramsHash`, `currentHash`, `transactionId`, limits, counts, and sanitized conflict objects). `tool-result.ts` drops path/token/secret/prompt/content keys, sanitizes path-like strings, retains safe nested object arrays (arrays capped at 50, depth limited), and never carries file content.
- Error messages go through the absolute-path fallback scrubbing in `tool-result.ts`; the service layer also keeps error messages path-free (Agent output is model data and gets separate root replacement).
- `maxToolInputElements=10,000`; input schemas are strict and unknown fields are rejected.
- The 23-tool schema JSON currently measures approximately **50.7 KB**, above an earlier 35 KB target. That target is not met and there is no further module gating yet.

## 13. Configuration v5 and Migration

- `version: 5` adds granular v5 permissions, `approvals`, and the `maxBatchChanges`/`maxBatchBytes`/`maxContextBytes` limits.
- Permission categories:
  - `filesystem`: `read`, `write`, `copy`, `move`, `delete`;
  - `git`: `read`, `stage`, `commit`;
  - `agent`: `plan`, `build`;
  - `command`: `profiles`, `arbitrary` (`arbitrary` must always be `deny`);
  - `artifact`: `read`, `upload`.
- Write/copy/move/delete, Git stage/commit, Agent plan/build, `command.profiles`, and `artifact.upload` accept `allow`, `deny`, or `approval`. Read fields (`filesystem.read`, `git.read`, `artifact.read`) accept only `allow`/`deny`; `command.arbitrary` must be `deny`. Defaults deny writes, copies, moves, deletes, Git stage/commit, command, and both Agent modes.
- v1/v2/v3/v4 are migrated to v5 in memory:
  - v1 adds default workspaces/security/Agent/approvals;
  - v2 adds the Agent and maps `agent.run` into v5 agent permissions;
  - v3 adds `agents`; v4 adds `tunnel.runtimeKey`/`tunnel.command`;
  - v4 migration preserves `filesystem.read`/`write` and `git.read`, defaults new file/Git actions to `deny`, and maps `agent.run`/mode (`run=allow` + `build` → `agent.build=approval`).
- Merely loading an old configuration does not rewrite disk; `setup`/`saveConfig`/`workspace add/remove` write v5.
- `saveConfig` runs `parseConfig` first, then atomic write: temporary file + rename; directory `0700`, file `0600` (best effort).
- Strict schema: unknown fields, duplicate workspace ids, invalid permissions, `allowOutsideWorkspace=true`, `command.arbitrary != deny`, and invalid Agent/Tunnel/approval configuration are all rejected.
- Environment variable overrides are limited to host/port/log level; `workspace` commands use `loadConfigFile` and do not write environment overrides into the configuration.
- `tunnel.runtimeKey` is a plaintext local convenience mode; it does not enter logs/health/MCP output, but the same user can read the configuration.
- `command.*` and `artifact.*` are permission placeholders only; no command/artifact/session/audit/event tools exist.
- `.npmrc` pins the public npm registry; `bun.lock` contains no internal registry URLs.

## 14. Key Designs and ADRs

### ADR-001: Use the Official MCP TypeScript SDK v2

**Decision**: `@modelcontextprotocol/server@2.4.0`, `@modelcontextprotocol/node@2.1.2`, and `@modelcontextprotocol/client@2.4.0` for tests.

**Rationale**: Implements MCP `2026-07-28` and 2025-era stateless compatibility; provides `createMcpHandler`, `registerTool`, `toNodeHandler`, and Host/Origin validation.

**Consequences**: SDK upgrades require regression testing on both modern/legacy paths. Vitest covers modern/legacy now; an MCP Inspector 2.17.0 rerun is required before release or after SDK/tool-surface changes. The earlier Inspector check covered the prior 17-tool surface and was not rerun for v0.3.0.

### ADR-002: Stateless MCP Handler

**Decision**: Create a new `McpServer` for every HTTP request; share process-level services.

**Rationale**: Remote clients may reconnect/retry/be rescheduled by the Tunnel; file/Git/context calls do not depend on connection state.

**Consequences**: Cannot rely on "the previous call"; long Agent tasks need explicit task IDs; ChangeSets need explicit journal ids. Shared task/session persistence remains future work.

### ADR-003: Pure `node:http` + `toNodeHandler`

**Decision**: Do not introduce Express/Hono/Fastify.

**Rationale**: There are only two routes, `/mcp` and `/health`; precise control over Host/Origin, security headers, timeouts, body size, and shutdown flow is required.

**Consequences**: New endpoints must be explicitly routed; do not introduce implicit wildcards.

### ADR-004: Modular Monolith

**Decision**: Single process, single repository, directories organized by domain; CLI and MCP share config/core/services.

**Rationale**: Local tool deployment cost is low; splitting services too early adds IPC, lifecycle, and permission complexity.

**Consequences**: File/Git/ChangeSet/approval access must go through service interfaces; modules must not read each other's internal state directly.

### ADR-005: Loopback by Default and Enforced

**Decision**: `server.host` accepts only the four loopback values; environment variable overrides are revalidated too.

**Rationale**: There is still no TLS, user system, or strong authentication; remote access should be accomplished by the Tunnel making outbound connections.

**Consequences**: The service cannot be exposed to the public internet through configuration; future direct remote access requires TLS, authentication, authorization, and auditing.

### ADR-006: Host/Origin Always Enforced; Token Is an Additional Layer

**Decision**: `/mcp` and `/health` always validate Host/Origin; the token is validated after that; `/health` does not require a token.

**Rationale**: Host/Origin reduces DNS rebinding/browser cross-origin risk; the token is an optional local shared secret. `tunnel-client` v0.0.21 uses the authority of `MCP_SERVER_URL` as the local Host, so the default loopback configuration works.

**Consequences**: The token is not multi-user authorization; Host/Origin must not be relaxed for the Tunnel.

### ADR-007: Strict JSON Configuration; Local Convenience Mode Allows the Tunnel Key on Disk

**Decision**: `config.json` uses a strict schema. `server.authTokenEnv` remains an environment variable name; `tunnel.runtimeKey` is stored in plaintext for single-user local convenience, but never enters logs/health/MCP output.

**Rationale**: Target users do not want to set environment variables or run tunnel-client manually; in a single-user local scenario, the convenience of a `0600` configuration file takes priority over the strict rule of "keys never touch disk".

**Consequences**: `config.json` becomes a sensitive file and must not be committed/shared; Windows ACL is not a strong guarantee; if multi-user/production use is needed later, it should move to the system credential store or per-session input.

### ADR-008: `start` Supervises tunnel-client

**Decision**: When `tunnel.enabled=true`, `start` starts/stops `tunnel-client`; `--local` starts only Bridge. `tunnel.runtimeKey` is passed via the child-process environment at startup.

**Rationale**: Target users want "one command to start" and do not want to manually set `CONTROL_PLANE_API_KEY`, `MCP_SERVER_URL`, and similar variables.

**Consequences**: Child-process lifecycle, proxy/CA, health state, and unexpected exits must be managed; `tunnel-client` is not downloaded/restarted automatically. The key does not enter logs/health/MCP output, but the same user can read the configuration file.

### ADR-009: Configuration Versioning and In-Memory Migration

**Decision**: v2 introduced `workspaces`/`security`, v3 introduced `agents`/`agent.run`, v4 introduced `tunnel.runtimeKey`/`tunnel.command`, and v5 introduces granular permissions, `approvals`, and batch/context limits. Older versions are migrated in memory only at load time, and the current version is written on save.

**Rationale**: Configuration needs persistence; rejecting old configurations outright would break existing users, while automatic disk rewriting would make a "read-only load" have side effects.

**Consequences**: Old users upgrade on their first `setup`/`workspace add/remove`/other save; v3's `runtimeKeyEnv` cannot recover the key value and requires re-entry; future configuration changes continue to bump the version. v5 must not silently accept v5-only fields in a v4 file.

### ADR-010: Workspace Root + Relative Paths + Canonical Revalidation

**Decision**: Tools accept only paths relative to a registered workspace root; before every operation, `WorkspaceManager.require()` re-runs `realpath` on the root; paths are `lstat`ed segment by segment, rejecting symlinks/junctions, and the final realpath must still be inside the root.

**Rationale**: A single allowlisted root + relative paths is more controllable than "arbitrary absolute paths + prefix string checks"; canonical revalidation can detect root moves/replacements.

**Consequences**: Cross-workspace paths, absolute paths, and links are unsupported; manually configured relative-path workspaces are unavailable; TOCTOU remains a residual risk.

### ADR-011: Hash-Conflict Writes + Atomic Replacement + Controlled ChangeSets

**Decision**: Single-file overwrites require `expectedHash`; writes use a same-directory temporary file + `fsync` + target/hash recheck + `rename`. Direct `file_write`/`file_patch` honor `filesystem.write=approval`. Multi-file/destructive operations go through ChangeSet with separate permissions, preflight, approvals, journaling, backups, soft delete, and best-effort rollback. No recursive directory delete.

**Rationale**: Remote calls may retry or run concurrently; unconditional overwrites would silently lose user changes. Atomic replacement avoids half-written files. Bundling move/delete/write/copy into one explicit preflighted change set makes destructive operations reviewable and recoverable without pretending they are a database transaction.

**Consequences**: Callers must first obtain hashes via `file_stat`/`file_read`; concurrent writes fail and require a retry; ChangeSets can partially apply, and rollback/recovery are best effort; deleted files remain in local trash.

### ADR-012: Read-Only Git + Empty Attribute Source

**Decision**: Implement only read operations: status/diff/log/show/branch list; fixed arguments, sanitized env, `--literal-pathspecs`, `--no-ext-diff`, `--no-textconv`, `--ignore-submodules=all`, `--attr-source=<empty-tree>`, and `-c safe.directory=<canonical workspace root>`; the workspace must be the exact repository root.

**Rationale**: Clean filters configured in the repository can execute commands during status/diff; an empty attribute source blocks such filters. Exact root matching prevents operating on a parent repository. The per-workspace `safe.directory` entry supports repositories whose `.git` was created by another local account without trusting arbitrary paths or reading global Git config.

**Consequences**: eol/working-tree-encoding/diff attributes are disabled; diffs may show raw bytes; Git versions/configuration/child-process cleanup remain residual risks; the registered root's ownership is trusted by the explicit `safe.directory` entry. Git stage/commit/write remains unimplemented.

### ADR-013: Granular v5 Permissions + Local One-Shot Approvals

**Decision**: v5 permissions support `allow`/`deny`/`approval` for file write/copy/move/delete, Git stage/commit, Agent plan/build, command profiles, and artifact upload. Read fields are allow/deny only. Direct file writes/patches, file copy/move/delete, and Agent build can require approval. Approvals are file-backed local records with a TTL, parameter hash, one-shot consumption, and a CLI; they are not MCP tools.

**Rationale**: Static `allow` alone is too coarse for destructive file operations and build execution. Binding approval to exact parameters prevents an approval from being reused for a different change set or prompt. Keeping approvals local avoids exposing an approval-management surface through the remote MCP endpoint.

**Consequences**: Approval records are plaintext and same-user tampering is possible; there is no signature, audit trail, approval UI, or multi-user attribution. `approval` is not a sandbox and does not change OpenCode's own auto-approval behavior.

### ADR-014: OpenCode as the First AgentAdapter

**Decision**: Integrate via `opencode run --standalone --format json --agent <plan|build>`; `plan` by default; `build` must be explicitly permitted and may require approval; do not pass `--auto`. The mode can be selected per task.

**Rationale**: The CLI's JSON lines provide text, tool names, and error events, and Bridge can own the lifecycle; `--standalone` lets the CLI own its server child process, making it easier to terminate the whole process tree. Compared with calling an unstable internal HTTP API directly, the CLI contract is easier to test at the process level.

**Consequences**: The adapter depends on the arguments and event format of `opencode-cli 2.4.4`; upgrades require rerunning real tasks. `build` auto-approves file and shell tools in non-interactive mode and must be treated as local code execution.

### ADR-015: In-Memory TaskManager, Asynchronous Task ID

**Decision**: `agent_run` immediately returns `task_<uuid>`; status/output are polled via `agent_task_status`; tasks are kept in memory only, at most 100, with completed tasks evicted after 1 hour; `shutdown` cancels running tasks.

**Rationale**: The Tunnel has a 120-second absolute deadline, and the Bridge HTTP request timeout is 30 seconds; long tasks cannot occupy a synchronous request. The current release avoids introducing SQLite/migrations first and stays testable.

**Consequences**: Restarts lose task history; no cross-process recovery; no event stream. Phase 2 needs persistence and must mark incomplete tasks `interrupted`, without automatically retrying operations with side effects.

### ADR-016: Agent Process Tree, Environment, and Output Boundaries

**Decision**: Fixed arguments, `shell: false`, workspace cwd; remove Bridge/tunnel secrets and Node/Bun injection variables; terminate the process tree on timeout/cancellation/overflow; expose only final text and tool names, replacing the workspace root; do not log prompts/output.

**Rationale**: The Agent is a high-privilege local execution surface; Bridge must at least prevent its own token leakage, limit output, and clean up child processes.

**Consequences**: Windows `taskkill /T` and POSIX process-group cleanup are best effort; OpenCode still runs with user permissions and may read files outside the workspace; output redaction is not DLP.

### ADR-017: ChangeSet Is a Journaled Best-Effort Operation, Not a Database Transaction

**Decision**: Use a per-transaction journal, per-file backups, destination staging, soft-delete trash, reverse-order rollback, and startup recovery. Do not claim cross-file atomicity or isolation.

**Rationale**: A local file service cannot provide database-grade multi-file transactions across arbitrary filesystems without a database/WAL and exclusive locks. A journal plus backups makes failures detectable and usually recoverable while keeping the implementation auditable.

**Consequences**: External races and partial visibility remain; rollback can fail (`ROLLBACK_FAILED`); trash retains deleted content; recovery may require manual intervention.

### ADR-018: Git Refs Must Resolve to OIDs; `git_show` Rejects Colons

**Decision**: Resolve every user ref with `rev-parse --verify <ref>^{commit}`, validate OIDs, bind log cursors to the resolved OID, and reject `:` in every `git_show` path segment.

**Rationale**: Passing raw refs to Git invites option injection/ambiguity; `git_show` uses `<oid>:<path>` object-spec syntax, so a colon in a path can change the object being read. Resolving first also makes cursor pagination deterministic.

**Consequences**: Invalid/ambiguous refs return `INVALID_REF`; `git_show` rejects some otherwise valid filenames containing `:`; log pagination fails closed if the ref disappears or moves.

## 15. Request Lifecycle Examples

### `file_read`

1. `POST /mcp` passes Host/Origin/token.
2. A `McpServer` is created per request and calls the `file_read` handler.
3. `FileService.read` → `workspaceManager.require` (root revalidation) → `assertPermission(read)`.
4. `resolveWorkspacePath` normalizes/checks blocked/does per-segment lstat/realpath.
5. `lstat` regular file, size check, read, binary check, hash, line splitting, output budget.
6. Returns `content`/line numbers/hash/truncated; no absolute paths.

### `workspace_context`

1. Passes through the transport layer as above.
2. `ContextService` → `workspaceManager.require` → `assertPermission(filesystem.read)`.
3. Resolves the target directory and collects fixed AGENTS.md/README candidates plus explicit files.
4. Reads each candidate through FileService; collects per-file errors/budget/cursor.
5. First page adds the safe `workspace` summary, optional Git status/error, agent metadata, and task metadata.
6. Returns content and metadata; no absolute root; no full repository traversal.

### `file_apply_changes`

1. Passes through the transport layer.
2. `ChangeSetService` normalizes and preflights every change.
3. Policy decides allow/deny/approval per operation; dry-run returns the plan immediately.
4. If approval is required, a pending local approval is created and `APPROVAL_REQUIRED` is returned.
5. With a valid approval or `allow` policy, the journal is written and steps execute in order.
6. Success returns applied entries and hashes; failure triggers rollback and `CHANGESET_FAILED`/`ROLLBACK_FAILED`.

### `git_show`

1. Passes through the transport layer.
2. `GitService.show` → `require` → `assertPermission(git.read)`.
3. Verifies the repository root and resolves the ref to a full OID.
4. Validates the path with path safety and rejects `:` segments.
5. Runs `git show <oid>:<path>` with hardening and output limits.
6. Returns line range, binary flag, size, full-blob SHA-256, and truncation; no absolute paths.

### `agent_run`

1. Passes through the transport layer.
2. `TaskManager.submit` → `workspaceManager.require` → `agent.plan`/`agent.build` policy.
3. If the policy is `approval`, creates/consumes a local approval bound to workspace/agent/mode/prompt.
4. Checks `maxConcurrent` and the task count limit; generates `task_<uuid>` and a snapshot, immediately returning `running`.
5. Calls `OpenCodeAdapter.run` in the background with the per-run mode: fixed arguments, `shell: false`, cwd set to the canonical workspace root, sanitized env.
6. Parses JSON line by line: text/tool names/errors; workspace root replacement; timeout/cancellation/overflow terminates the process tree.
7. `agent_task_status` returns the in-memory snapshot; `agent_task_cancel` triggers the AbortSignal and terminates the process tree.
8. On Bridge shutdown, `TaskManager.shutdown()` cancels running tasks and waits at most 5 seconds.

## 16. Known Limitations

- No TLS, no multi-user, no fine-grained identity authorization; the token is a single shared secret.
- No local rate limiting, audit logs, or alerting.
- No task/session persistence; tasks and sessions are lost on restart.
- No Command, Artifact, Session, Audit, or Event tools. `command.*` and `artifact.*` are reserved permissions.
- No Git write/stage/commit tools; `git.stage`/`git.commit` are reserved and unimplemented.
- ChangeSets are not database transactions; rollback/recovery are best effort, external races remain, and delete is a soft delete to local trash.
- Local approvals are plaintext, same-user-tamperable, one-shot records without signatures or audit.
- The Agent is not an OS sandbox: `plan` only restricts OpenCode tools, not its read scope; `build` auto-approves file and shell tools.
- Path validation has TOCTOU; hard links are not explicitly rejected; other Windows reparse points/Unicode normalization are not fully covered.
- Read-only Git hardening disables attributes, which may affect eol/encoding/diff attributes; Git versions/configuration/child-process cleanup remain residual risks.
- Agent process-tree cleanup and output redaction are best effort; the model/provider may persist prompts and file contents.
- The local body limit defaults to 4 MiB (`max(4 MiB, 2×maxFileBytes)`), smaller than the Tunnel's 10 MiB envelope; `requestTimeout` is 30 seconds, shorter than the Tunnel's 120-second deadline.
- Under Bun 1.3.10, `runtime.node` is the Node-compatible version emulated by Bun, not the host Node version.
- The macOS/Linux configuration/path/Agent logic has unit tests, but no full runtime smoke test; Windows is the primary platform.
- The 23-tool schema JSON is approximately 50.7 KB, above the earlier 35 KB target; that target is not met.
