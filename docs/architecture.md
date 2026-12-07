# Architecture (v0.8.1)

This document describes the structures and decisions **implemented in Agent Bridge 0.8.1** (the v0.8.0 Phase 1 foundation, file-backed tasks and Bridge-managed sessions, a **partial** Desktop Handoff slice with dynamic project identity resolution, a limited **local Web UI** slice, an optional **Windows tray** companion, and the **installer/Setup/live-reload** slice). Future phases are explicitly marked as "future" and are not part of the current API. Configuration is v6; there is no SQLite.

Desktop Handoff intentionally reuses the **running OpenCode Desktop background service** instead of starting an isolated server. It creates native sessions and queues non-inference input; OpenCode Desktop 2.4.x does not expose composer-draft write or navigation confirmation, so those capabilities are reported as unsupported and never faked. Project identity is resolved dynamically per handoff from the created session and `GET /api/project`; the `/api/location` hint is advisory because it can remain stale after `git init` or the first commit.

## 1. Context and Goals

Phase 1 added user-registered workspaces, bounded file reads, explicit file changes, workspace context/status, and read-only Git. The first Phase 2 slice adds durable task storage, task logs/results/list/cancel, a FIFO queue, restart recovery, and persistent Bridge sessions. The OpenCode Agent adapter remains the only execution adapter:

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
        ├─ agent_list / agent_run / agent_task_status / agent_task_cancel
        ├─ task_list / task_logs / task_result / task_cancel
        ├─ agent_session_create/list/info/prompt/messages/close (Agent enabled only)
        └─ agent_desktop_status / agent_native_session_* (Desktop enabled only)
                   │
                   ├─ ChangeSetService ── ApprovalService (file-backed)
                   │        │
                   │        └─ journal / backups / trash under the data directory
                   │
                   ▼
            TaskManager ── FileTaskStore (<dataDir>/tasks)
                   │              └─ meta.json / events.ndjson / result.json
                   │
                   ├─ SessionService ── SessionStore (<dataDir>/sessions)
                   │        └─ public ags_<uuid> → internal ses_<uuid>
                   │
                   ▼
            OpenCodeAdapter
                   │ fixed arguments, no shell, per-run plan/build
                   │ one-off: --archived; managed session: --session <ses_id>
                   ▼
            opencode CLI (plan / build)
```

The optional local UI is a second, loopback-only surface on the same process:

```text
Browser (local)
   │  GET /ui/* (static Vite build)
   │  POST /api/rpc (JSON + per-start UI token)
   ▼
src/ui routes ── Host/Origin + token + body limits
   │
   └─ BridgeServices (ApprovalService, TaskManager, SessionService,
                      WorkspaceStatusService, HealthService, AgentRegistry)
```

The UI never goes through `/mcp`, never reaches the Tunnel, and does not add MCP tools. It is served by default; `--no-ui` disables it.

Goals:

- Let remote clients read files, collect bounded project context, inspect read-only Git, and apply explicitly described file changes within user-authorized workspaces.
- Make destructive file changes explicit: separate file permissions, preflight, expected hashes, approvals where configured, a journal, backups, soft delete, and best-effort rollback.
- Keep local approvals local: a file-backed CLI and optional local Web UI flow, never an MCP tool.
- Keep Agent execution explicit: plan/build policy per workspace, optional local approval for build, process-tree cleanup, environment scrubbing, and output limits.
- Persist task metadata/events/results and Bridge sessions as local files, so task history and session metadata survive restart without introducing a database.
- Keep the core service headless; provide an optional Windows tray supervisor that uses a private stdio control channel and the existing local UI.
- Preserve stateless MCP, loopback binding, Host/Origin/token protections, and testability.

Non-goals (remaining Phase 2–4): SQLite/task database, task event streams, disk pruning/retention policy, Command profiles/tools, multiple Agents, Git write/stage/commit tools, artifact read/upload tools, audit/event infrastructure, a complete approval UI with attribution/signing, automatic full Tunnel network recovery, TLS, multi-user isolation, and Agent OS sandbox. The v0.8.0 local UI is a limited slice that includes Setup plus workspace administration; the tray and installer are Windows-only and unsigned, with no code signing, auto-update, or Windows service.

## 2. Component Flow

### 2.1 Startup

```text
CLI start
  │
  ├─ loadConfig() ── config v6 (v1–v5 migrated in memory)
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
  │    ├─ TaskManager(workspaceManager, registry, approvalService,
  │    │              store=<dataDir>/tasks)
  │    ├─ SessionService(<dataDir>/sessions)          # only when Agent enabled
  │    ├─ DesktopHandoffService(<dataDir>/handoffs)   # only when Desktop enabled
  │    │    └─ OpenCodeServerClient → official Desktop service discovery
  │    ├─ WorkspaceStatusService(workspaceManager, taskManager)
  │    ├─ ConfigStore(<dataDir>/config.json)          # shared read/write queue
  │    ├─ WorkspaceAdminService(configStore, workspaceManager, taskManager, sessionService)
  │    ├─ SetupAdminService(configStore, taskManager) # Tunnel/Agent/Desktop/Workspace setup
  │    ├─ ContextService(workspaceManager, fileService, gitService, security, metadata)
  │    └─ HealthService(config, tunnelStatus)
  │
  ├─ TunnelManager(config.tunnel) → TunnelSupervisor
  └─ startBridgeServer({ config, services, createServices })
       ├─ UI enabled (default): assertUiAssets(dist/web), create a per-start UI token
       ├─ changeSetService.recoverPendingChangesets()
       │    └─ scan <dataDir>/changesets; roll back/clean only validated transactions
       ├─ taskManager.initialize()
       │    └─ scan <dataDir>/tasks; active tasks → interrupted; no auto retry
       ├─ sessionService.initialize()
       │    └─ scan <dataDir>/sessions; reconcile current task; no auto resume
       ├─ desktopHandoffService.initialize()
       │    └─ probe the running Desktop service; no auto open/execute
       ├─ createBridgeMcpHandler(currentServices)
       ├─ node:http server (loopback)
       ├─ /mcp → new McpServer per request (27/33/39 tools)
       ├─ /ui/* → static Vite build (Host/Origin checked)
       ├─ /api/rpc → token + JSON body → current in-process services
       └─ reload(config) → build/initialize new services, swap handler, shut down old tasks
```

Startup recovery failures are logged by category and do not prevent the HTTP server from starting. Task recovery runs before session reconciliation so a session can observe the recovered `interrupted` status.

The UI token is generated after service construction and before recovery/listen; the URL is constructed once the port is known. The token is only returned in the `RunningBridgeServer` handle and printed by `start`. It is never written to the logger.

### 2.1.1 Live Setup Reload

`setup.apply` writes the v6 config through `ConfigStore`, then calls the runtime's apply hook. The runtime builds a fresh `BridgeServices` graph from the new config, initializes its stores, atomically swaps `currentServices`/`currentMcpHandler`, and shuts down the old `TaskManager`. The HTTP listener and UI token are unchanged. Applying is rejected with `BRIDGE_BUSY` while any task is queued/running. ChangeSet journal recovery is intentionally not repeated on reload because the process did not crash; a new task manager/session store/desktop service is initialized. Server host/port, security, approvals, and logging remain startup-only.

`TunnelManager` is separate from the service graph: it stops and starts `tunnel-client` when the tunnel config changes and records failures without taking down the local MCP/UI server.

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
       ├─ permissionFor/assertPermission(...) # v6 file/Git/Agent/desktop policies
       ├─ resolveWorkspacePath(...)          # relative path + blocked + symlink + realpath
       ├─ FileService / ChangeSetService / ContextService / WorkspaceStatusService
       │   or GitService
       │   or TaskManager.submit/status/cancel/logs/result/list → OpenCodeAdapter
       │   or SessionService.create/list/info/prompt/messages/close → TaskManager
       └─ toolOk / toolError (safe details only)
```

### 2.3 ChangeSet and Approval Flow

```text
file_apply_changes
  │
  ├─ normalize changes, enforce maxBatchChanges, resolve workspace
  ├─ preflight every change in order
  │    ├─ v6 policy: allow / deny / approval (patch counts as write)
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
agent_run(workspaceId, prompt, mode?, approvalId?, idempotencyKey?)
  │
  ├─ workspaceManager.require + adapter lookup
  ├─ mode = request mode ?? configured agent mode
  ├─ policy = agent.plan | agent.build
  ├─ deny ── PERMISSION_DENIED
  ├─ approval and no approvalId
  │    ├─ create apr_<uuid> bound to workspace/agent/mode/prompt hash
  │    └─ throw APPROVAL_REQUIRED { approvalId, paramsHash }
  ├─ approvalId ── consume against the exact hash
  ├─ idempotency replay ── same key + request hash returns the existing task;
  │                          different request returns IDEMPOTENCY_CONFLICT
  ├─ persist task_<uuid> metadata + lifecycle event
  ├─ run now if a concurrency slot is free; otherwise queue FIFO as queued
  ├─ OpenCodeAdapter(per-run mode, fixed args, shell=false, process-tree cleanup)
  └─ persist terminal metadata/result + lifecycle event
```

The prompt is kept only in memory for queued/running execution and is cleared when the task finishes; it is never written to `meta.json`, `events.ndjson`, `result.json`, or session records. Task output and text/tool events are persisted and may contain model output or prompt fragments.

### 2.6 Session Flow

```text
agent_session_create(workspaceId, agentId?, title?, mode?)
  │
  ├─ workspaceManager.require + registered agent lookup
  ├─ mode = request mode ?? agent default mode
  ├─ allocate public ags_<uuid> and internal native ses_<uuid>
  └─ persist <dataDir>/sessions/<ags_uuid>.json

agent_session_prompt(sessionId, prompt, approvalId?)
  │
  ├─ refresh session against TaskManager
  ├─ closed ── SESSION_CLOSED; recovery_failed ── SESSION_RECOVERY_FAILED
  ├─ current active task ── SESSION_BUSY
  ├─ submit task with fixed workspace/agent/mode + sessionId + nativeSessionId
  ├─ Agent policy/approval is checked by TaskManager
  └─ persist currentTaskId; return the sanitized session task snapshot

agent_session_messages(sessionId)
  └─ oldest-first Bridge task summaries, not the native transcript
```

Session mutations are serialized in-process, so two concurrent prompts cannot both start. `agent_session_close` requires no current task; closing is idempotent. The internal native id is persisted but never included in a public summary, info, message, or task snapshot. On restart, an active task is already `interrupted` from TaskManager recovery; session reconciliation clears `currentTaskId`, sets `lastTaskStatus`, and returns the session to `active`. It never submits a new task automatically.

### 2.7 Desktop Handoff Flow

```text
agent_native_session_handoff
  │
  ├─ workspaceManager.require + desktop permissions/approval
  ├─ discover official local Service (state file -> Basic auth -> /api/info)
  ├─ canonicalize workspace root
  ├─ read /api/location hint + /api/project (hint is never authoritative)
  ├─ native_queue (default):
  │    ├─ POST /api/session (client id, title, canonical location); no inference
  │    ├─ GET /api/session/{id}: validate directory and project mapping
  │    │    └─ mismatch -> block the queue write, return diagnostics + session id
  │    ├─ POST /api/session/{id}/prompt {resume:false, delivery:"queue"}
  │    ├─ launch Desktop with opencode://session/<id> (request only)
  │    └─ record handoff metadata (no prompt text)
  ├─ desktop_draft (opt-in):
  │    └─ launch opencode://new-session?directory&prompt (new draft tab)
  └─ file fallback:
       └─ write .agent-bridge/handoffs/<id>.md when filesystem.write=allow
```

`desktopOpened` is always false unless a future public acknowledgement exists. `agent_native_session_info` reads only bounded assistant text/tool names and inbox counts; it never returns user prompts or tool arguments. See `docs/mcp-tools.md` section 35 for the full capability boundary and `docs/opencode-adapter.md` section 8.1 for dynamic project identity resolution.

### 2.8 Workspace Context Flow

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

### 2.9 Local Web UI Flow

```text
GET /ui/ (browser)
  │
  ├─ Host/Origin validation
  ├─ serve dist/web/index.html or a hashed asset
  ├─ CSP + X-Frame-Options + Referrer-Policy + no-store
  └─ React app reads #token once → sessionStorage → replaces URL

POST /api/rpc
  │
  ├─ Host/Origin validation
  ├─ X-Agent-Bridge-UI-Token constant-time check
  ├─ application/json + 64 KiB body limit
  ├─ allowlisted op + strict parameters
  └─ in-process service call
       ├─ ApprovalService (approve/deny only; one-shot rules unchanged)
       ├─ TaskManager (list/get/logs/result; no cancel)
       ├─ SessionService (list/get/messages; no prompt/close)
       ├─ WorkspaceStatusService (live availability/permissions)
       ├─ WorkspaceAdminService (create/update/delete/reload config)
       │    └─ loadConfigFile → parseConfig → saveConfig → WorkspaceManager.applyConfig
       └─ HealthService (safe snapshot)
```

The browser URL never contains approval/task/session ids; those stay in the JSON body. For failures, the server logs only the op name, HTTP status, and safe error code. Static assets are anonymous but contain no data. With `--no-ui`, the transport falls through to the existing 404 response.

### 2.10 Optional Windows Tray Flow

```text
AgentBridgeTray.exe (C# WinForms, .NET Framework 4.8)
  │
  ├─ NotifyIcon + ContextMenuStrip (no main window)
  ├─ single-instance mutex
  ├─ spawn node.exe "<dist/index.js>" start --ui --control-stdio
  │    └─ Windows Job Object (KILL_ON_JOB_CLOSE)
  │
  ├─ stdout: AGENT_BRIDGE_READY\t1\t<version>\t<mcp>\t<health>\t<ui>\t<tunnel>
  │    └─ parsed in memory; ui token is never written to disk or logged
  ├─ stdin: shutdown
  ├─ GET /health every 5s (no token)
  └─ Open UI: default browser at validated loopback /ui/#token=...
```

The tray starts/stops only the Bridge process; `TunnelSupervisor`, `TaskManager`, `SessionService`, and the OpenCode adapter remain inside `agb start`. The control channel is enabled only by `--control-stdio`; normal `agb start` behavior is unchanged. The tray does not add Hono/Express, a network listener, an MCP tool, or configuration fields.

## 3. Code Structure

It remains a **modular monolith**: single process, single repository, directories organized by responsibility.

| Module | Responsibility |
| --- | --- |
| `src/cli` | `init`/`setup`/`start`/`status`/`doctor`/`workspace`/`approvals` commands; presets and shared services; optional `--control-stdio` tray channel |
| `src/config` | Data directory, v6 schema, v1–v5 migration, load/atomic save, environment variable overrides |
| `src/core/health.ts` | Transport-agnostic `HealthService`; appends capabilities when the Agent/Desktop are enabled |
| `src/core/workspace` | `WorkspaceManager`, v6 permissions, path safety, workspace types |
| `src/approval` | File-backed one-shot approval records, stable params hash, TTL/status transitions, CLI formatting |
| `src/agents` | `AgentAdapter`, registry, OpenCode adapter, process cleanup, TaskManager (queue, lifecycle, logs/results, recovery) |
| `src/tasks` | Task contracts, file-backed TaskStore (`<dataDir>/tasks`), ordered events/results, in-memory store for tests |
| `src/sessions` | Persisted Bridge session records, public/native id mapping, one-active-task SessionService, restart reconciliation |
| `src/desktop` | Official OpenCode Desktop discovery, HTTP client, native session adapter, deep links/launcher, handoff metadata store and DesktopHandoffService |
| `src/services/filesystem` | File tree/read/batch/write/patch/find/search/stat, ChangeSet, journal, shared walker/output budget |
| `src/services/context` | Bounded AGENTS.md/README/explicit-file context, optional metadata, cursor pagination |
| `src/services/workspace` | Live workspace status/availability/permission snapshots; local UI workspace config admin with live `applyConfig` |
| `src/services/git` | Read-only Git status/diff/log/show/branch list; ref/OID validation and Git hardening |
| `src/services/process` | `runCommand` (Git) and `probeCommand` (doctor) |
| `src/mcp` | MCP server factory, HTTP transport, shared service construction, task/session/Agent tool registration, result wrapping |
| `src/ui` | Local Web UI HTTP routes: per-start token, static asset serving, JSON RPC dispatch, CSP/security headers |
| `web` | Vite + React client; builds to `dist/web`; no external runtime assets |
| `desktop/windows-tray` | Optional Windows-only C# WinForms tray supervisor, tray settings, Job Object, control protocol, tests |
| `src/shared` | Errors, safe details, logging, redaction, version constants |
| `src/tunnel` | Official `tunnel-client` release download/verification, `TunnelSupervisor` start/stop and health state |

Future phases add persistence, command, artifact, audit, and sandbox modules within the same process, preserving "one local service + clear module boundaries". Microservices are not introduced until there is an independent scaling requirement.

## 4. WorkspaceManager

- At construction, reads `config.workspaces` and runs `realpathSync.native` on each path, capturing the canonical root.
- Unavailable workspaces do not prevent the service from starting; a short reason is recorded (`path does not exist`, `path is not a directory`, `path is not absolute`, `filesystem root is not allowed as a workspace`).
- `list()` returns MCP-safe summaries: id, name, `rootLabel` (basename), full v6 permissions, available, and optional unavailableReason. **No absolute paths.**
- `require(id)` on every call:
  1. Confirms the id is registered and has a canonical root;
  2. `realpath(config.path)` and compares it with the root captured at construction (case-insensitive on Windows);
  3. `stat` confirms it is still a directory;
  4. Returns the canonical root and a copy of the v6 permissions.
- Returns `WORKSPACE_CHANGED` when the root has been moved/replaced/become a link; error messages contain no paths.
- `WorkspaceStatusService` uses `list()` plus `require()` to report availability and permissions without throwing for a moved root.
- `applyConfig(config)` replaces the in-memory entries after validating/canonicalizing them. The local UI workspace admin uses it after an atomic config save, so subsequent file/Git/Agent/session calls see the new registration, path, name, and permissions without a restart. `matchesConfig`/`configuredPath` support admin diffing. A running task keeps its captured root/permissions.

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
- Every change goes through v6 policy: `patch` is treated as `write`; copy/move/delete use their own permission. The policy may return `allow`, `deny`, or `approval`.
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
  - Fixed arguments `run --standalone --format json --agent <plan|build>`; for a one-off task it adds `--archived`, for a managed session it adds `--session <ses_id>` and omits `--archived`; then `--title ... [--model ...] -- <prompt>`. It does not pass `--auto`.
  - Uses `request.mode ?? config.mode`, so `agent_run.mode` and the session's fixed mode select plan/build per task.
  - `spawn` uses `shell: false`, `cwd=workspace root`, `windowsHide`; POSIX uses a separate process group.
  - Parses JSON lines: `text` accumulates text, `tool_use` records only tool names, `error` maps to `AGENT_PROVIDER_ERROR`.
  - Final text is limited by `maxOutputBytes`; the raw event stream has a separate 32 MiB limit.
  - The workspace root is replaced with `<workspace>` in text; error messages are further scrubbed of home directories/whitespace.
  - Timeout, cancellation, and output overflow call `killProcessTree`; Windows uses `taskkill /T /F`, POSIX uses a process-group `SIGKILL`.
  - Real OpenCode native `--session` resume has **not** been verified; argument selection is covered by tests, and the earlier real tasks used one-off `--archived` runs.

### 11.1 TaskStore

`src/tasks/store.ts` implements the file-backed store and an in-memory test equivalent:

```text
<dataDir>/tasks/<taskId>/meta.json       # strict TaskMeta: status, timing, output, tools, error, ids
<dataDir>/tasks/<taskId>/events.ndjson   # one JSON TaskLogEntry per line, ordered by sequence
<dataDir>/tasks/<taskId>/result.json     # terminal TaskResult, written on completion/failure/cancel
```

- Task ids must match `task_<uuid>` before any path is built. Task directories must be real directories; symlinked directories or record files are rejected.
- `meta.json` and `result.json` use a same-directory temporary file + `fsync` + `rename`; events are appended and `fsync`ed. Directories are `0700`, files `0600` best effort.
- Metadata is strict: unknown fields are rejected, and there is no prompt, native session id, pid, absolute path, or workspace root field.
- Event text is capped at 16 KiB per event. Log types are `lifecycle`, `text`, `tool`, `stdout`, `stderr`, and `diagnostic`; `stdout`/`stderr` are reserved for the unimplemented command slice. Tool names and error codes are validated before persistence.
- `recover()` rewrites any queued/running/awaiting/cancelling task as `interrupted`, sets `error.code = TASK_INTERRUPTED`, sets `finishedAt`/`durationMs`, and appends a recovery lifecycle event. It never re-runs the task.
- Corrupt records are skipped during listing (logged) and fail direct reads with `TASK_STORE_CORRUPT`. Store failures use `TASK_STORE_ERROR`; duplicate creation uses `TASK_STORE_CONFLICT`.
- There is **no disk pruning**. The store never deletes task directories; only the in-memory TaskManager applies `maxTasks`/retention.

### 11.2 TaskManager

`src/agents/task-manager.ts` is the lifecycle and MCP-facing task service:

- **Submission**: validates the workspace/agent, mode policy, optional approval, idempotency key, and optional Bridge session id. It persists the initial metadata before running.
- **Queue**: FIFO. A task starts immediately when no task is running and the global `agents.opencode.maxConcurrent` slot is free; otherwise it is `queued`. `AGENT_BUSY` is returned only when the in-memory `maxTasks` limit is reached and no terminal, non-idempotent record can be evicted.
- **Statuses**: `queued`, `running`, `awaiting_approval`, `cancelling`, `succeeded`, `failed`, `cancelled`, `timed_out`, `interrupted`. Agent approval is resolved synchronously before queueing, so the current Agent path does not leave a task in `awaiting_approval`.
- **Idempotency**: an optional key plus a SHA-256 request hash of workspace/agent/mode/session/prompt. Only the key and hash are persisted, never the prompt. A replay with the same key and hash returns the existing snapshot; a different request returns `IDEMPOTENCY_CONFLICT`.
- **Logs**: each text/tool/lifecycle event is appended in memory and to `events.ndjson`. `task_logs` merges store and memory by sequence, filters `afterSeq`, and returns up to the requested limit. Log text may contain model output or prompt fragments and is sensitive.
- **Results**: `task_result` returns the current/final structured result from the record; terminal results are also written to `result.json`. Output is capped by `agents.opencode.maxOutputBytes`; `outputTruncated` records truncation.
- **List**: newest first by `createdAt` then `taskId`, with optional workspace/status/type filters and an opaque base64url offset cursor. Limit 1–100, default 50. An invalid cursor returns `TASK_CURSOR_INVALID`. `task_list` deliberately omits task `output` and returns summary fields (`outputTruncated` remains); use `task_result` for output. `taskType: "command"` is accepted but no command tasks exist.
- **Cancel**: queued tasks are cancelled immediately; running/cancelling tasks abort the controller and enter `cancelling`, then `cancelled` after process-tree termination. Terminal tasks are idempotent.
- **Retry**: not an MCP tool. Agent prompts are not persisted, so `retry()` returns `TASK_NOT_RETRYABLE` for agent tasks; command retry is not implemented.
- **Retention**: at most 100 in-memory records by default; terminal records without an idempotency key are evicted after 1 hour. This does not delete files. `shutdown()` cancels queued/running work, waits at most 5 seconds, and never restarts work.
- **Snapshots**: `taskId`, agent/workspace ids, mode, status, timestamps, output/truncation, tool names, cancel flag, optional error/exit code, and Bridge `sessionId` when present. They never contain prompts, native session ids, pids, or absolute paths. `taskType` is omitted for agent tasks.

### 11.3 SessionService

`src/sessions/service.ts` manages Bridge sessions:

- A session has a public `ags_<uuid>` id and an internal native `ses_<uuid>` id. The native id is persisted but never returned by summaries, info, messages, or task snapshots.
- `create` resolves the workspace and a registered agent, fixes the mode (request override or agent default), validates a 1–200 character title without control characters, and writes `<dataDir>/sessions/<ags_uuid>.json` atomically.
- `prompt` requires an active session, refreshes it against the task manager, checks the one-active-task invariant, revalidates the workspace/agent, and submits with the session's fixed mode plus native id. The Agent policy and approval are still enforced by TaskManager. Success returns a sanitized session task snapshot (no `cancelRequested`, `exitCode`, `durationMs`, `queuedAt`, or `commandId`), not the full `agent_run` snapshot.
- `messages` returns oldest-first Bridge task summaries (`taskId`, status, createdAt, output, truncation, tools, error), not the native transcript. Limit 1–100, default 50; output is capped at 16 KiB per message and 256 KiB per page, setting `outputTruncated` when cut. The cursor is `[createdAt, taskId]` encoded as base64url. An invalid cursor returns `SESSION_INVALID`.
- `close` is idempotent, but refuses a session with an active task (`SESSION_BUSY`). Session statuses are `active`, `running`, `closed`, and `recovery_failed`.
- All mutations are serialized through an in-process queue. Invalid input, ids, modes, titles, or cursors return `SESSION_INVALID`; missing sessions `SESSION_NOT_FOUND`; closed sessions `SESSION_CLOSED`.
- On initialization, each record is refreshed. A current task that is terminal or no longer known clears `currentTaskId`, sets `lastTaskStatus` (including `interrupted`), and returns the session to `active`. An unreadable task state marks `recovery_failed`; a later successful refresh can recover it. No task is submitted automatically and there is no resume/attach tool.
- Corrupt session records are skipped and logged during listing; they are not deleted.

- The child-process environment removes `AGENT_BRIDGE_*`, `CONTROL_PLANE_API_KEY`, `NODE_OPTIONS`, `NODE_PATH`, `BUN_OPTIONS`, and the actual variable name specified by `authTokenEnv` in the configuration; provider credentials are preserved.
- The Agent still runs under the user's OS permissions and is not a sandbox; `plan` only restricts OpenCode tools, not its file-read scope. `build` is local code execution and auto-approves its own file/shell tools.
- Tasks and sessions are now persistent, but there is no SQLite, task event stream, audit log, or disk retention policy. Real native session resume and real ChatGPT invocation remain unverified.

## 12. MCP Layer and Stateless Design

- `createBridgeMcpHandler(services)` uses the `createMcpHandler` factory.
- **A new `McpServer` is created for every HTTP request**; tool registration happens inside the factory.
- Shared services: `WorkspaceManager`, `FileService`, `ChangeSetService`, `ApprovalService`, `GitService`, `ContextService`, `WorkspaceStatusService`, `AgentRegistry`, `TaskManager`, optional `SessionService`, `HealthService`.
- The application layer keeps no per-connection session state; file/Git/context calls do not depend on the previous call; Agent tasks are linked by explicit task id; Bridge sessions by explicit `ags_` id; ChangeSets have explicit transaction ids.
- Tool count is **27 by default**. When `agents.opencode.enabled=true`, six Bridge session tools are registered, for **33 total**. When `agents.opencode.desktop.enabled=true`, six Desktop Handoff tools are registered; with both switches enabled the server exposes **39 tools**. Disabled feature tools are absent, not merely denied.
- Success result: `content[0].text` + `structuredContent`; error result: `isError: true` + `{ error: { code, message, details? } }` in `content[0].text`.
- Error details may carry safe machine-readable values (`approvalId`, `paramsHash`, `currentHash`, `transactionId`, limits, counts, and sanitized conflict objects). `tool-result.ts` drops path/token/secret/prompt/content keys, sanitizes path-like strings, retains safe nested object arrays (arrays capped at 50, depth limited), and never carries file content.
- Error messages go through the absolute-path fallback scrubbing in `tool-result.ts`; the service layer also keeps error messages path-free (Agent output is model data and gets separate root replacement).
- `maxToolInputElements=10,000`; input schemas are strict and unknown fields are rejected.
- Tool schema JSON measures approximately **59.5 KB for 27 tools** and **70.9 KB for 33 tools**. The earlier 35 KB target is not met; no module gating exists beyond registering session tools only with the enabled Agent.

## 13. Configuration v6 and Migration

- `version: 6` adds `agents.opencode.desktop` and a workspace `desktop` permission group; v5's granular permissions, `approvals`, and limits remain.
- Permission categories:
  - `filesystem`: `read`, `write`, `copy`, `move`, `delete`;
  - `git`: `read`, `stage`, `commit`;
  - `agent`: `plan`, `build`;
  - `desktop`: `create`, `draft`, `open`, `read`;
  - `command`: `profiles`, `arbitrary` (`arbitrary` must always be `deny`);
  - `artifact`: `read`, `upload`.
- Write/copy/move/delete, Git stage/commit, Agent plan/build, `desktop.create/draft/open`, `command.profiles`, and `artifact.upload` accept `allow`, `deny`, or `approval`. Read fields (`filesystem.read`, `git.read`, `desktop.read`, `artifact.read`) accept only `allow`/`deny`; `command.arbitrary` must be `deny`. Defaults deny all desktop actions.
- v1–v5 are migrated to v6 in memory:
  - v1 adds default workspaces/security/Agent/approvals;
  - v2 adds the Agent and maps `agent.run` into granular agent permissions;
  - v3 adds `agents`; v4 adds `tunnel.runtimeKey`/`tunnel.command`;
  - v5 adds granular permissions/approvals/limits;
  - v5 migration adds `desktop` deny defaults and a disabled `agents.opencode.desktop`.
- Merely loading an old configuration does not rewrite disk; `setup`/`saveConfig`/`workspace add/remove` write v6.
- `saveConfig` runs `parseConfig` first, then atomic write: temporary file + rename; directory `0700`, file `0600` (best effort).
- Strict schema: unknown fields, duplicate workspace ids, invalid permissions, non-loopback desktop URLs, `allowOutsideWorkspace=true`, `command.arbitrary != deny`, and invalid Agent/Tunnel/desktop/approval configuration are all rejected.
- Environment variable overrides are limited to host/port/log level; `workspace` commands use `loadConfigFile` and do not write environment overrides into the configuration.
- The local UI workspace admin reads the on-disk v6 config, validates through `parseConfig`, saves atomically, then calls `WorkspaceManager.applyConfig()` so registration/path/name/permission changes apply to subsequent operations without a restart. Other configuration sections remain startup-only.
- If `config.json` is edited externally while Bridge is running, the UI reports `reloadRequired`; `workspaces.reload` applies the workspace section after busy guards. CLI edits are not watched automatically.
- `tunnel.runtimeKey` is a plaintext local convenience mode; it does not enter logs/health/MCP output, but the same user can read the configuration.
- Task/session/handoff storage is data under `<dataDir>`, not configuration sections.
- `command.*` and `artifact.*` are permission placeholders only; no command/artifact/audit/event tools exist. Task, session, and Desktop Handoff tools are implemented as documented.
- `.npmrc` pins the public npm registry; `bun.lock` contains no internal registry URLs.

## 14. Key Designs and ADRs

### ADR-001: Use the Official MCP TypeScript SDK v2

**Decision**: `@modelcontextprotocol/server@2.4.0`, `@modelcontextprotocol/node@2.1.2`, and `@modelcontextprotocol/client@2.4.0` for tests.

**Rationale**: Implements MCP `2026-07-28` and 2025-era stateless compatibility; provides `createMcpHandler`, `registerTool`, `toNodeHandler`, and Host/Origin validation.

**Consequences**: SDK upgrades require regression testing on both modern/legacy paths. Vitest covers modern/legacy now; an MCP Inspector 2.17.0 rerun is required before release or after SDK/tool-surface changes. The earlier Inspector check covered the prior 17-tool surface and was not rerun for v0.3.0 or v0.4.0.

### ADR-002: Stateless MCP Handler

**Decision**: Create a new `McpServer` for every HTTP request; share process-level services.

**Rationale**: Remote clients may reconnect/retry/be rescheduled by the Tunnel; file/Git/context calls do not depend on connection state.

**Consequences**: Cannot rely on "the previous call"; long Agent tasks need explicit task IDs; Bridge sessions need explicit `ags_` IDs; ChangeSets need explicit journal ids. Task/session state is file-backed and explicitly keyed, not per-connection state.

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

**Consequences**: Approval records are plaintext and same-user tampering is possible; there is no signature, audit trail, or multi-user attribution. v0.6.0 adds a limited local UI, but it is not a complete approval console. `approval` is not a sandbox and does not change OpenCode's own auto-approval behavior.

### ADR-014: OpenCode as the First AgentAdapter

**Decision**: Integrate via `opencode run --standalone --format json --agent <plan|build>`; `plan` by default; `build` must be explicitly permitted and may require approval; do not pass `--auto`. The mode can be selected per task. One-off `agent_run` tasks pass `--archived`; managed sessions pass `--session <native ses_id>` and omit `--archived`.

**Rationale**: The CLI's JSON lines provide text, tool names, and error events, and Bridge can own the lifecycle; `--standalone` lets the CLI own its server child process, making it easier to terminate the whole process tree. Compared with calling an unstable internal HTTP API directly, the CLI contract is easier to test at the process level. `--session` is the documented continuation mechanism for the managed-session slice.

**Consequences**: The adapter depends on the arguments and event format of `opencode-cli 2.4.4`; upgrades require rerunning real tasks. `build` auto-approves file and shell tools in non-interactive mode and must be treated as local code execution. Real native `--session` resume has not been verified against OpenCode; only argument selection and fake-process behavior are tested.

### ADR-015: File-Backed Task Store and Asynchronous Task ID

**Decision**: `agent_run` immediately returns `task_<uuid>`; status/output/logs/results are read by task id. Task metadata, ordered events, and terminal results are persisted under `<dataDir>/tasks/<taskId>/` with atomic metadata/result writes and an append-only NDJSON event log. Active tasks recovered after restart become `interrupted`; they are never retried automatically. In-memory limits remain for fast listing (`maxTasks` 100, 1-hour terminal retention), but they do not prune disk.

**Rationale**: The Tunnel has a 120-second absolute deadline, and the Bridge HTTP request timeout is 30 seconds; long tasks cannot occupy a synchronous request. A small file store provides durable history and crash identification without introducing SQLite, schema migrations, or a database dependency in this slice. Keeping the prompt out of the store preserves the existing privacy boundary.

**Consequences**: Task history survives restart, but there is no event stream, cross-process locking, or disk retention policy; directories grow until an operator removes them. Corrupt records are skipped or reported without deletion. Recovery cannot resume execution, and because prompts are not persisted, agent tasks cannot be retried.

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

### ADR-019: File Store, Not SQLite, for the First Persistence Slice

**Decision**: Persist tasks and sessions as per-record files with atomic writes instead of introducing SQLite. Tasks use one directory per task with `meta.json`, append-only `events.ndjson`, and `result.json`; sessions use one JSON file per session.

**Rationale**: The first slice needs durable history, ordered events, and restart recovery without a migration framework or a new dependency. Files are inspectable, testable, and consistent with approvals/ChangeSets. SQLite would add schema/versioning, locking, and backup/corruption decisions that are not yet designed.

**Consequences**: There are no cross-record transactions, indexes, or server-side queries; listing loads all records into memory. Corrupt records are skipped/reported, not repaired. Task/session data can grow without bound because no disk retention policy exists. SQLite remains unimplemented and is not a commitment.

### ADR-020: One Active Task per Bridge Session

**Decision**: A session allows at most one task in `queued`, `running`, `awaiting_approval`, or `cancelling`. `agent_session_prompt` returns `SESSION_BUSY` while one is active, and `agent_session_close` refuses a busy session. Session mutations are serialized in-process.

**Rationale**: OpenCode's `--session` continuation is expected to be sequential; allowing overlapping native prompts would make transcript ordering, cancellation, and error attribution ambiguous. A single active task also gives a clear lifecycle for `currentTaskId`.

**Consequences**: Callers must poll/wait or cancel before the next prompt. Multiple concurrent conversations require multiple sessions. There is no queue per session (the global task queue still applies), and no resume/attach/abort tool.

### ADR-021: Keep Prompts Out of Durable Storage

**Decision**: Prompt text remains memory-only for queued/running execution. Task metadata, events, results, session records, snapshots, and logs never intentionally store the prompt. Task logs/results may still contain model output or prompt fragments and are documented as sensitive.

**Rationale**: The prior privacy boundary excluded prompts from task snapshots; persisting them would broaden the data-at-rest and Tunnel exposure without an explicit user-facing design. A request hash is sufficient for idempotency; a prompt is not needed for listing, logs, results, or recovery.

**Consequences**: Agent tasks cannot be retried after completion/restart (`TASK_NOT_RETRYABLE`); recovery can only mark them `interrupted`. Operators cannot reconstruct the exact prompt from Bridge storage. Model output/log text can still contain fragments of the prompt.

### ADR-022: Native Session Resume Is Unverified

**Decision**: Implement the managed-session mapping and pass `--session <native ses_id>` for session tasks, while explicitly marking real native resume as unverified. One-off tasks keep `--archived` behavior.

**Rationale**: The adapter's argument contract is known from `opencode-cli 2.4.4`, but this environment did not execute a real resumable OpenCode session. Claiming verified resume would overstate the evidence.

**Consequences**: Managed sessions are usable as Bridge task grouping and are tested with fake processes and persistence, but real OpenCode continuation may differ by version. Upgrade verification must include a real `--session` resume test before the claim changes.

### ADR-023: Local UI Uses a Same-Process RPC Endpoint, Not MCP

**Decision**: Serve the optional UI from the same loopback HTTP server with `/ui/*` static assets and one `POST /api/rpc` endpoint. Keep all operations in-process, use a per-start token, keep ids in the JSON body, and expose approvals, read-only monitoring, and workspace registration/permission administration in v0.6.0.

**Rationale**: The task queue, sessions, approvals, and workspace snapshot are in-process state; a separate UI process would need IPC or stale file reads. Reusing MCP would require registering approval-management/config-management tools, which the security model explicitly forbids. A small allowlisted RPC keeps the UI surface reviewable and lets browser URLs stay id-free. Applying saved workspace config through `WorkspaceManager.applyConfig()` avoids a restart while keeping every dependent service on one shared manager instance.

**Consequences**: The UI is served by default and can be disabled with `--no-ui`; it must be kept loopback-only and must never be exposed through the Tunnel. It has no audit, multi-user authorization, TLS, or frontend automated tests in this slice. Approval actions still go through the one-shot `ApprovalService`; workspace permission edits go through the v6 schema and never delete files. Already-running tasks keep their captured root/permissions; deletion/path changes require an idle workspace. Other configuration sections remain startup-only. Adding prompts/file editing/task cancellation requires a new threat-model review.

### ADR-024: Optional Windows Tray Supervises the Headless CLI over Stdio

**Decision**: Add an optional C# WinForms tray under `desktop/windows-tray` and a `start --control-stdio` mode. The tray spawns `node.exe dist/index.js start --ui --control-stdio`, receives one tab-separated ready line on stdout, sends `shutdown` on stdin, and relies on a Windows Job Object for tree cleanup. The tray is Windows-only and targets .NET Framework 4.8.

**Rationale**: Windows-only tray support does not justify a Chromium/Electron runtime. A native .NET Framework app is small, has built-in `NotifyIcon`/menu support, and needs no runtime installation on Windows 10/11. Cross-language control is simpler over stdio than Node's private `process.send` IPC. The Job Object guarantees child cleanup even if the tray crashes, while the control channel preserves graceful shutdown when possible. Keeping the core headless avoids coupling the MCP service and tests to a GUI framework.

**Consequences**: The tray must be built with the .NET SDK and is unsigned in this slice; there is no installer, auto-update, embedded browser, or tray-side approval management. The UI token travels over the private pipe and is opened in the default browser; browser history and same-user processes remain residual exposure. The tray cannot attach to a manually started Bridge because it cannot obtain that process's per-start token. Running tasks are interrupted on a forced stop. WinForms menu interaction is not covered by automated tests; only the process-level lifecycle is smoke-tested.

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
4. Applies idempotency lookup, generates `task_<uuid>`, persists metadata/lifecycle, and either starts it or queues it FIFO.
5. Calls `OpenCodeAdapter.run` in the background with the per-run mode: fixed arguments, `shell: false`, cwd set to the canonical workspace root, sanitized env, `--archived` for one-off tasks.
6. Parses JSON line by line: text/tool names/errors; workspace root replacement; timeout/cancellation/overflow terminates the process tree. Text/tool events are persisted as task logs.
7. `agent_task_status`/`task_result` read the snapshot/result; `task_logs` pages events; `agent_task_cancel`/`task_cancel` triggers the AbortSignal and process-tree termination.
8. Terminal metadata/result are persisted. On Bridge shutdown, `TaskManager.shutdown()` cancels running tasks and waits at most 5 seconds.

### `agent_session_prompt`

1. Passes through the transport layer.
2. `SessionService.prompt` → refresh against TaskManager → closed/recovery/one-active-task checks.
3. Submits through TaskManager with the session's fixed workspace/agent/mode and the internal native `ses_` id.
4. `OpenCodeAdapter` passes `--session <ses_id>` (no `--archived`) and the session title.
5. The returned task snapshot includes the Bridge `sessionId` but never the native id or prompt.
6. Messages are generated from task summaries, not a native transcript; close requires idle.

## 16. Known Limitations

- No TLS, no multi-user, no fine-grained identity authorization; the token is a single shared secret.
- No local rate limiting, audit logs, event stream, or alerting.
- Task/session history is file-backed, but there is no disk pruning/retention policy; in-memory eviction does not delete files. There is no SQLite or cross-process locking.
- No Command, Artifact, Audit, or Event tools. `command.*` and `artifact.*` are reserved permissions.
- No Git write/stage/commit tools; `git.stage`/`git.commit` are reserved and unimplemented.
- ChangeSets are not database transactions; rollback/recovery are best effort, external races remain, and delete is a soft delete to local trash.
- Local approvals are plaintext, same-user-tamperable, one-shot records without signatures or audit.
- The optional Windows tray is unsigned, has no installer/auto-update/embedded browser, and cannot attach to a manually started Bridge. It holds the UI token in memory and hands it to the default browser; browser history/same-user access remain residual risks. WinForms menu interaction is not automated; only the process-level lifecycle is smoke-tested.
- Task/session files are plaintext and may contain model output, file content, or prompt fragments; prompts themselves are not persisted. Same-user processes can read the files.
- The Agent is not an OS sandbox: `plan` only restricts OpenCode tools, not its read scope; `build` auto-approves file and shell tools.
- Path validation has TOCTOU; hard links are not explicitly rejected; other Windows reparse points/Unicode normalization are not fully covered.
- Read-only Git hardening disables attributes, which may affect eol/encoding/diff attributes; Git versions/configuration/child-process cleanup remain residual risks.
- Agent process-tree cleanup and output redaction are best effort; the model/provider may persist prompts and file contents.
- Real OpenCode native `--session` resume is unverified; managed sessions are tested with fake processes and persistence only.
- The local body limit defaults to 4 MiB (`max(4 MiB, 2×maxFileBytes)`), smaller than the Tunnel's 10 MiB envelope; `requestTimeout` is 30 seconds, shorter than the Tunnel's 120-second deadline.
- Under Bun 1.3.10, `runtime.node` is the Node-compatible version emulated by Bun, not the host Node version.
- The macOS/Linux configuration/path/Agent logic has unit tests, but no full runtime smoke test; Windows is the primary platform.
- Tool schema JSON is approximately 59.5 KB for 27 tools and 70.9 KB for 33 tools, above the earlier 35 KB target; that target is not met.
- Desktop Handoff cannot write an existing native session's composer draft or confirm navigation on OpenCode Desktop 2.4.x. Native `ses_` ids are bearer handles. The native queue is not a draft and will be delivered the next time the session runs. The experimental new-session deep link puts full content in a URL and is disabled by default. OpenCode project ids can change after `git init`/the first commit, and the loaded location cache can stay stale; Bridge resolves the project from the created session and `GET /api/project` instead of trusting the location hint.

## 17. Desktop Handoff Design Record

**Decision**: connect to the running OpenCode Desktop background service using its official state discovery file and HTTP Basic auth. Create native sessions with `POST /api/session`; queue non-inference input with `POST /api/session/{id}/prompt` using `resume:false` and `delivery:"queue"`; request navigation with `opencode://session/<id>`. Never start an isolated `opencode serve` instance, never modify `drafts.sqlite`, and never simulate keyboard/mouse input.

**Why**: this preserves the user's current Desktop environment, model/agent selection, and manual execution. The queue path is the only public 2.4.x API that stores pending user input without starting the model.

**Consequences**: OpenCode 2.4.x does not expose composer-draft write for an existing session or navigation confirmation. `desktopOpened` remains false/unconfirmed, and `agent_native_session_set_draft` returns `queued_input`, not `composer_draft`. Full compliance requires an upstream `draft.write`/`openSession` acknowledgement API or a Desktop extension. The experimental `new-session` deep link can prefill a new draft tab but is disabled by default because it puts full content in a URL and does not create a native session/title.

**Project identity**: the location hint is advisory. OpenCode 2.4.5 can keep a stale loaded location after `git init`/the first commit and can keep duplicate project records for one canonical directory. Bridge creates the session with an explicit canonical directory, re-reads it, and validates `session.projectID` through `GET /api/project` plus the session directory. Verified live against Desktop 2.4.5 with a Git-initialized workspace that had two project records: the handoff succeeded in the root-commit project, queued exactly one inbox item, kept `executionTriggered: false`, and an idempotent replay returned the same handoff and session without a second queue item. A directory or project mismatch blocks the queue write and returns the created session id with `recoveryAttempted`/`recoveryResult` diagnostics. Bridge does not reload or evict OpenCode locations automatically.
