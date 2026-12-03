# Roadmap

This document distinguishes **implemented and verified**, **documented but unverified**, and **planned for later phases**. Agent Bridge v0.3.0 implements the Phase 1 foundation plus the OpenCode Agent adapter. Phase 2 (persistence/session/command), Phase 3 (artifacts), and Phase 4 (governance/sandbox) are planned; tool names, configuration fields, and APIs are not commitments until the corresponding phase is designed.

## 1. Phase 1 v0.3.0: Foundation, ChangeSets, Context, Approvals (Complete)

### 1.1 Implemented

| Capability | Implementation |
| --- | --- |
| MCP Streamable HTTP | `POST/GET/DELETE /mcp`, modern protocol `2026-07-28`, 2025-era stateless compatibility |
| Health | `GET/HEAD /health`, `bridge_health`; capabilities include `workspace`, `workspace.context`, `filesystem`, `filesystem.batch`, `filesystem.changeset`, `git.read`, `git.refs`, `approval.local`, and Agent capabilities when enabled |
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
| Tasks | In-memory TaskManager: async task ID, status polling, cancellation, concurrency/task limits, no persistence |
| Tests | Unit tests for configuration/workspace/path/file/ChangeSet/approval/context/Git/process/health/redaction/doctor/OpenCode/TaskManager/tool probing/lockfile + real HTTP integration tests |
| Documentation | README, AGENTS, architecture, configuration, tools, security, OpenCode, Tunnel, roadmap, MIT LICENSE |

**Tool count: 23.** **Configuration version: 5.**

### 1.2 Explicitly Not Implemented in Phase 1

- Shared task/session persistence, SQLite, task event streams, crash recovery.
- Command profiles or arbitrary command tools; `command.*` permissions are placeholders only.
- Artifact read/upload tools; `artifact.*` permissions are placeholders only.
- Git stage/commit/write; `git.stage`/`git.commit` permissions are reserved.
- Audit log, event dispatcher, approval UI, multi-user identity.
- OS sandbox or low-privilege Agent execution.
- TLS, local rate limiting, automatic Tunnel restart/full crash recovery.
- Multiple Agent adapters.
- `git_blame`, `git_worktree_list`, `.gitignore`-driven ignore fidelity, standalone copy/move/delete wrappers, byte-range/streaming reads, and cursor pagination for tree/find/search. These are follow-up read-only/ergonomics work, not part of the v0.3.0 slice.

### 1.3 Acceptance and Evidence

Verification date: 2026-12-03. Environment: Windows, Node 22.19.0, Bun 1.3.10, MCP Inspector 2.17.0, Git 2.51.0.

| Acceptance item | Result | Evidence |
| --- | --- | --- |
| Typecheck, lint, tests | ✅ | `bun run typecheck` passes; `bun run lint` checks **112 files** and passes; Vitest **33 test files, 354 tests passed** |
| Build | ✅ | `bun run build` passes, output in `dist/` |
| 23-tool discovery | ✅ | Real local HTTP integration tests assert the 23 tool names and annotations; no resources/prompts |
| Modern/legacy MCP clients | ✅ (Vitest) / ⚠️ Inspector not rerun | Vitest negotiates `2026-07-28`; legacy stateless path covered. Inspector 2.17.0 covered the earlier 17-tool surface and was not rerun for v0.3.0/23 tools. |
| Workspace tools | ✅ | Integration tests cover list/info/tree/status, unavailable workspaces, safe summaries, live root revalidation, v5 permissions |
| Workspace context | ✅ | Unit/integration tests cover AGENTS.md ancestry, README, explicit files, blocked/missing per-file errors, Git status, budget/cursor, first-page workspace summary, no absolute paths, no full traversal |
| Batch reads | ✅ | Tests cover per-file errors, 50-file limit, total budget, truncation, hashes |
| File read/write/patch | ✅ | Tests cover line ranges, CRLF preservation, hashes, atomic writes, patch conflicts, binary/size/output truncation |
| ChangeSets | ✅ | Tests cover dry-run side effects, ordered apply, duplicate/path conflicts, expected hashes, byte limits, journal, backups, trash, rollback, recovery, no recursive directory delete |
| Local approvals | ✅ | Tests cover create/approve/deny/consume, one-shot semantics, TTL expiry, hash mismatch, corrupt/missing records, disabled approvals, CLI formatting, direct `file_write`/`file_patch` approval, and ChangeSet single-approval/no double-consume |
| Git reads | ✅ | Tests cover status/diff/log/show/branch list, from/to refs, ref validation, `git_show` colon rejection, cursor pagination, root mismatch, clean filters not executing, malicious `GIT_*` env, output limits |
| Agent | ✅ | Tests cover plan/build policy, approval flow (fake process), per-run mode, listing, submission, polling, cancellation, concurrency, timeout, output limits, process-tree termination, env scrubbing, path redaction, prompt not returned |
| Host/Origin/token | ✅ | Wrong Host/Origin 403; token 401/success/layered protection; `/health` does not require a token |
| Workspace CLI | ✅ | Tests cover canonicalize, default read-only, `--write` (write+copy), `--agent` (plan only), presets, conflicts, remove-only-unregisters |
| Tunnel supervision | ✅ (local/fake) | Supervisor unit tests cover start/stop, environment injection, token header, missing command, abnormal exit, health status |
| Online Tunnel / ChatGPT | ❌ Unverified | No real tunnel ID/runtime key/account permissions; no discovery or invocation in ChatGPT |
| macOS/Linux runtime | ⚠️ Partial | Unit tests for config paths/path safety; no full runtime smoke test |
| 23-tool schema size | ⚠️ Above earlier target | Measured ~50.7 KB; the earlier 35 KB target is not met; no module gating yet |
| Public registry lockfile | ✅ | Tarball URLs use `registry.npmjs.org`; `bun install --frozen-lockfile` produces no changes |

Earlier real OpenCode evidence (pre-v0.3.0 adapter slice): a real `plan` task read a file and returned correct output; a real `build` task created a file in a temporary workspace. The v0.3.0 per-run mode/approval flow is covered by fake-process tests, not a repeated real build task. See [`opencode-adapter.md`](opencode-adapter.md).

`agb tunnel install` really downloaded the official `v0.0.22` Windows amd64 ZIP, verified `SHA256SUMS.txt`, and installed it locally; the local `D:\Tools\tunnel-client.exe` was detected as `0.0.21`. No online tunnel was established.

### 1.4 Phase 1 Open Issues

- The online Secure MCP Tunnel and ChatGPT path is unverified; it requires an account with Tunnels Read + Use and a real tunnel ID.
- The local Host/header behavior of `tunnel-client` is high-confidence only for v0.0.21; future versions must be re-verified.
- Path validation and file operations are separate system calls, so TOCTOU exists; writes/ChangeSets narrow the window but there is no OS sandbox.
- Hard links are not explicitly rejected; do not claim in security conclusions that path isolation solves hard links.
- ChangeSets are not database transactions; rollback/recovery are best effort, external races remain, and deleted files stay in local trash.
- Approval records are plaintext local JSON, not encrypted/signed; same-user tampering is possible.
- Git using an empty attribute source is a deliberate security/correctness trade-off: it disables the repository's eol/working-tree-encoding/diff attributes.
- The Git child-process timeout only terminates the direct child process; filter/hook descendants would require an OS-level job object for a full guarantee.
- No runtime smoke test on macOS/Linux; Windows is prioritized.
- There has been no independent security review; current security conclusions cover the v0.3.0 workspace/file/ChangeSet/approval/Git/Agent scope.

## 2. Phase 2: Persistence, Sessions, and Command (Next)

### 2.1 Goals

Persist tasks/sessions and add a constrained command execution capability without weakening the current local-first security posture.

### 2.2 Scope

- SQLite schema, migrations, backup/corruption handling, retention policies.
- Task/session history with explicit task/session ids; polling plus an event stream/progress interface.
- Crash recovery: incomplete tasks marked `interrupted`; **do not automatically retry tasks with side effects**.
- Durable local approval records or a stronger approval store, with audit-friendly transitions.
- Audit log for metadata: who/WHAT/when, without tokens, runtime keys, prompts, or full file content.
- Command profiles: fixed executables/arguments, workspace cwd, environment allowlist, timeout/output limits, separate `command.profiles` policy. `command.arbitrary` remains permanently `deny`.
- No arbitrary shell/string-concatenated commands, no `shell: true`, no dynamic imports, no Git push/force/reset/clean.
- Optional schema-size reduction/module gating for the 23-tool surface; the current ~50.7 KB exceeds the earlier 35 KB target.

### 2.3 Non-Goals

- Artifact read/upload tools (Phase 3).
- Git writes (not scheduled).
- Multi-user/TLS/OS sandbox/approval UI (Phase 4).
- More Agent adapters unless separately designed and tested.

### 2.4 Acceptance Criteria

- Migrations are repeatable and support rollback/roll-forward; old data is not lost.
- Crash-injection tests leave incomplete tasks `interrupted`; no duplicate side effects.
- Task/session queries are bounded, paginated, and contain no prompts, absolute paths, OpenCode session ids, or pids unless a future design explicitly changes the privacy boundary.
- Command profiles are fixed argument arrays, `shell: false`, bounded output/time, and deny arbitrary command. Approval semantics are one-shot and bound to exact parameters.
- Audit logs are traceable and contain no tokens/runtime keys/prompts/file content.
- `bun run typecheck`, lint, test, and build pass with new regression tests.

### 2.5 Conditions for Entering Phase 3

- Phase 2 persistence/session/command acceptance passes.
- The data model, retention/privacy policy, approval storage, and command threat model are settled.
- No unresolved high-severity findings in the Phase 2 security review.

## 3. Phase 3: Artifacts (Planned)

### 3.1 Goals

Add explicit artifact read/upload capabilities with a dedicated data path and policy enforcement, without turning Bridge into an unrestricted file exfiltration service.

### 3.2 Scope

- Artifact store and metadata under the data directory; size/type/retention limits.
- `artifact.read` and `artifact.upload` tools, with separate permissions and approvals where configured.
- Content-addressed or task/session-scoped artifacts; explicit ownership/cleanup policy.
- Data-path documentation covering Tunnel/provider exposure.
- No arbitrary path upload/read outside the artifact store; no recursive directory operations.
- No automatic upload of workspace files; callers must explicitly provide artifact content/ids.

### 3.3 Acceptance Criteria

- Artifacts are bounded, access-controlled by v5 permissions, and never expose absolute host paths.
- Upload/read flows have a documented retention and deletion policy.
- The artifact store is not a symlink/junction escape or arbitrary-path read primitive.
- Approval, if used, binds exact artifact content/parameters and is one-shot.
- Tests cover size/type limits, permission denial, approval, cleanup, and Tunnel data-path documentation.

### 3.4 Entry Conditions

- Phase 2 persistence/session/command is complete.
- Artifact threat model and storage format are reviewed.

## 4. Phase 4: Governance, Isolation, and Productization (Planned)

### 4.1 Goals

Turn the local bridge into an installable, observable, approval-capable product with stronger isolation and governance.

### 4.2 Scope

- Approval UI/dashboard showing operation, parameters, workspace, risk, and validity period.
- Local IPC authentication, log viewer, permission prompts.
- TLS and multi-user identity/authorization; audit retention and export.
- OS sandbox or dedicated low-privilege account for the Agent; Job Object/process-group hardening.
- Installer, auto-update, code signing, migration/rollback strategy.
- More Agent adapters and tunnel providers, each with a threat model.
- Hard-link/reparse-point/TOCTOU mitigations and file-handle-level validation where feasible.

### 4.3 Acceptance Criteria

- Approval UI clearly binds approvals to exact operations; deny/timeout states are explicit.
- Multi-user mode has authenticated identity, authorization, audit, and no shared-secret-only access.
- Agent isolation prevents unauthorized file/shell access outside the intended sandbox (or the residual risk is explicitly accepted and documented).
- Install/upgrade/uninstall are repeatable and do not destroy user configuration, approvals, journals, trash, or credentials.
- Auto-update has signing/verification and rollback.
- Independent security review/penetration test is complete.

## 5. Blockers and Risks

| Item | Type | Description | Mitigation |
| --- | --- | --- | --- |
| Online Tunnel/ChatGPT unverified | Verification gap | No tunnel ID/runtime key/account permissions | Perform a real end-to-end verification with an account that has Tunnels Read + Use; record versions/results |
| `tunnel-client` version changes | External dependency | Host/header/env/flags may change | Pin verification to 0.0.21/0.0.22; rerun supervisor tests on upgrade |
| Plaintext runtime key | Security risk | `config.json` contains the runtime key | Single-user local convenience; 0600 best effort; not in logs/health/MCP output; consider OS credential store later |
| ChangeSet partial state | Implementation risk | Not a database transaction; rollback can fail | Journal/backups/trash/recovery; return `ROLLBACK_FAILED`; document manual recovery |
| Approval store tampering | Security risk | Plaintext same-user records; no signature/audit | One-shot/TTL/hash binding; future signed store/UI/audit |
| Soft-delete/trash exposure | Data protection risk | Deleted content remains local | Explicit delete policy/approval; document retention; future purge policy |
| TOCTOU / hard links | Implementation risk | Validation and I/O are separate; hard links share inodes | Temp file + hash revalidation; evaluate handles/Job Objects/OS sandbox in Phase 3/4; document residual risks |
| Git attributes/filters | Implementation risk | Clean filters can execute commands; an empty attr source disables legitimate attributes | Keep empty attr source/fsmonitor off/optional locks off; evaluate a controlled attribute allowlist later |
| Git ref/object ambiguity | Implementation risk | Raw refs/colons can select unexpected objects | Resolve refs to OIDs; validate; reject `:` in show paths |
| OpenCode `build` auto-approval | Security risk | Non-interactive `run` automatically executes file and shell tools | `plan` default; explicit `agent.build`; local approval; document warnings; add sandbox later |
| Agent is not an OS sandbox | Security risk | OpenCode can read files outside the workspace | Per-task policy/approval; disabled by default; evaluate low-privilege accounts/sandbox in Phase 4 |
| Tool schema size | Product risk | 23 tools measure ~50.7 KB, above the earlier 35 KB target | Consider module gating/compact schemas in Phase 2; do not claim the target is met |
| MCP SDK v2 evolution | External dependency | Protocol/transport implementation is still evolving | Lock versions; modern/legacy regression; read changelog before upgrading |
| Missing security review | Risk | Current coverage is v0.3.0 local scope | Review Phase 2 command/persistence; independent penetration test before Phase 4 |

## 6. Phase Gates

Before any phase begins, the following must be satisfied:

1. All acceptance criteria and tests for the previous phase pass.
2. The threat model is updated with new assets, attack surfaces, and residual risks.
3. Design documents/ADRs are reviewed, especially for paths, command execution, persistence, approvals, artifacts, and secret handling.
4. Non-goals are explicit to avoid scope creep.
5. The verification status in README, topic documents, and this roadmap is updated.

Before any phase ends, run `bun run typecheck`, `bun run lint`, `bun run test`, and `bun run build`, and manually verify the critical paths of the CLI/service. Verification that was not actually run must not be recorded as passing.
