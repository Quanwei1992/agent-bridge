# Roadmap

This document distinguishes **implemented and verified**, **documented but unverified**, and **planned for later phases**. Phase 1 is complete; the first Phase 2 slice (OpenCode Agent) is complete; the rest of Phase 2 and Phases 3–4 remain planned, and tool names, configuration fields, and APIs are not commitments until the corresponding phase is designed.

## 1. Phase 1: Workspaces, Files, and Read-Only Git (Complete; Online Tunnel Pending Verification)

### 1.1 Implemented

| Capability | Implementation |
| --- | --- |
| MCP Streamable HTTP | `POST/GET/DELETE /mcp`, modern protocol `2026-07-28`, 2025-era stateless compatibility |
| Health | `GET/HEAD /health`, `bridge_health`; capability list includes `workspace`, `filesystem`, `git.read` |
| Config v2 | `workspaces`, `security`; v1 in-memory migration; strict schema; atomic save |
| Workspaces | WorkspaceManager, canonical root revalidation, `allow`/`deny` permissions, availability diagnostics |
| Workspace CLI | `workspace add` (read-only by default, `--write` enables writes), `workspace list`, `workspace remove` |
| Path safety | Relative-path restriction, `realpath` containment, symlink/junction rejection, `.git` always blocked, blocked/ignored rules |
| File tools | `workspace_tree`, `file_read`, `file_write`, `file_patch`, `file_find`, `file_search`, `file_stat` |
| Write safety | Overwriting requires `expectedHash`; same-directory temporary file + fsync + revalidation + rename; literal patch |
| Read-only Git | `git_status`, `git_diff`, `git_log`; workspace must be the repository root; sanitized env; empty attribute source |
| Tests | Unit tests for config/workspace/path/file/Git/process/health/redaction/doctor + real HTTP integration tests |
| Documentation | README, AGENTS, architecture, configuration, tools, security, Tunnel, roadmap, MIT LICENSE |

### 1.2 Out of Scope for Phase 1 (Later Phases)

- File deletion, move, rename, batch writes
- Bridge arbitrary command/shell tools, process execution
- Agent execution, AgentAdapter, task queue (the first Phase 2 slice is implemented; see section 2)
- Sessions, SQLite, audit logs, crash recovery
- Approval UI, desktop/tray, installer
- Automatic start/monitoring of `tunnel-client`, tunnel health integration (Phase 2 has implemented `start` supervision)
- Multi-user, TLS, local rate limiting, OS sandbox

### 1.3 Acceptance and Evidence

Verification date: 2026-12-03. Environment: Windows, Node 22.19.0, Bun 1.3.10, MCP Inspector 2.17.0, Git 2.51.0.

| Acceptance item | Result | Evidence |
| --- | --- | --- |
| Typecheck, lint, tests | ✅ | Current full `bun run check`: `tsc --noEmit` passes; Biome checks 81 files and passes; Vitest **20 test files, 246 tests passed** |
| Build | ✅ | `bun run build` passes, output in `dist/` |
| MCP Inspector (Phase 1 at the time) | ✅ | 13 tools discoverable at the time; `workspace_list` exposes no absolute paths; `file_read` returns content/hash; `git_status` returns `branch: main` and modified files |
| Modern MCP client | ✅ | Vitest negotiates `2026-07-28`; Inspector `--protocol-era auto` passes |
| Legacy MCP client | ✅ | Vitest covers the 2025-era stateless path; Inspector `--protocol-era legacy` passes |
| Workspace tools | ✅ | Integration tests cover `workspace_list` / `workspace_info` / `workspace_tree`, unavailable workspaces, and safe summaries |
| File tools | ✅ | Integration tests cover reading line ranges, CRLF line-ending preservation, hash, atomic writes, patch conflicts, find/search, stat, and binary/size/output truncation |
| Path safety | ✅ | Integration/unit tests cover `..`, absolute/drive/UNC paths, `.git`, `.env`/`*.pem`, symlink/junction, and read-only workspaces |
| Read-only Git | ✅ | Integration tests cover status/diff/log, subdirectory `GIT_ROOT_MISMATCH`, clean filters not executing, malicious `GIT_*` environment variables, and output limits |
| Workspace CLI | ✅ | `workspace-cli.test.ts` covers canonicalize, read-only by default, `--write`, `--agent`, duplicate paths/ids, and remove-only-unregisters |
| Host/Origin/token | ✅ | Wrong Host/Origin 403; token 401/success/layered protection; `/health` does not require a token |
| Online Tunnel / ChatGPT | ❌ Unverified | No tunnel ID/runtime key/account permissions; no real tunnel established, no discovery or invocation in ChatGPT |
| macOS/Linux runtime | ⚠️ Partial | Unit tests for config paths/path safety; no full runtime smoke test |
| Public registry lockfile | ✅ | All 115 tarball URLs are `registry.npmjs.org`; `bun install --frozen-lockfile` produces no changes |

### 1.4 Phase 1 Open Issues

- The online Secure MCP Tunnel and ChatGPT path is unverified; it requires an account with Tunnels Read + Use and a real tunnel ID.
- The local Host/header behavior of `tunnel-client` is only high-confidence for v0.0.21; future versions must be re-verified.
- Path validation and file operations are separate system calls, so TOCTOU exists; writes narrow the window with temporary files + hash revalidation, but there is no OS sandbox.
- Hard links are not explicitly rejected; do not claim in security conclusions that path isolation solves hard links.
- Git using an empty attribute source is a deliberate security/correctness trade-off: it disables the repository's eol/working-tree-encoding/diff attributes.
- The Git child-process timeout only terminates the direct child process; filter/hook descendants would require an OS-level job object for a full guarantee.
- No runtime smoke test on macOS/Linux; Windows is prioritized.
- The lockfile has been switched to the public npm registry; future `bun install` runs should keep the public registry.
- There has been no independent security review; current security conclusions cover the Phase 1 workspace/file/read-only Git scope and the Phase 2 first-slice Agent scope.

## 2. Phase 2: Agent Execution (First Slice Complete; Remainder Planned)

### 2.1 Completed First Slice

| Capability | Implementation |
| --- | --- |
| Config v4 | `agents.opencode`, workspace `agent.run`, `tunnel.runtimeKey`, `tunnel.command`; v1/v2/v3 in-memory migration |
| Simplified startup | `agent-bridge start` first-run wizard + Bridge/tunnel-client supervision; `--local` local mode |
| Workspace presets | `workspace add --preset`, `workspace set --preset` |
| AgentAdapter | Interface, registry, OpenCode adapter, Mock adapter for tests |
| OpenCode integration | `opencode run --standalone --format json --agent plan|build`; fixed arguments, no shell |
| TaskManager | Submission, status, partial/final output, tool names, timeout, cancellation, failure classification, concurrency/task limits |
| MCP tools | `agent_list`, `agent_run`, `agent_task_status`, `agent_task_cancel` |
| Process safety | Process-tree termination (Windows `taskkill /T`, POSIX process group), output limits, environment scrubbing |
| Security boundary | `agent.run` denied by default; `plan` by default; workspace root replacement; prompts/tool arguments/pids not returned |
| Tests | Fake OpenCode process-level tests, TaskManager unit tests, real HTTP integration tests, real CLI `plan` task |

### 2.2 Verification Evidence

- Real `opencode-cli 2.4.4` + `opencode-go/deepseek-v4.1-flash`: submitted "read hello.txt and reply with the content" via MCP `agent_run`; completed in 8.5 seconds; output correct, `toolsUsed=["read"]`, no absolute paths.
- Direct CLI verification showed that `build` automatically creates files and executes shell commands; a `build` task submitted through Bridge in a temporary workspace completed in 9.3 seconds and created `build-ok.txt`, `toolsUsed=["write"]`. Therefore the default is `plan`, and `build` must be explicitly configured.
- Fake process tests cover JSON events, tool deduplication, provider errors, timeout, cancellation, output limits, missing command, environment scrubbing, and path redaction.
- Real HTTP integration tests cover `agent_list` / `agent_run` / `agent_task_status` / `agent_task_cancel`, permission denial, unknown task ids, and the 17-tool list.
- `TunnelSupervisor` fake tunnel-client tests cover start/stop, environment injection, token header, missing command, unexpected exit, and health status.
- Non-interactive `setup` tests cover v4 writes, workspace updates, tunnel key/command, and build protection; workspace preset tests cover all four presets and conflicts.
- `agb tunnel install` really downloaded the official `v0.0.22` Windows amd64 ZIP, verified `SHA256SUMS.txt`, and installed it to the local bin; `--version` returns `0.0.22`.
- The local `D:\Tools\tunnel-client.exe` was detected as `0.0.21`; no online tunnel was established with a real tunnel ID/key.

### 2.3 Remaining Scope

- Per-operation approval: bound to a specific operation/arguments/workspace/validity period; clear deny/timeout behavior.
- Task event stream/progress notifications; recoverable queries after client disconnection.
- Queue/fairness; currently `AGENT_BUSY` is returned immediately when concurrency is full.
- Codex adapter spike (SDK / `codex exec --json` / app-server) and a second adapter.
- OS sandbox/low-privilege account/Job Object; current process-tree cleanup is best effort.
- Task persistence, auditing, and client/user binding (partly dependent on Phase 3).
- Stronger content boundaries/DLP; currently only workspace root replacement.

### 2.4 Remaining Acceptance Criteria

- Approvals cannot be reused or escalated; unapproved operations are not executed; deny/timeout states are explicit.
- Timeout/cancellation terminates the whole process tree without leaving orphans; crashes are identifiable.
- Under the 120-second Tunnel deadline, long tasks complete via task id + polling/events without blocking the HTTP request.
- Output/logs have limits and redaction; failures do not leak paths/secrets.
- The second adapter has at least controlled spike results and documented limitations; do not fake "supported".

### 2.5 Conditions for Entering Phase 3

- The remaining Phase 2 approval/process-cleanup acceptance passes.
- The task event/approval schema and the persistence data model are settled.
- The Agent security review is complete, with clear sandbox/permission boundaries.

## 3. Phase 3: Persistence and Multiple Agents (Planned)

### 3.1 Goals

Persist sessions, tasks, and audits, support multiple Agent adapters, and recover safely after crashes.

### 3.2 Scope

- SQLite schema, migrations, backup/corruption handling.
- Session and task history; pagination and retention policies.
- Multi-Agent scheduling (OpenCode implemented; Codex and other adapters later).
- Audit logs: who requested what and when; do not log secrets or full sensitive content.
- Crash recovery: incomplete tasks marked `interrupted`; **do not automatically retry tasks with side effects**.
- Concurrency control, queue fairness, resource limits.

### 3.3 Acceptance Criteria

- Migrations are repeatable and support rollback/roll-forward; old data is not lost.
- State is consistent after crash-injection tests; incomplete tasks are `interrupted`; no duplicate side effects.
- Audit logs are traceable and contain no tokens/runtime keys.
- Multiple Agents running concurrently do not overwrite each other's workspaces or task states.
- Database file permissions and backup strategy are documented.

### 3.4 Entry Conditions

- Phase 2 task/approval/process-cleanup acceptance passes.
- The data model and retention/privacy policy are settled.

## 4. Phase 4: Productization (Planned)

### 4.1 Goals

Turn the local bridge into an installable, observable, approval-capable desktop product.

### 4.2 Scope

- Desktop/tray, dashboard, approval UI.
- More Agent adapters; more tunnel providers.
- Installer, auto-update, code signing.
- Local IPC authentication, permission prompts, log viewer.
- Packaging, version upgrades/migrations, crash reporting (redacted).

### 4.3 Acceptance Criteria

- Install/upgrade/uninstall are repeatable and do not destroy user configuration or credentials.
- Auto-update has signing/verification and a rollback strategy.
- The approval UI clearly shows operations, arguments, workspace, and validity period.
- Local IPC is authenticated and cannot be invoked by arbitrary web pages/processes.
- The privacy statement clearly describes the Tunnel data path and log contents.
- An independent security review/penetration test is complete.

## 5. Blockers and Risks

| Item | Type | Description | Mitigation |
| --- | --- | --- | --- |
| Online Tunnel/ChatGPT unverified | Verification gap | No tunnel ID/runtime key/account permissions | Perform a real end-to-end verification with an account that has Tunnels Read + Use; record versions and results |
| `tunnel-client` version changes | External dependency | Host/header/env/flags may change | Pin verification to 0.0.21; `start` uses only verified environment variables; rerun supervisor tests on upgrade |
| Plaintext runtime key | Security risk | `config.json` contains the runtime key | Single-user local convenience mode; 0600 best effort; not in logs/health/MCP output; could use the system credential store in the future |
| Corporate proxy/CA | Environment | 407, TLS interception, 403 on direct access to some official sites | Use `CONTROL_PLANE_HTTP_PROXY` / `CA_BUNDLE`; keep the loopback MCP channel direct; cross-check with official repository documentation |
| TOCTOU / hard links | Implementation risk | Validation and I/O are separate; hard links share inodes | Temporary file + hash revalidation; evaluate handles/Job Objects/OS sandbox in Phase 2+; document residual risks explicitly |
| Git attributes/filters | Implementation risk | Clean filters can execute commands; an empty attr source disables legitimate attributes | Keep empty attr source/fsmonitor off/optional locks off; evaluate a controlled attribute allowlist later |
| Async tasks and the 120-second deadline | Architecture risk | Long tasks cannot occupy a synchronous request | In-memory task ID + polling implemented; Phase 3 persistence/events still need design |
| OpenCode version/event format | External dependency | CLI JSON lines/arguments may change | Pin verification to 2.4.4; rerun real `plan` tasks and fake event tests on upgrade |
| OpenCode `build` auto-approval | Security risk | Non-interactive `run` automatically executes file and shell tools | `plan` by default; `build` must be explicitly configured; document warnings; add approvals/sandbox later |
| Agent is not an OS sandbox | Security risk | OpenCode can read files outside the workspace | Workspace-level `agent.run`; disabled by default; evaluate low-privilege accounts/sandbox later |
| Codex/second adapter | External dependency | SDK/exec/app-server behavior may be unstable | Spike first, reuse `AgentAdapter`, use mocks to keep the core testable |
| MCP SDK v2 evolution | External dependency | Protocol/transport implementation is still evolving | Lock versions; modern/legacy regression; read the changelog before upgrading |
| Missing security review | Risk | Current coverage is Phase 1 + Phase 2 first slice | Review remaining Phase 2 approvals/processes; independent penetration test before Phase 4 |

## 6. Phase Gates

Before any phase begins, the following must be satisfied:

1. All acceptance criteria and tests for the previous phase pass.
2. The threat model is updated with new assets, attack surfaces, and residual risks.
3. Design documents/ADRs are reviewed, especially for paths, command execution, approvals, and secret handling.
4. Non-goals are explicit to avoid scope creep.
5. The verification status in README, topic documents, and this roadmap is updated.

Before any phase ends, run `bun run typecheck`, `bun run lint`, `bun run test`, and `bun run build`, and manually verify the critical paths of the CLI/service. Verification that was not actually run must not be recorded as passing.
