# AGENTS.md

This file is for AI Agents and human contributors working in this repository. Documentation is in English; code, APIs, commands, and configuration fields remain in English.

## 0. Zero Tolerance for Destructive Commands (Post-Incident Rule)

This repository once experienced an incident where an AI Agent deleted a user directory using a recursive delete command. The following rules have no exceptions:

- **Do not** run `Remove-Item`, `Remove-Item -Recurse`, `rm -rf`, `del /s`, `rmdir /s`, `Clear-Content`, `format`, `diskpart`, or any recursive/bulk delete command.
- **Do not** assign `$home`, `$HOME`, `$env:USERPROFILE`, `$env:APPDATA`, the project root, or any user directory to a variable and then delete/overwrite it.
- **Do not** clean user directories, project directories, repository directories, or temporary directories of uncertain origin just to make tests "clean". Do not run `git clean`, `git reset --hard`, or similar commands.
- When a temporary directory is needed, create it only via Node `fs.mkdtemp` under the operating system temporary directory; cleanup is only allowed via `cleanupTempDirectories` in `tests/helpers/temp.ts`, which verifies the target is directly under the temporary base and the directory name starts with `agent-bridge-phase1-`. Do not use PowerShell to delete.
- If a file/directory must be deleted, first confirm it was created by this task, that the path is within the expected temporary directory, and that the name and prefix are verifiable; if uncertain, keep it and report it. Do not "guess and delete".
- This rule also applies to documentation: do not tell users to run recursive delete commands to clean up configuration, workspaces, trash, change journals, or tunnel files.

## 1. Project and Phase

Agent Bridge is a local-first MCP bridge service. The current release is **v0.3.0**. It completes the **Phase 1 foundation** (workspaces, files, read-only Git, workspace context/status, bounded batches, explicit ChangeSets, local approvals, Git ref reads) and the **OpenCode Agent adapter** from the earlier Phase 2 slice:

- Local Streamable HTTP MCP service (`/mcp`) and health endpoint (`/health`)
- Configuration **v5**: `agents`, `workspaces`, `security`, `approvals`, `tunnel.runtimeKey`/`command`; v1/v2/v3/v4 files migrate to v5 **in memory**
- WorkspaceManager, canonical root revalidation, and `allow` / `deny` / `approval` permissions (reads are allow/deny only)
- Workspace CLI: `workspace add`, `workspace set`, `workspace list`, `workspace remove`; `--preset` / `--write` / `--agent`
- Local approval CLI: `approvals list|show|approve|deny`
- `setup` first-run wizard; `start` starts Bridge + `tunnel-client`; `start --local` starts only Bridge
- Path safety, blocked/ignored paths, symlink/junction rejection, `.git` always blocked
- 5 workspace tools, 8 file tools, 5 read-only Git tools, 4 Agent tools, and `bridge_health`
- **23 MCP tools total**
- `AgentAdapter` / registry / OpenCode adapter / in-memory TaskManager / Mock adapter
- Multi-file/destructive file changes only through `ChangeSetService` with explicit permissions, preflight, approvals, a journal, backups, soft delete, and best-effort rollback/recovery; single-file `file_write`/`file_patch` remain separate tools
- Real local HTTP integration tests, path safety tests, Git hardening tests, ChangeSet/approval tests, Agent process tests, and documentation

The current release **still does not include**: shared Task/Session persistence, SQLite, task event streams, multiple Agents, Bridge arbitrary command/shell tools, Git stage/commit/write tools, artifact upload/read tools, an audit log, an event dispatcher, approval UI, TLS, multi-user isolation, or Agent OS sandboxing. Local file-backed approvals exist for direct file writes/patches, file ChangeSets, and Agent tasks, but they are not a complete approval/audit platform. Do not implement Phase 2-4 features ahead of time. Phase plans and acceptance criteria are in [`docs/roadmap.md`](docs/roadmap.md).

**Key facts**: OpenCode `plan` is read-only by default; `build` auto-approves file and shell tools under non-interactive `run` (verified with `opencode-cli 2.4.4`), which is equivalent to local code execution. `build` now requires an explicit `agent.build` policy and, when the policy is `approval`, a local approval. OpenCode still runs with the current user's permissions and is not a sandbox.

## 2. Repository Map

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | Node entry point, calls `runCli` |
| `src/cli/index.ts` | commander program, command registration, unified error exit |
| `src/cli/commands/init.ts` | Creates v5 configuration; `--force` overwrites |
| `src/cli/commands/setup.ts` | First-run/non-interactive wizard; tunnel, workspace, agent configuration |
| `src/cli/commands/tunnel.ts` | `tunnel install` downloads/verifies the official tunnel-client |
| `src/cli/commands/approvals.ts` | `approvals list/show/approve/deny`; local file-backed approval records |
| `src/cli/presets.ts` | readonly/review/write/coding v5 permission presets |
| `src/cli/detect-tools.ts` | OpenCode CLI auto-detection (PATH + desktop app directory) |
| `src/cli/prompt.ts` | Interactive prompts, hidden input |
| `src/cli/commands/start.ts` | Foreground startup, builds shared services, graceful SIGINT/SIGTERM shutdown |
| `src/cli/commands/status.ts` | Requests `/health`, verifies it is Agent Bridge, prints JSON |
| `src/cli/commands/doctor.ts` | Node/Bun, configuration, data directory, workspaces, port, tunnel-client, tunnel key, Git, OpenCode checks |
| `src/cli/commands/workspace.ts` | `workspace add/set/list/remove`; canonicalize paths, presets, default write/agent deny |
| `src/config/paths.ts` | Platform data directory resolution, injectable platform/env/home for testing |
| `src/config/schema.ts` | zod v4 strict schema, v5 defaults, v1/v2/v3/v4 schemas, migration, limits |
| `src/config/index.ts` | Load/migrate/initialize/atomically save configuration, environment variable overrides, URL generation |
| `src/core/health.ts` | `HealthService` snapshots, no sensitive information; appends Agent capabilities when enabled |
| `src/core/workspace/types.ts` | `ResolvedWorkspace`, v5 permissions, MCP summary types |
| `src/core/workspace/workspace-manager.ts` | Canonicalizes at construction; `list()` safe summaries; `require()` revalidates the root on every call |
| `src/core/workspace/path-safety.ts` | Relative-path normalization, blocked/ignored, symlink/junction, realpath containment |
| `src/core/workspace/permissions.ts` | `permissionFor` / `assertPermission`; v5 file/Git/Agent/command/artifact policies |
| `src/approval/types.ts` | Persisted approval record schema, statuses, `apr_<uuid>` ids |
| `src/approval/store.ts` | Atomic file store under `<dataDir>/approvals`, 0600 best effort |
| `src/approval/service.ts` | Create/approve/deny/consume, TTL expiry, paramsHash binding, one-shot use |
| `src/approval/hash.ts` | Stable JSON SHA-256 for approval parameters |
| `src/approval/format.ts` | Local CLI formatting; never used for MCP responses |
| `src/services/filesystem/file-service.ts` | File tree, read, batch read, write/patch (optional `filesystem.write` approval), find, search, stat |
| `src/services/filesystem/change-set.ts` | Ordered write/patch/copy/move/delete preflight/apply, journal, backups, soft delete, rollback/recovery |
| `src/services/filesystem/change-set-policy.ts` | Connects ChangeSet decisions to v5 file permissions and approvals |
| `src/services/filesystem/change-set-types.ts` | ChangeSet input/result/error contracts |
| `src/services/filesystem/change-journal.ts` | `journal.json` validation/atomic write, safe transaction paths, recovery inputs |
| `src/services/filesystem/internal.ts` | Shared walker, line splitting, hashing, binary detection, output budget |
| `src/services/context/context-service.ts` | Bounded AGENTS.md/README/explicit-file context, optional Git/agent/task metadata, cursor pagination |
| `src/services/context/types.ts` | Context input/result types, including the first-page workspace summary |
| `src/services/workspace/workspace-status.ts` | Live root revalidation, availability, v5 permissions, optional task counts |
| `src/services/git/git-service.ts` | Read-only Git status/diff/log/show/branch list, ref/OID validation, repository root validation, Git hardening |
| `src/services/process/run.ts` | Fixed commands/arguments, no shell, timeout and output limits; used only by Git |
| `src/services/process/probe.ts` | `execFile` fixed-command probing for `doctor` |
| `src/mcp/server.ts` | `createBridgeMcpServer` + new `McpServer` per request; registers 23 tools |
| `src/mcp/services.ts` | Shared `BridgeServices` container + `createBridgeServices` |
| `src/mcp/transport.ts` | Pure `node:http`, routing, Host/Origin, token, request body limits, startup ChangeSet recovery, graceful shutdown |
| `src/mcp/tools/workspace.ts` | Workspace tool registration |
| `src/mcp/tools/filesystem.ts` | File tool registration |
| `src/mcp/tools/git.ts` | Git tool registration |
| `src/mcp/tools/agents.ts` | Agent tool registration |
| `src/mcp/tools/schemas.ts` | Base tool input/output schemas, annotations |
| `src/mcp/tools/phase1-schemas.ts` | v0.3.0 schemas: workspace status/context, batch read, ChangeSet |
| `src/mcp/tools/tool-result.ts` | Success/error wrapping, safe error details, absolute-path message fallback |
| `src/mcp/tools/bridge-health.ts` | `bridge_health` schema, annotations, and handler |
| `src/shared/errors.ts` | `BridgeError` / `ConfigError`, error classification, optional safe details |
| `src/shared/logger.ts` | stderr JSON-lines logging |
| `src/shared/redact.ts` | Sensitive key redaction, circular reference/Error/Date/BigInt handling |
| `src/shared/version.ts` | Application name, version, protocol constants, capability list |
| `src/tunnel/detect.ts` | Detects the configured `tunnel-client --version` |
| `src/tunnel/supervisor.ts` | Starts/stops `tunnel-client`, environment injection, status, process-tree termination |
| `src/tunnel/install.ts` | Downloads official releases, SHA-256 verification, ZIP single-file extraction, atomic install |
| `src/services/process/tree.ts` | Windows/POSIX process-tree termination |
| `tests/unit/` | Unit tests for configuration, workspace, paths, files, ChangeSets, approvals, context, Git, processes, health, redaction, doctor, OpenCode adapter, TaskManager, tool probing, lockfile |
| `tests/integration/mcp-http.test.ts` | Real local HTTP, modern/legacy clients, security, token, shutdown, 23-tool listing |
| `tests/integration/phase1-tools.test.ts` | Workspace, file, path-safety, and Git tools over real HTTP |
| `tests/integration/phase1-foundation.test.ts` | v0.3.0 workspace status/context, batch read, ChangeSet/approval, Git refs, build approval over real HTTP |
| `tests/integration/phase2-agent.test.ts` | Agent listing, tasks, status, cancellation, and permission denial over real HTTP |
| `tests/helpers/temp.ts` | Cleans up only prefix-validated temporary directories |
| `tests/helpers/http.ts` | Raw HTTP client with controllable Host/Origin |
| `examples/call-bridge-health.ts` | Calls `bridge_health` using the official MCP client |
| `examples/run-agent-task.ts` | Submits an Agent task and polls status |
| `docs/` | Architecture, configuration, tools, security, OpenCode, tunnel, roadmap |
| `dist/` | `tsc` build output, ignored, do not edit by hand |

## 3. Common Commands

```powershell
bun install
bun run typecheck
bun run lint
bun run test
bun run test:watch
bun run build
bun run check          # typecheck + lint + test
bun run format         # biome format --write .
bun run start          # node dist/index.js start
bun run dev            # bun --watch src/index.ts start
```

Workspace and approval CLI (after global linking, `agb` and `agent-bridge` are equivalent):

```powershell
bun run link
agb setup
agb start          # Bridge + tunnel-client
agb start --local  # Bridge only
agb workspace add "C:\path\to\project" --preset coding
agb workspace set demo --preset review
agb workspace list
agb workspace remove demo
agb approvals list --status pending
agb approvals show apr_<uuid>
agb approvals approve apr_<uuid>
agb approvals deny apr_<uuid>
```

Manual local verification:

```powershell
$env:AGENT_BRIDGE_HOME = "$env:TEMP\agent-bridge-agent-check"
bun src/index.ts init
bun src/index.ts workspace add "C:\path\to\project"
bun src/index.ts workspace list
bun src/index.ts doctor
bun src/index.ts start
# In another terminal, use the same AGENT_BRIDGE_HOME / AGENT_BRIDGE_PORT
bun src/index.ts status
```

Notes:

- Biome only checks files configured in `biome.json` (TS/JSON, etc.), **not Markdown**. Do not use `bun run lint` as documentation validation.
- `bun run check` does not include the build; when changes affect release/runtime artifacts, run `bun run build` as well.
- Tests must actually run. Do not fabricate test passes, tunnel connectivity, or successful ChatGPT calls.
- Current baseline (2026-12-03, v0.3.0): `bun run typecheck`, `bun run lint` (112 files), `bun run test` (33 test files, 354 passing tests), and `bun run build` all pass.
- `bun.lock` must stay on the public `https://registry.npmjs.org/`; the project-root `.npmrc` only pins the registry and contains no credentials. Do not switch back to a corporate registry.
- Use only `tests/helpers/temp.ts` for temporary directories; do not use PowerShell recursive deletion.

## 4. TypeScript / Node Conventions

- ESM; `package.json` is `"type": "module"`.
- `module` / `moduleResolution` are `NodeNext`; relative imports must use the `.js` extension even when the source file is `.ts`.
- `strict`, `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`, `verbatimModuleSyntax` are enabled. Do not use `any` (Biome `noExplicitAny` is an error).
- Use `import type` for type imports.
- Use zod v4 style: `import * as z from "zod/v4"`.
- Use `BridgeError` / `ConfigError` for expected user errors so the CLI prints clean messages; do not use bare `throw new Error` for expected failures.
- `BridgeError.details` is for path-free machine-readable data only (approval ids, hashes, counts). Never put absolute paths, prompts, file content, tokens, or secrets there.
- Use `createLogger` to write stderr JSON lines. Do not `console.log` request content; CLI user output may go to stdout.
- Code formatting is managed by Biome: 2 spaces, double quotes, semicolons, trailing commas, line width 100, LF.
- Do not introduce Express/Hono/Fastify to replace `node:http`.
- Do not introduce `shell: true`, `eval`, string-concatenated commands, or dynamic `require`/`import` of user input.

## 5. Architecture Invariants

- `createBridgeMcpHandler` is a factory; **each HTTP request creates a new `McpServer`**, sharing `WorkspaceManager`, `FileService`, `ChangeSetService`, `ApprovalService`, `GitService`, `ContextService`, `WorkspaceStatusService`, `AgentRegistry`, `TaskManager`, and `HealthService`.
- The application layer remains stateless across connections: file/Git/context calls do not depend on the previous call; Agent tasks are linked by explicit `task_<uuid>`; ChangeSet transactions have explicit journal ids. Do not add per-connection state without a design document.
- The transport layer is pure `node:http` + `toNodeHandler`. Routing only allows:
  - `/mcp`: POST/GET/DELETE handed to the MCP handler
  - `/health`: GET/HEAD JSON; other methods 405
  - Other paths: 404
- Binds `127.0.0.1:8765` by default. Only loopback hosts are allowed: `127.0.0.1`, `localhost`, `::1`, `[::1]`; `0.0.0.0`, LAN IPs, and public domains must be rejected, and environment variables cannot relax this.
- `/mcp` and `/health` **always** perform Host and Origin validation. Non-browser clients without an Origin can pass; a present but invalid Origin returns 403.
- The local token is an **additional** layer: when the token environment variable exists, `/mcp` additionally requires `X-Agent-Bridge-Token`; a valid token cannot bypass Host/Origin.
- Do not relax Host/Origin to "make the tunnel connect". The verified `tunnel-client` v0.0.21 uses the authority of `MCP_SERVER_URL` as the local Host, so the default loopback configuration works.
- Security response headers: `Cache-Control` contains `no-store` (measured value `no-store, no-cache, no-transform`) and `X-Content-Type-Options: nosniff`; do not add CORS headers.
- The request body limit is `max(4 MiB, 2 × security.maxFileBytes)`: 4 MiB by default (4,194,304 bytes); up to 16 MiB when `maxFileBytes=8 MiB`. Do not hardcode the old 1 MiB value again.
- `headersTimeout` 10s, `requestTimeout` 30s, `keepAliveTimeout` 5s, `maxHeadersCount` 100.
- On startup, `startBridgeServer` invokes `changeSetService.recoverPendingChangesets()` and logs only counts/failures. Recovery scans only `<dataDir>/changesets`; it must never recursively delete a workspace.
- Shutdown order: first `taskManager.shutdown()` to cancel running Agents, then `mcpHandler.close()`, then `server.close()` + `closeIdleConnections()`, and `closeAllConnections()` if necessary. `start` force-exits on the second signal.
- Do not introduce a database or persistent task queue; TaskManager is memory-only and reloads no tasks after restart. Approvals and ChangeSet journals are deliberately file-backed local records, not a database or task queue. Session and task persistence remain Phase 2.
- Tunnel child processes may only be started/stopped through `TunnelSupervisor`; do not `spawn` `tunnel-client` directly from other modules.
- Configuration is **v5**; v1/v2/v3/v4 are only migrated in memory. `init`/`setup` write v5; `workspace add/remove` and other config saves write v5. Do not silently accept unknown versions or unknown fields.
- v4 migration must preserve `filesystem.read`/`write` and `git.read`; new file actions default to `deny`, Git stage/commit default to `deny`, and `agent.run` maps to `agent.plan`/`agent.build` using the configured OpenCode mode (`build` becomes `approval`). Do not weaken this mapping.
- Agents must go through `AgentRegistry` / `AgentAdapter`; do not `spawn` OpenCode directly in the MCP handler.
- OpenCode defaults to `mode=plan`; `build` must be explicitly permitted by `agent.build` and may require a local approval. Do not automatically change the default to `build`, and do not pass `--auto`.
- Each `agent_run` may select `mode=plan|build`; TaskManager must check the corresponding `agent.plan`/`agent.build` policy, and `approval` must be satisfied by a local one-shot approval bound to workspace/agent/mode/prompt.
- Agent child processes must use `shell: false`, fixed arguments, and a `cwd` of the canonical workspace root; do not concatenate commands or insert prompts into a shell.
- The Agent environment must remove `AGENT_BRIDGE_*`, `CONTROL_PLANE_API_KEY`, `NODE_OPTIONS`, `NODE_PATH`, `BUN_OPTIONS`, and the actual environment variable name specified by `authTokenEnv` in the configuration; do not add new paths that leak the Bridge token.
- `start` starts `tunnel-client` only when `tunnel.enabled=true`; `--local` does not start it. `tunnel.runtimeKey` may only be passed to `tunnel-client` via the child-process environment and must not be written to logs, health output, or MCP responses.
- `tunnel install` may only download the official GitHub release over HTTPS; it must verify `SHA256SUMS.txt`, extract only the target binary from the ZIP, must not execute other files in the archive, and must not commit the binary to the repository.
- Agent timeouts/cancellation/output overflow must terminate the process tree; do not just `child.kill()` and pretend cleanup is complete.
- Task snapshots must not contain prompts, absolute paths, OpenCode session ids, or pids; output is limited by `agents.opencode.maxOutputBytes`.
- `agent.plan` and `agent.build` default to `deny`; `agent.build=approval` is not a sandbox and must not be described as human confirmation of individual OpenCode tools.
- `WorkspaceManager.require()` must be called before every tool operation to re-run `realpath` and confirm the root has not moved/been replaced.
- All file/Git paths must first go through `resolveWorkspacePath`; do not bypass it and directly `join` user input.
- Single-file writes must use a same-directory temporary file + `fsync` + revalidation + rename; do not change this to direct overwrite.
- Batch write/patch/copy/move/delete changes are allowed **only** through `ChangeSetService`; do not add standalone delete/move/rename tools or direct `unlink` calls in handlers. Direct single-file `file_write`/`file_patch` stay in `FileService` and honor `filesystem.write=approval`. ChangeSets require separate `filesystem.write/copy/move/delete` policies, `expectedHash` where applicable, preflight conflicts, a journal, backups, soft delete to trash, and best-effort rollback.
- Direct `file_write`/`file_patch` must accept `approvalId`, return `APPROVAL_REQUIRED` with `{ approvalId, paramsHash }` when the policy is `approval`, and consume a one-shot approval bound to the exact path/content/hash/edit parameters. ChangeSet must pass its own authorization through (`skipApprovalCheck`) so one ChangeSet approval is not double-consumed by nested single-file writes/patches.
- `file_apply_changes` is **not** a database transaction. Do not claim cross-file atomicity. External processes can race between preflight and apply; rollback/recovery are best effort.
- `file_apply_changes` may move/delete regular files only. Do not add recursive directory delete or directory-tree move semantics without a new design document, permission model, and tests.
- `dryRun` must not write files, create approval records, create journals, or consume approvals.
- Git must use only fixed argument arrays and `runCommand` (`shell: false`); do not add arbitrary command tools.
- `git.stage` and `git.commit` are **reserved permission fields**: no Git write/stage/commit tool exists. Do not implement Git push/force/reset/clean/checkout or network operations.
- `workspace_context` must go through FileService for every read, must not recurse the repository, must enforce `maxContextBytes`/`maxOutputBytes`, must treat content as data, and may include `workspace` (`id`, `name`, `rootLabel`, v5 `permissions`) only on the first page. Do not expose absolute roots.
- `file_read_batch` must enforce the 50-file limit and a total content budget; per-file failures must not abort the whole batch.
- Local approvals are a local CLI/store feature and must never be registered as an MCP tool. Approval ids are bearer secrets.
- Command and artifact permissions are reserved configuration placeholders. Do not add Command, Artifact, Session, Audit, or Event tools until the corresponding phase is designed.

## 6. Security Invariants

- Do not write tokens, API keys, cookies, Authorization headers, private keys into code, logs, prompts, MCP responses, `/health`, approval records, or test snapshots.
- **Exception**: `tunnel.runtimeKey` is a single-user local convenience mode and may exist in plaintext in `config.json`; it must remain 0600 best effort, must not enter logs/health/MCP output, and must not be committed or shared.
- `authTokenEnv` may only be an **environment variable name** (`^[A-Za-z_][A-Za-z0-9_]*$`), not a secret value. The configuration schema rejects invalid values.
- All remote MCP input is untrusted. Do not casually add "debug" shell, arbitrary path-read, Git write, or unrestricted batch tools.
- MCP responses, error messages, and logs must not contain absolute host paths, usernames, or raw OS error text; `tool-result.ts` is only a fallback, and the service layer should still keep error messages path-free.
- `BridgeError.details` may expose only sanitized, path-free fields such as `approvalId`, `paramsHash`, `currentHash`, `transactionId`, counts, limits, and sanitized conflict objects. `tool-result.ts` strips path/token/secret/prompt/content keys, sanitizes nested object arrays (arrays capped at 50, depth limited), and retains safe conflict entries; do not rely on details for file content or unsafe paths.
- `security.allowOutsideWorkspace` can only be `false`; do not add configuration or environment variables that bypass it.
- `.git` is always blocked, even when `security.blockedPaths` is empty. Do not open `.git` for "convenience".
- Symlinks and Windows junctions are always rejected; do not allow them after `realpath`, and do not follow links recursively.
- There is no separate hard-link rejection logic; do not claim that path isolation solves hard links. When making security conclusions, explicitly note the residual risk.
- Permissions are `allow` / `deny` / `approval` for write/copy/move/delete, Git stage/commit, Agent plan/build, command profiles, and artifact upload. `filesystem.read`, `git.read`, and `artifact.read` are **allow/deny only**; there is no read approval flow and the schema rejects read `approval`. `filesystem.write`, `filesystem.copy`, `filesystem.move`, `filesystem.delete`, `agent.plan`, and `agent.build` default to `deny`; `git.stage`, `git.commit`, and `command.*` default to `deny`; `command.arbitrary` must always be `deny`.
- Direct `file_write`/`file_patch` with `filesystem.write=approval` must not execute before approval; do not add any read-approval flow or loosen writes to unconditional overwrite.
- Overwriting an existing file or ChangeSet target must require `expectedHash`; do not relax this to unconditional overwrite for "easy retries".
- Approval records are plaintext JSON under `<dataDir>/approvals` with 0600 best effort. They are **not encrypted**; a same-user process (including an unsandboxed Agent) could read or tamper with them. Approval ids are local bearer secrets: do not log them, put them in URLs, or include them in shared docs.
- Approvals are one-shot and TTL-bound, and are consumed against a stable `paramsHash`. Direct file write/patch approvals bind exact file parameters; a ChangeSet approval binds the whole ordered set; Agent approvals bind workspace/agent/mode/prompt. Do not add "approve once, allow forever" semantics or reuse after expiry.
- ChangeSet delete is a soft delete to `<dataDir>/trash/<transactionId>/...`; the file remains recoverable on disk and may contain sensitive content. Do not describe it as secure erasure.
- ChangeSet rollback and startup recovery are best effort. If rollback fails, return `ROLLBACK_FAILED`, keep the journal, and report it; do not claim that failed multi-file changes are always fully reverted.
- Agent output is not trusted content: only return final text and tool names; do not return tool arguments/output, session ids, pids, or prompts. Workspace root replacement must not be treated as DLP.
- Do not log Agent prompts, model output, tool arguments, approval ids, or full sessions; logs only record metadata such as task id/status/byte counts.
- `task_<uuid>` is a bearer token; do not write it into logs, URLs, or shared documents. Tasks exist only in memory.
- Git is read-only: do not execute push/pull/fetch/reset/clean/checkout/stage/commit; do not enable network operations. `git.stage`/`git.commit` are reserved and unimplemented.
- Git refs must be validated and resolved to object ids before use. Reject leading `-`, `..`, control characters, overlong refs, and invalid OIDs. For `git_show`, reject `:` in any path segment to avoid Git object-spec ambiguity.
- The Git environment must be sanitized; do not inherit `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_CONFIG_*`, `GIT_EXTERNAL_DIFF`, etc.
- Git commands must include `--literal-pathspecs`, `--no-ext-diff`, `--no-textconv`, `--ignore-submodules=all`, and an empty attribute source; do not remove this hardening to "fix" attribute/line-ending differences.
- Git commands must pass `-c safe.directory=<canonical workspace root>` for the registered root; do not widen it to `*` or read global Git config.
- Do not use `shell: true`, `eval`, string-concatenated commands, or dynamic `require`/`import` of user input.
- Do not log request bodies, request headers, tokens, or raw HTTP; `tunnel-client`'s raw HTTP log (`--log.http-raw-unsafe`) may contain PII/secrets and must stay off.
- Do not commit `tunnel-client.exe`, `cloudflared.exe`, `.env`, `.npmrc` containing credentials, certificates, private keys, or any real credentials. The project-root `.npmrc` may only pin the public registry and must not contain a token. `.gitignore` covers common items, but manual inspection is still required.
- Do not claim "completely secure". Host/Origin are not authentication, the token is a shared secret; there is no TLS, multi-user isolation, auditing, approval UI, or OS sandbox.
- Using the Tunnel means MCP payloads (file contents, context, search results, Git diffs, written content, ChangeSet plans, Agent prompts/output) pass through OpenAI; when the Agent is enabled, they are also sent to the model provider. Documentation describing the data path must state this clearly and must not say "data never leaves the machine".
- OpenCode `build` auto-approves file and shell tools; documentation and code must not describe it as read-only or "requires human confirmation" for each tool.

## 7. Test Requirements

- Behavior changes must have tests; security-related behavior must have regression tests.
- Integration tests use real local HTTP and port 0, and do not depend on external networks or the real OpenAI service.
- Cover:
  - Both modern and legacy MCP clients can `tools/list` / `tools/call`
  - 23 tool names, `bridge_health` schema/annotations, Agent tool annotations
  - Wrong Host and wrong Origin return 403
  - Missing token 401, wrong token 401, correct token succeeds
  - Correct token + invalid Host/Origin still 403
  - `/health` 200 and no token required; non-GET/HEAD 405
  - Unknown path 404; connections fail after graceful shutdown
  - Path traversal, absolute/drive/UNC, `.git`, blocked paths, symlink/junction, read-only workspace
  - File read/write/patch hashes, atomic writes, CRLF line-ending preservation, binary/size/output truncation
  - `file_read_batch` 50-file limit, per-file errors, total budget, truncation
  - ChangeSet dry-run side effects, ordered apply, duplicate/path conflicts, expected hashes, byte limits, journal, backups, trash, rollback, recovery, no recursive directory delete
  - Approval create/approve/deny/consume, one-shot semantics, TTL expiry, paramsHash mismatch, missing/corrupt records, approvals disabled, CLI formatting, approval id not logged
  - Direct `file_write`/`file_patch` approval (`APPROVAL_REQUIRED`, approve, retry, one-shot), ChangeSet single-approval/no double-consume, read `approval` rejected by config
  - `workspace_status` live revalidation, unavailable reporting, v5 permissions, task counts
  - `workspace_context` root/target AGENTS.md, README, explicit files, per-file errors, Git status, agent/task metadata, budget/cursor, first-page `workspace` summary, no absolute paths, no full traversal
  - Git status/diff/log/show/branch list, from/to refs, ref validation, `git_show` colon rejection, cursor pagination, repository root validation, subdirectory rejection, clean filter not executing, malicious `GIT_*` environment variables, output limits
  - Agent permissions for plan/build, approval flow, per-run mode, listing, submission, polling, cancellation, concurrency limits, timeout, output limits, process-tree termination, environment scrubbing, path redaction, prompt not returned
  - OpenCode JSON event parsing, provider errors, missing command, `plan`/`build` arguments, per-run mode, `--auto` absent
  - Workspace preset mapping, `--preset` conflicts with `--write/--agent`, `workspace set`, `--write` grants write+copy, `--agent` grants plan only
  - Non-interactive `setup` v5 writes, approvals defaults, tunnel key/command, duplicate path updates, build protection
  - OpenCode auto-detection: PATH, Windows `.cmd` skipped, desktop app version directory; setup always downloads tunnel-client
  - tunnel-client download: SHA-256 verification, ZIP extraction, bad checksum, missing binary, unsupported platform
  - `TunnelSupervisor` start/stop, environment injection, token header, missing command, abnormal exit, health status
  - Configuration v5 migration (v1/v2/v3/v4 → v5), `runtimeKey` not in health output, reserved command/artifact fields, strict unknown fields
- Do not use `.skip`, loosen assertions, or fabricate output to "make tests pass". If a test cannot run, clearly report why.
- Before committing, at minimum run:

```powershell
bun run typecheck
bun run lint
bun run test
bun run build
```

If the CLI was changed, additionally use a temporary `AGENT_BRIDGE_HOME` to manually execute `init`/`workspace add`/`workspace list`/`approvals list`/`doctor`/`start`/`status` (`start` needs a brief start followed by a stop). Do not delete user workspaces.

## 8. Phase Discipline

- Phase 1 v0.3.0 is complete: workspaces/files/read-only Git, workspace status/context, batch reads, ChangeSets, local approvals, Git ref reads, and the OpenCode adapter/task slice are implemented. Do not implement Phase 2-4 features ahead of time.
- Phase 2 next scope is persistence/session/command work: task and session persistence (SQLite), task event streams, command profiles, auditing, and stronger approval UX. Shared Task/Session persistence and Command tools are **not implemented**.
- Phase 3 is artifact work: artifact read/upload tools and policy enforcement. `artifact.read`/`artifact.upload` config fields are placeholders only; **no artifact tools exist**.
- Phase 4 is governance/sandbox work: approval UI, multi-user/TLS, OS sandbox, policy administration, and productization. None of these exist.
- Before each new phase begins, define: goals, non-goals, threat model updates, acceptance criteria, migration/compatibility strategy, and documentation update plan.
- A new phase must not break the behavior of already released configuration versions; configuration structure changes require a version number and migration logic. Older versions are only migrated in memory; do not silently rewrite user files.
- At the end of each phase, run typecheck/lint/test/build, update README, related docs, and the roadmap, and distinguish "implemented and verified", "documented but unverified", and "future plans".
- Do not pretend functionality exists with placeholder tools, empty schemas, or untested configuration fields.
- v0.3.0 already has config v5, local approvals, 23 tools, and the OpenCode adapter; do not document Command, Artifact, Session, Audit, Event dispatcher, task persistence, Git write, or multiple Agents as implemented.

## 9. Documentation Discipline

- Documentation uses English; code/APIs/commands/fields use English.
- Documentation must match the implementation. Do not invent CLI arguments, configuration fields, tool schemas, environment variables, or test results.
- Clearly mark verification status:
  - ✅ Implemented and tested locally
  - ⚠️ Documented but unverified/partially verified
  - ❌ Unverified
  - Future phases must explicitly say "not implemented"
- Tunnel-related facts must include version and date, for example `tunnel-client v0.0.21`; do not assume the latest version behaves the same.
- OpenCode-related facts must include the version, for example `opencode-cli 2.4.4`; do not assume CLI JSON events/arguments remain unchanged after upgrades.
- When updating documentation, prefer the corresponding topic document; README should only keep the entry point and key status, avoiding large duplicated sections.
- Do not put real tokens, runtime keys, approval ids, internal registry URLs, or user environment paths in documentation, examples, or commands.
- `bun.lock` must use the public `registry.npmjs.org`; do not commit corporate registry URLs or registry tokens.
- Do not claim that online Tunnel, ChatGPT discovery/invocation, or macOS/Linux runtime has been verified unless it was actually executed and evidence recorded.
- Do not claim that OpenCode `build` full tasks, approval UI, or sandboxing have been verified; only document what was actually executed.
- Do not claim that local file-backed approvals are encrypted, tamper-proof, or an audit system.

## 10. Pre-Commit Checklist

- [ ] Only changed files within the current phase's allowed scope
- [ ] `bun run typecheck` passes
- [ ] `bun run lint` passes (does not include Markdown)
- [ ] `bun run test` passes, and new behavior has tests
- [ ] `bun run build` passes (if runtime code is involved)
- [ ] No secrets, real credentials, approval ids, internal registry URLs, or user absolute paths introduced
- [ ] `bun.lock` still uses only the public `registry.npmjs.org`
- [ ] Documentation matches the actual CLI/configuration/tools (currently 23 tools, configuration v5)
- [ ] Verification status is not exaggerated; unverified items are clearly marked
- [ ] Approval/ChangeSet docs state the local plaintext store, best-effort rollback, soft delete/trash, and residual TOCTOU risks
- [ ] No recursive/destructive delete commands were used, and temporary file cleanup follows section 0
