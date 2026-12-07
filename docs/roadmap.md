# Roadmap

This document distinguishes **implemented and verified**, **documented but unverified**, and **planned for later phases**. Agent Bridge **v0.8.1** is a Desktop Handoff project-identity patch on **v0.8.0**, which implements the Phase 1 foundation, file-backed task persistence, Bridge-managed sessions, a **partial Desktop Handoff** slice, a **limited local Web UI** slice (approvals, monitoring, workspace configuration, first-run Setup), an optional **Windows tray** companion, and a **per-user Windows installer** with bundled Node/tunnel-client/cloudflared. Phase 2 Command/process work, Phase 3 artifacts, and the remaining Phase 4 governance work are planned; tool names, configuration fields, and APIs are not commitments until the corresponding phase is designed.

**Current status (v0.8.1):** configuration **v6**, **27 default / 33 with the Agent or Desktop Handoff enabled / 39 with both**, file-backed task/session/handoff stores under `<dataDir>`, no SQLite. The local Web UI is served by `agb start` by default (`--no-ui` disables), loopback-only, and covers approvals, monitoring, live workspace registration/permission administration, and Setup for Tunnel/Agent/Desktop. Setup changes rebuild services in place without changing the HTTP listener or UI token. The optional Windows tray supervises the headless `--control-stdio` mode, opens the existing UI, and the installer bundles Node, tunnel-client, and its cloudflared companion. Desktop Handoff supports native session creation, non-inference queueing, open requests, and bounded reads with dynamic project identity resolution; composer draft write and navigation confirmation require an upstream/plugin capability.

## 0.1 v0.8.1 Desktop Handoff Project Identity Fix (Implemented, Verified)

| Capability | Implementation |
| --- | --- |
| Canonical directory identity | Realpath-based normalization of Windows separators, drive-letter case, trailing separators, `\\?\`, `.`/`..`; no name-only project matching |
| Dynamic project resolution | `/api/location` is advisory; `GET /api/project` supplies the authoritative records; project ids are re-resolved on every handoff |
| Session creation | Explicit canonical `location.directory`; never the server default or the Desktop's current project |
| Post-create validation | Re-read `GET /api/session/{id}`; require the session directory to equal the workspace root and `projectID` to map to the workspace root, a Git ancestor (`vcs:"git"`), or a shared-root-commit worktree |
| Failure behavior | Block the queue write, preserve the created native session id, return path-free structured diagnostics, no second session, no deletion, no automatic location reload/evict |
| Verification | Unit + real HTTP integration tests with fake OpenCode; real OpenCode Desktop 2.4.5 handoff with a stale location hint and duplicate project records (one inbox item, `executionTriggered:false`, idempotent replay); typecheck/lint/56 files/505 tests/build pass |

## 0.2 v0.8.0 Installer, Setup UI, Live Reload (Implemented, Partially Verified)

| Capability | Implementation |
| --- | --- |
| Installer | Per-user Inno Setup script; bundled Node/tunnel-client/cloudflared; desktop/Start Menu shortcuts; init-if-missing; data-preserving uninstall |
| Setup UI | Tunnel ID/runtime key/proxy, workspace path/preset, OpenCode Agent, Desktop Handoff; runtime key write-only |
| Live reload | New `BridgeServices` graph and MCP handler swap; HTTP listener/UI token stable; `BRIDGE_BUSY` guard for active tasks |
| Tunnel manager | Live stop/start/apply; bad credentials keep local UI/health available; bundled client resolution |
| Verification | Typecheck/lint/Vitest/build pass; installer built locally and in GitHub Actions, and silently installed to a temporary directory with `/health`/`/ui` smoke; clean-VM install, uninstall data preservation, and real Tunnel/ChatGPT remain unverified |



## 1. Phase 1 v0.3.0: Foundation, ChangeSets, Context, Approvals (Complete)

### 1.1 Implemented

| Capability | Implementation |
| --- | --- |
| MCP Streamable HTTP | `POST/GET/DELETE /mcp`, modern protocol `2026-07-28`, 2025-era stateless compatibility |
| Health | `GET/HEAD /health`, `bridge_health` |
| Configuration v5 | Granular `allow`/`deny`/`approval` permissions for file writes/destructive ops, Git stage/commit, Agent modes, and reserved command/artifact fields; allow/deny-only reads; `approvals`; batch/context limits; v1–v4 in-memory migration; strict schema; atomic save |
| Workspaces | WorkspaceManager, canonical root revalidation, live `workspace_status`, availability diagnostics, v5 permissions |
| Workspace CLI | `workspace add` (read-only by default; `--write` grants write+copy; `--agent` grants plan only), `workspace set`, `workspace list`, `workspace remove` |
| Path safety | Relative-path restriction, `realpath` containment, symlink/junction rejection, `.git` always blocked, blocked/ignored rules |
| File reads | `file_read`, `file_read_batch` (up to 50 files, per-file errors, total budget), `file_find`, `file_search`, `file_stat` |
| File writes | `file_write`, `file_patch`; overwrite requires `expectedHash`; optional `filesystem.write=approval` with `approvalId`; same-directory temp + fsync + revalidation + rename |
| ChangeSets | `file_apply_changes` with ordered write/patch/copy/move/delete, dry-run preflight, duplicate/path conflicts, expected hashes, `maxBatchChanges`/`maxBatchBytes`, journal, backups, soft delete to trash, best-effort rollback/recovery |
| Local approvals | File-backed `apr_<uuid>` one-shot records, TTL, paramsHash binding, statuses, CLI `approvals list/show/approve/deny`; direct writes/patches, ChangeSets, and Agent tasks; never an MCP tool |
| Workspace context | `workspace_context` with root→target AGENTS.md, root/target README, explicit files, optional Git status/agent/task metadata, per-file errors, first-page `workspace` summary, budget/cursor; all reads via FileService; no full traversal |
| Git reads | `git_status`, `git_diff` (from/to/statOnly/paths), `git_log` (ref/cursor/author), `git_show`, `git_branch_list`; refs resolved to OIDs; repository must be exact root; sanitized env; empty attribute source |
| Agent | `agent_run` with per-task `mode=plan|build` and `approvalId`; `agent.plan`/`agent.build` policy; local approval; fixed args, no shell, process-tree termination, env scrubbing, output limits |
| Tests | Unit tests for configuration/workspace/path/file/ChangeSet/approval/context/Git/process/health/redaction/doctor/OpenCode/TaskManager/tool probing/lockfile + real HTTP integration tests |
| Documentation | README, AGENTS, architecture, configuration, tools, security, OpenCode, Tunnel, roadmap, MIT LICENSE |

**Historical v0.3.0 baseline: 23 tools, configuration v5.** The Phase 1 evidence below is retained for context; current counts are in section 2.

### 1.2 Explicitly Not Implemented in Phase 1

- Shared task/session persistence, SQLite, task event streams, crash recovery.
- Command profiles or arbitrary command tools; `command.*` permissions are placeholders only.
- Artifact read/upload tools; `artifact.*` permissions are placeholders only.
- Git stage/commit/write; `git.stage`/`git.commit` permissions are reserved.
- Audit log, event dispatcher, approval UI, multi-user identity.
- OS sandbox or low-privilege Agent execution.
- TLS, local rate limiting, automatic Tunnel restart/full crash recovery.
- Multiple Agent adapters.
- `git_blame`, `git_worktree_list`, `.gitignore`-driven ignore fidelity, standalone copy/move/delete wrappers, byte-range/streaming reads, and cursor pagination for tree/find/search.

### 1.3 Phase 1 Evidence (v0.3.0)

Verification date: 2026-12-03. Environment: Windows, Node 22.19.0, Bun 1.3.10, Git 2.51.0.

| Acceptance item | Result | Evidence |
| --- | --- | --- |
| Typecheck, lint, tests (v0.3.0) | ✅ Historical | `bun run lint` checked 112 files; Vitest 33 test files / 354 tests passed |
| Build (v0.3.0) | ✅ Historical | `bun run build` passed |
| 23-tool discovery | ✅ Historical | Real local HTTP integration tests asserted the 23 tool names and annotations; no resources/prompts |
| Local approvals / ChangeSets | ✅ | Unit/integration coverage of one-shot consumption, TTL, hash binding, journal, backups, trash, rollback/recovery |
| Git reads | ✅ | Tests cover ref resolution, root validation, colon rejection, environment hardening, output limits |
| Agent (v0.3.0) | ✅ | Fake-process tests cover plan/build policy, approval flow, per-run mode, cancellation, timeout, output limits |
| Online Tunnel / ChatGPT | ❌ Unverified | No real tunnel ID/runtime key/account permissions |
| macOS/Linux runtime | ⚠️ Partial | Unit tests only; no full runtime smoke test |

Earlier real OpenCode evidence: a real `plan` task read a file and returned correct output; a real `build` task created a file in a temporary workspace with `opencode-cli 2.4.4`. The per-run approval flow was covered by fake-process tests, not a repeated real build task.

## 2. Phase 2 First Slice v0.4.0: Tasks and Sessions (Complete)

### 2.1 Implemented

| Capability | Implementation |
| --- | --- |
| Task store | `<dataDir>/tasks/<taskId>/{meta.json,events.ndjson,result.json}`; atomic metadata/result writes, ordered events, strict schemas, path/symlink checks, corrupt-record handling |
| Task lifecycle | FIFO queue bounded by global `agents.opencode.maxConcurrent`; statuses `queued`, `running`, `awaiting_approval`, `cancelling`, `succeeded`, `failed`, `cancelled`, `timed_out`, `interrupted` |
| Task tools | `task_list` (summaries, newest first, filters/cursor), `task_logs` (sequence pagination, 16 KiB event text cap), `task_result`, `task_cancel`; task snapshots omit prompts/native ids/paths |
| Idempotency | Optional key plus request hash; identical retry returns the existing task, different request returns `IDEMPOTENCY_CONFLICT`; only key/hash persisted |
| Recovery | Startup marks active tasks `interrupted` with `TASK_INTERRUPTED`; no automatic retry; tasks/logs/results reload after restart |
| Retention | In-memory `maxTasks` (100) and 1-hour terminal eviction; **no disk pruning/retention** |
| Prompt boundary | Prompt text is memory-only; never written to task metadata, events, results, logs, session records, or snapshots |
| Sessions | Six `agent_session_*` tools only when `agents.opencode.enabled=true`; public `ags_<uuid>` maps to internal native `ses_<uuid>`; native id never returned |
| Session semantics | Fixed workspace/agent/mode; one active queued/running/awaiting/cancelling task; `SESSION_BUSY`; close requires idle; messages are task summaries, not native transcripts |
| Session persistence | `<dataDir>/sessions/<ags_uuid>.json`; restart reconciliation clears terminal/interrupted tasks to `active` with `lastTaskStatus`; corrupt records skipped/logged; no auto resume |
| Adapter | One-off tasks use `--archived`; managed sessions use `--session <native id>` and omit `--archived`; fixed args, no shell, env scrubbing, process-tree cleanup |
| Health | Base `task.store`/`task.logs`; Agent-enabled adds `agent.opencode`, `agent.tasks`, `agent.sessions` |
| Configuration | Remains **v5**; no new fields; task/session data is not configuration |

**Tool count: 27 default / 33 Agent-enabled.** **Configuration: v5.** **No SQLite.**

### 2.2 Explicitly Not Implemented in This Slice

- SQLite or another task database; cross-process locking.
- Disk pruning, retention policy, quotas, or secure deletion for task/session files.
- Task event stream/SSE, event dispatcher, or audit log.
- `task_retry` as an MCP tool (agent prompts are not persisted).
- Session resume/attach/abort tools; real OpenCode native `--session` resume.
- Command profiles/tools, process-tree/log capture.
- Artifact read/upload tools.
- Git stage/commit/write.
- Approval UI, multi-user/TLS, OS sandbox, multiple agents.

### 2.3 Current Evidence (v0.4.0)

Verification date: 2026-12-03. Environment: Windows, Node 22.19.0, Bun 1.3.10.

| Acceptance item | Result | Evidence |
| --- | --- | --- |
| Typecheck, lint, tests | ✅ | `bun run typecheck` passes; `bun run lint` checks **127 files** and passes; Vitest **38 test files, 403 tests passed** |
| Build | ✅ | `bun run build` passes, output in `dist/` |
| Default tool surface | ✅ | Real local HTTP test asserts the **27** default tool names and annotations |
| Agent-enabled surface | ✅ | Session integration tests exercise the six session tools; the registered surface is **33** tools (27 + 6) |
| Task store | ✅ | Unit tests cover atomic metadata/result writes, ordered events, strict/prompt-like field rejection, symlink/path rejection, corruption handling, recovery to `interrupted` |
| Task manager | ✅ | Tests cover FIFO queue/concurrency, idempotency replay/conflict, logs/results/list pagination, cancellation of queued/running tasks, output caps, `TASK_NOT_RETRYABLE`, no disk pruning |
| Session service/store | ✅ | Tests cover create/list/info/prompt/messages/close, one-active-task serialization, `SESSION_BUSY`, native-id privacy, cursor validation, persistence/reconciliation, `recovery_failed`, corrupt-record skip |
| Restart persistence | ✅ | Integration test restarts the server and reads the persisted session, task result, and task count |
| Health capabilities | ✅ | Unit tests cover base `task.store`/`task.logs` and Agent-enabled `agent.sessions` |
| 27/33 schema size | ⚠️ Above earlier target | Measured approximately **59.5 KB for 27 tools** and **70.9 KB for 33 tools**; the 35 KB target is not met |
| Real OpenCode native session resume | ❌ Unverified | Argument selection (`--session` vs `--archived`) is unit-tested; no real resumable native session was executed |
| Real OpenCode build approval | ❌ Unverified | Approval flow is covered by fake-process integration tests only |
| Online Tunnel / ChatGPT | ❌ Unverified | No real tunnel ID/runtime key; no ChatGPT discovery/invocation |
| macOS/Linux runtime | ⚠️ Partial | Unit tests for configuration/path/Agent logic; no full runtime smoke test |

### 2.4 Phase 2 Open Issues

- Task/session files are plaintext and can contain model output or prompt fragments; there is no encryption, audit, DLP, or secure erasure.
- No disk retention/cleanup; `<dataDir>/tasks` and `<dataDir>/sessions` grow without bound. Any future pruning must be explicit and non-recursive.
- No cross-process coordination: two Bridge processes sharing a data directory are not supported.
- Task/session ids are bearer handles without user/client binding.
- Native OpenCode `--session` continuation needs a real-process verification before it is documented as working.
- The 27/33-tool schema exceeds the earlier 35 KB target; further gating is pending.

## 2.5 Desktop Handoff v0.5.0 (Partial, Implemented)

Implemented locally and covered by unit/integration tests with a fake OpenCode HTTP server and fake gateway:

- official Desktop service discovery and Basic auth;
- native session create/read;
- non-inference inbox queue (`resume:false`, `delivery:"queue"`);
- open request via `opencode://session/<id>` with `desktopOpened` always unconfirmed;
- bounded native result reads, inbox counts, file fallback, idempotency, permissions/approvals;
- dynamic project identity resolution: the `/api/location` hint is advisory; the created session's directory and `projectID` are validated through `/api/project`, including subdirectory workspaces and Git worktrees, so a `git init`/first commit project-id change no longer breaks handoff;
- config v6 `agents.opencode.desktop` and workspace `desktop` permissions.

Verified locally against real OpenCode Desktop 2.4.5 on 2026-12-07:

- a Git-initialized workspace with a stale location hint and two project records for the same directory (`projectStale: true`, `projectAmbiguous: true`) created the session in the authoritative root-commit project;
- exactly one inbox item was queued, `executionTriggered` stayed `false`, and an idempotent replay returned the same handoff/session without a second queue item;
- when a session is created in an unrelated project or directory, the queue write is blocked with path-free diagnostics and the created native session id is preserved.

Not implemented and **not** claimed:

- writing an existing native session's composer draft;
- confirming Desktop navigation;
- real Desktop UI navigation acceptance (no acknowledgement API);
- automatic OpenCode location reload/eviction (it can cancel pending permission/form requests);
- upstream/plugin support for the two gaps.

## 2.6 v0.6.0 Phase 4 Early Slice: Local Web UI (Implemented, Limited)

This slice was inserted ahead of the remaining Phase 2 Command/process work. It is intentionally narrow and must not be described as a completed Phase 4.

### 2.6.1 Implemented

| Capability | Implementation |
| --- | --- |
| Embedded UI server | `agb start` serves `/ui/*` and `POST /api/rpc` from the same loopback process/port as MCP by default; `--no-ui` disables it |
| React client | Vite + React under `web/`, built to `dist/web`; no CDN, external fonts, or runtime network calls |
| Per-start token | 32 random bytes, URL fragment, `sessionStorage`, `X-Agent-Bridge-UI-Token`, timing-safe comparison; not in config/logs/health |
| Browser hardening | Host/Origin validation, no CORS, JSON-only 64 KiB RPC, CSP with no inline scripts, `X-Frame-Options`, `Referrer-Policy`, no-store |
| Approval center | List/detail/countdown, approve once, deny; reuses `ApprovalService` one-shot/TTL/paramsHash |
| Monitoring | Health/tunnel/runtime/capabilities, workspaces/permissions, tasks/output/logs/results, sessions/messages |
| Workspace administration | List/get/create/rename/path change/delete, preset + full v6 permission matrix, `reload`; saves config and applies live via `WorkspaceManager.applyConfig`; delete never deletes files and requires idle tasks/sessions |
| Data boundaries | No prompts, native `ses_` ids, tokens, or approval/task/session ids in browser URLs or UI logs; absolute path appears only in the token-protected workspace-admin RPC, never MCP/health/Tunnel |
| Build/tests | `build:web`, `build:server`, split typecheck; token/static/RPC/workspace-admin unit + real HTTP integration tests; manual Chromium smoke |

### 2.6.2 Explicitly Not Implemented

- File browsing/editing, ChangeSets, Git writes
- Agent prompt submission, session create/close/resume, task cancellation
- Server/tunnel/Agent/approval configuration editing (workspace registration/permissions are implemented)
- Audit log, approval attribution/signing, multi-user identity, TLS
- Tunnel or remote access to `/ui` or `/api`
- Frontend component/E2E test harness (manual browser verification only)
- New MCP tools or configuration fields

### 2.6.3 Evidence (2026-12-04)

| Acceptance item | Result | Evidence |
| --- | --- | --- |
| UI shell and static assets | ✅ | Real local HTTP tests: `/ui`, `/ui/`, assets, HEAD, 404, encoded traversal rejection |
| Token/Host/Origin | ✅ | Real HTTP tests: missing/wrong token 401, wrong Host/Origin 403, correct token 200 |
| Browser hardening | ✅ | CSP, `X-Frame-Options`, no CORS, JSON/body limits, manual Chromium load with no console errors |
| Approval flow | ✅ | Real HTTP + manual browser: pending → approve → removed from pending; `consume` succeeds; second consume returns `APPROVAL_ALREADY_USED` |
| Disabled approvals | ✅ | Real HTTP: `approvals.list.enabled=false`; approve returns 409 `APPROVALS_DISABLED` |
| Workspace admin | ✅ | Real HTTP: create with custom matrix → immediate `workspaces.list`; rename/update; duplicate path 409; invalid read policy 400; external edit → reload; delete leaves files; config persisted |
| Monitoring pages | ✅ | Workspaces/tasks/sessions API and empty states |
| Tool/config surface | ✅ | MCP tool count unchanged; configuration remains v6; only workspace registration/permissions are UI-writable |
| Typecheck/lint/test/build | ✅ | `bun run typecheck`, `bun run lint`, `bun run test`, `bun run build` pass |
| Real task/session browser data | ⚠️ | Empty states exercised; no real agent task/session execution in this smoke |
| Active-task delete/path guard | ✅ | `WorkspaceAdminService` unit test with an active task: delete/path change return `WORKSPACE_BUSY`; permission-only update applies |
| macOS/Linux browser runtime | ⚠️ | Not verified |

## 2.7 v0.7.0 Early Productization Slice: Windows Tray (Implemented, Windows-only)

This is an optional Windows companion, inserted as a small Phase 4 productization slice. It does not complete Phase 4 and does not add MCP tools or configuration fields.

### 2.7.1 Implemented

| Capability | Implementation |
| --- | --- |
| Control channel | `agent-bridge start --ui --control-stdio` writes one tab-separated ready line; accepts `shutdown`; stdin EOF also shuts down |
| Tray shell | C# WinForms `NotifyIcon` targeting .NET Framework 4.8; no main window; single-instance mutex |
| Process lifecycle | Hidden `node.exe dist/index.js start --ui --control-stdio`; graceful stop first, Windows Job Object (`KILL_ON_JOB_CLOSE`) fallback |
| Menu | Open UI, status, start, stop, restart, start at login, settings, last error, exit |
| Status | `/health` polling every 5 seconds; no token required |
| UI access | Default browser opens the validated loopback UI URL; token is held only in memory |
| Settings | Tray-local `settings.ini` for Node/entry/optional data home; no token, no Bridge config editing |
| Login startup | Opt-in `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` value; no admin rights |
| Security | No new network listener; no Tunnel exposure; no new MCP tools; token never logged/persisted by the tray |

### 2.7.2 Explicitly Not Implemented

- Embedded WebView2/browser window; approval badge; approve/deny or task/session actions in the tray.
- Installer, code signing, auto-update, Windows service mode, or multi-instance/attach support.
- macOS/Linux tray support.
- Any new MCP tool or configuration field.

### 2.7.3 Evidence (2026-12-04)

| Acceptance item | Result | Evidence |
| --- | --- | --- |
| Control channel unit tests | ✅ | 7 Vitest tests: ready format, empty UI, invalid fields, once-only ready, shutdown, EOF, dispose |
| Real CLI control test | ✅ | Spawned `bun src/index.ts start --local --no-ui --control-stdio`; ready line parsed; `shutdown` exited 0 |
| Tray build | ✅ | `dotnet build ... -c Release`: 0 warnings / 0 errors |
| Tray unit tests | ✅ | 18 passed: protocol, settings, autostart command, supervisor start/stop, malformed ready, timeout, early exit, missing Node |
| Process-level smoke | ✅ | Tray started Bridge with a temporary data home/port; `/health` returned `agent-bridge 0.7.0`; force-closing the tray removed the child and health endpoint |
| Tray menu interaction | ⚠️ | Menu was built but not clicked through in automated verification; manual smoke pending |
| macOS/Linux tray | ❌ Not applicable | Windows-only .NET Framework/WinForms |
| Installer/signing/auto-update | ❌ Not implemented | Source-built optional companion |

## 3. Phase 2 Remaining: Command and Process Work (Next)

### 3.1 Goals

Add a constrained command execution capability and finish the remaining Phase 2 operational work without weakening the local-first security posture.

### 3.2 Scope

- Command profiles: fixed executables/argument contracts, workspace cwd, environment allowlist, timeout/output limits, explicit `command.profiles` policy. `command.arbitrary` remains permanently `deny`.
- Process-tree and log capture for command tasks; task log `stdout`/`stderr` events already exist as reserved types.
- Task/session retention and quota policy, including safe non-recursive cleanup and documentation.
- Task event stream/progress interface beyond polling/log pagination.
- Real OpenCode native-session verification and documented version behavior.
- No arbitrary shell/string-concatenated commands, no `shell: true`, no dynamic imports, no Git push/force/reset/clean.
- Optional schema-size reduction/module gating for the 27/33-tool surface.

### 3.3 Non-Goals

- Artifact read/upload tools (Phase 3).
- Git writes (not scheduled).
- Multi-user/TLS/OS sandbox and a complete approval UI/audit system (Phase 4; v0.7.0 has only a limited local UI and an optional Windows tray).
- SQLite unless a later design shows the file store is insufficient.
- More Agent adapters unless separately designed and tested.

### 3.4 Acceptance Criteria

- Command profiles use fixed argument arrays, `shell: false`, workspace cwd, bounded output/time, sanitized environment, and process-tree termination.
- `command.arbitrary` remains denied; no command tool accepts an arbitrary command string.
- Retention/pruning is explicit, bounded, non-recursive, and tested; it never deletes workspaces or unrelated directories.
- Task event delivery is bounded and contains no prompts, absolute paths, native session ids, or pids unless a future privacy design changes that.
- Native session behavior is verified against a real `opencode-cli` version or remains explicitly unverified.
- `bun run typecheck`, lint, test, and build pass with new regression tests.

### 3.5 Conditions for Entering Phase 3

- Phase 2 task/session/command acceptance passes, including retention and native-session verification (or an explicit documented decision to defer).
- The data model, retention/privacy policy, approval storage, and command threat model are settled.
- No unresolved high-severity findings in the Phase 2 security review.

## 4. Phase 3: Artifacts (Planned)

### 4.1 Goals

Add explicit artifact read/upload capabilities with a dedicated data path and policy enforcement, without turning Bridge into an unrestricted file exfiltration service.

### 4.2 Scope

- Artifact store and metadata under the data directory; size/type/retention limits.
- `artifact.read` and `artifact.upload` tools, with separate permissions and approvals where configured.
- Content-addressed or task/session-scoped artifacts; explicit ownership/cleanup policy.
- Data-path documentation covering Tunnel/provider exposure.
- No arbitrary path upload/read outside the artifact store; no recursive directory operations.
- No automatic upload of workspace files; callers must explicitly provide artifact content/ids.

### 4.3 Acceptance Criteria

- Artifacts are bounded, access-controlled by v5 permissions, and never expose absolute host paths.
- Upload/read flows have a documented retention and deletion policy.
- The artifact store is not a symlink/junction escape or arbitrary-path read primitive.
- Approval, if used, binds exact artifact content/parameters and is one-shot.
- Tests cover size/type limits, permission denial, approval, cleanup, and Tunnel data-path documentation.

### 4.4 Entry Conditions

- Phase 2 task/session/command is complete.
- Artifact threat model and storage format are reviewed.

## 5. Phase 4: Governance, Isolation, and Productization (Planned)

### 5.1 Goals

Turn the local bridge into an installable, observable, approval-capable product with stronger isolation and governance.

### 5.2 Scope

- Approval UI/dashboard showing operation, parameters, workspace, risk, and validity period.
- Local IPC authentication, log viewer, permission prompts.
- Audit log and retention/export; TLS and multi-user identity/authorization.
- OS sandbox or dedicated low-privilege account for the Agent; Job Object/process-group hardening.
- Installer, auto-update, code signing, migration/rollback strategy.
- More Agent adapters and tunnel providers, each with a threat model.
- Hard-link/reparse-point/TOCTOU mitigations and file-handle-level validation where feasible.

### 5.3 Acceptance Criteria

- Approval UI clearly binds approvals to exact operations; deny/timeout states are explicit.
- Multi-user mode has authenticated identity, authorization, audit, and no shared-secret-only access.
- Agent isolation prevents unauthorized file/shell access outside the intended sandbox (or the residual risk is explicitly accepted and documented).
- Install/upgrade/uninstall are repeatable and do not destroy user configuration, approvals, journals, trash, task/session data, or credentials.
- Auto-update has signing/verification and rollback.
- Independent security review/penetration test is complete.

## 6. Blockers and Risks

| Item | Type | Description | Mitigation |
| --- | --- | --- | --- |
| Online Tunnel/ChatGPT unverified | Verification gap | No tunnel ID/runtime key/account permissions | Perform a real end-to-end verification with an account that has Tunnels Read + Use; record versions/results |
| `tunnel-client` version changes | External dependency | Host/header/env/flags may change | Pin verification to 0.0.21/0.0.22; rerun supervisor tests on upgrade |
| Plaintext runtime key | Security risk | `config.json` contains the runtime key | Single-user local convenience; 0600 best effort; not in logs/health/MCP output; consider OS credential store later |
| ChangeSet partial state | Implementation risk | Not a database transaction; rollback can fail | Journal/backups/trash/recovery; return `ROLLBACK_FAILED`; document manual recovery |
| Approval store tampering | Security risk | Plaintext same-user records; no signature/audit | One-shot/TTL/hash binding; future signed store/UI/audit |
| Soft-delete/trash exposure | Data protection risk | Deleted content remains local | Explicit delete policy/approval; document retention; future purge policy |
| Task/session data exposure | Data protection risk | Output, logs, titles, native ids in plaintext; logs may contain prompt fragments | Prompts not stored; document sensitivity; restrict file access; future encryption/audit |
| No task/session retention | Operational risk | Unbounded disk growth | Explicit non-recursive retention policy in Phase 2 remaining; do not auto-delete workspaces |
| Interrupted tasks | Implementation risk | Restart leaves side effects already applied | Mark `interrupted`, no auto retry; operators inspect logs/results |
| Native session resume unverified | Verification gap | `--session` behavior may differ by OpenCode version | Keep unverified label; perform a real resume test before claiming support |
| TOCTOU / hard links | Implementation risk | Validation and I/O are separate; hard links share inodes | Temp file + hash revalidation; evaluate handles/Job Objects/OS sandbox in Phase 4; document residual risks |
| Git attributes/filters | Implementation risk | Clean filters can execute commands; an empty attr source disables legitimate attributes | Keep empty attr source/fsmonitor off/optional locks off; evaluate a controlled attribute allowlist later |
| Git ref/object ambiguity | Implementation risk | Raw refs/colons can select unexpected objects | Resolve refs to OIDs; validate; reject `:` in show paths |
| OpenCode `build` auto-approval | Security risk | Non-interactive `run` automatically executes file and shell tools | `plan` default; explicit `agent.build`; local approval; document warnings; add sandbox later |
| Agent is not an OS sandbox | Security risk | OpenCode can read files outside the workspace | Per-task policy/approval; disabled by default; evaluate low-privilege accounts/sandbox in Phase 4 |
| Tool schema size | Product risk | 27 tools measure ~59.5 KB; 33 measure ~70.9 KB, above the earlier 35 KB target | Consider module gating/compact schemas; do not claim the target is met |
| MCP SDK v2 evolution | External dependency | Protocol/transport implementation is still evolving | Lock versions; modern/legacy regression; read changelog before upgrading |
| Missing security review | Risk | Current coverage is v0.4.0 local scope | Review Phase 2 command/persistence; independent penetration test before Phase 4 |

## 7. Phase Gates

Before any phase begins, the following must be satisfied:

1. All acceptance criteria and tests for the previous phase pass.
2. The threat model is updated with new assets, attack surfaces, and residual risks.
3. Design documents/ADRs are reviewed, especially for paths, command execution, persistence, approvals, artifacts, and secret handling.
4. Non-goals are explicit to avoid scope creep.
5. The verification status in README, topic documents, and this roadmap is updated.

Before any phase ends, run `bun run typecheck`, `bun run lint`, `bun run test`, and `bun run build`, and manually verify the critical paths of the CLI/service. Verification that was not actually run must not be recorded as passing.
