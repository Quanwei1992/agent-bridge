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

Agent Bridge is a local-first MCP bridge service. The current release is **v0.8.1**, a Desktop Handoff project-identity patch on **v0.8.0**. It completes the **Phase 1 foundation** (workspaces, files, read-only Git, workspace context/status, bounded batches, explicit ChangeSets, local approvals, Git ref reads), the **first Phase 2 slice** (durable file-backed tasks and Bridge-managed agent sessions), a **partial Desktop Handoff** slice, a **limited local Web UI** slice (approvals, monitoring, workspace admin, and first-run Setup), an optional **Windows tray** companion, and a **per-user Windows installer** with bundled Node/tunnel-client:

- Local Streamable HTTP MCP service (`/mcp`) and health endpoint (`/health`)
- Local Web UI (served by `start` by default; `--no-ui` disables): `/ui` static React build and `/api/rpc` JSON endpoint on the same loopback server, with a per-start UI token; approvals, monitoring, live workspace registration/permission admin, and Setup for Tunnel/Workspace/Agent/Desktop
- Optional **Windows tray** (`desktop/windows-tray`, C# WinForms/.NET Framework 4.8): supervises `start --ui --control-stdio --keep-running-on-tunnel-failure`, opens the existing local UI, shows `/health`/tunnel state, and can start at login; adds no MCP tools or configuration fields
- **Windows installer** (`installer/`): per-user Inno Setup package with Node 22, the official tunnel-client, and its `cloudflared` companion; desktop shortcut; data-preserving uninstall; unsigned, no auto-update/service. The build must verify Node/tunnel-client SHA-256 and include their upstream license files; do not silently omit a missing license or companion.
- Configuration **v6**: `agents.opencode.desktop`, workspace `desktop` permissions, `agents`, `workspaces`, `security`, `approvals`, `tunnel.runtimeKey`/`command`; v1–v5 files migrate to v6 **in memory**
- WorkspaceManager, canonical root revalidation, and `allow` / `deny` / `approval` permissions (reads are allow/deny only)
- Workspace CLI: `workspace add`, `workspace set`, `workspace list`, `workspace remove`; `--preset` / `--write` / `--agent`
- Local approval CLI: `approvals list|show|approve|deny`; the optional UI can approve/deny the same records
- `setup` first-run wizard; `start` starts Bridge + `tunnel-client`; `start --local` starts only Bridge; the local Web UI is on by default (`--no-ui` disables)
- Path safety, blocked/ignored paths, symlink/junction rejection, `.git` always blocked
- 5 workspace tools, 8 file tools, 5 read-only Git tools, 4 Agent tools, 4 task tools, and `bridge_health`; 6 session tools are registered only when `agents.opencode.enabled=true`
- **27 MCP tools by default; 33 when the OpenCode Agent or Desktop Handoff is enabled; 39 when both are enabled**
- `AgentAdapter` / registry / OpenCode adapter / file-backed TaskStore + TaskManager / SessionService
- Task data lives under `<dataDir>/tasks/<taskId>/{meta.json,events.ndjson,result.json}`; session data lives under `<dataDir>/sessions/<sessionId>.json`. There is **no SQLite** and no task database.
- FIFO task queue bounded by global `agents.opencode.maxConcurrent`; task statuses are `queued`, `running`, `awaiting_approval`, `cancelling`, `succeeded`, `failed`, `cancelled`, `timed_out`, and `interrupted`
- Multi-file/destructive file changes only through `ChangeSetService` with explicit permissions, preflight, approvals, a journal, backups, soft delete, and best-effort rollback/recovery; single-file `file_write`/`file_patch` remain separate tools
- Real local HTTP integration tests, path safety tests, Git hardening tests, ChangeSet/approval tests, Agent process tests, task/session persistence tests, live-reload/Setup tests, and documentation

The current release **still does not include**: Command profiles/process tools, SQLite or another task database, audit logs, event dispatchers/streams, a complete approval UI with attribution/signing, artifact read/upload tools, Git stage/commit/write tools, TLS, multi-user isolation, multiple Agents, or Agent OS sandboxing. The v0.8.0 UI is a limited local slice: approvals, monitoring, workspace registration/permission administration, and Setup for Tunnel/Agent/Desktop; server/security/approvals/logging editing remains out of scope. The Windows tray is an optional supervisor and the installer is unsigned; neither adds governance features. `task_retry` is not an MCP tool; agent prompts are not persisted, so agent tasks are not retryable. Session resume/attach/abort tools do not exist. Do not implement the remaining Phase 2-4 features ahead of time. Phase plans and acceptance criteria are in [`docs/roadmap.md`](docs/roadmap.md).

**Key facts**: OpenCode `plan` is read-only by default; `build` auto-approves file and shell tools under non-interactive `run` (verified with `opencode-cli 2.4.4`), which is equivalent to local code execution. `build` requires an explicit `agent.build` policy and, when the policy is `approval`, a local approval. OpenCode still runs with the current user's permissions and is not a sandbox. The Web UI token is a per-start bearer secret and a local setup/config-admin credential (workspace plus Tunnel/Agent/Desktop setup), not multi-user authentication/authorization; it must never be logged, persisted, or exposed through the Tunnel. The windows installer/tray must not persist or log the UI token; the tray keeps it only in memory and opens the default browser. The tunnel runtime key is write-only in the UI, stored plaintext in `config.json`, and must never be returned by `setup.status`, `/health`, logs, or MCP responses.

Task prompts are memory-only and are never written to the task store, task snapshots, task logs, or session records. Task output, results, and logs are persisted and can contain model output and prompt fragments. Bridge session ids are public `ags_<uuid>` handles; the native OpenCode id `ses_<uuid>` is persisted internally but never returned in summaries, info, messages, or task snapshots. A session allows one active queued/running/awaiting/cancelling task at a time. On restart, active tasks become `interrupted` (with `TASK_INTERRUPTED`) and are never retried automatically; sessions reconcile to `active`/`recovery_failed` without auto-resume. No disk pruning/retention is implemented for `<dataDir>/tasks` or `<dataDir>/sessions`; `maxTasks`/retention only evict in-memory task records. Managed sessions invoke OpenCode with `--session <native id>` (no `--archived`); one-off `agent_run` tasks still use `--archived`. Real OpenCode native `--session` resume is **not verified**.

## 2. Repository Map

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | Node entry point, calls `runCli` |
| `src/cli/index.ts` | commander program, command registration, unified error exit |
| `src/cli/commands/init.ts` | Creates v6 configuration; `--force` overwrites |
| `src/cli/commands/setup.ts` | First-run/non-interactive wizard; tunnel, workspace, agent configuration |
| `src/cli/commands/tunnel.ts` | `tunnel install` downloads/verifies the official tunnel-client |
| `src/cli/commands/approvals.ts` | `approvals list/show/approve/deny`; local file-backed approval records |
| `src/cli/presets.ts` | readonly/review/write/coding v6 permission presets |
| `src/cli/detect-tools.ts` | OpenCode CLI auto-detection (PATH + desktop app directory) |
| `src/cli/prompt.ts` | Interactive prompts, hidden input |
| `src/cli/commands/start.ts` | Foreground startup, builds shared services, UI on by default (`--no-ui` disables), `--control-stdio`, graceful SIGINT/SIGTERM/control shutdown |
| `src/cli/control-stdio.ts` | Line-based tray handshake (`AGENT_BRIDGE_READY`) and `shutdown`/EOF control channel |
| `src/cli/commands/status.ts` | Requests `/health`, verifies it is Agent Bridge, prints JSON |
| `src/cli/commands/doctor.ts` | Node/Bun, configuration, data directory, workspaces, port, tunnel-client, tunnel key, Git, OpenCode checks |
| `src/cli/commands/workspace.ts` | `workspace add/set/list/remove`; canonicalize paths, presets, default write/agent deny |
| `src/config/paths.ts` | Platform data directory resolution, injectable platform/env/home for testing |
| `src/config/schema.ts` | zod v4 strict schema, v6 defaults, v1–v5 schemas, migration, limits |
| `src/config/index.ts` | Load/migrate/initialize/atomically save configuration, environment variable overrides, URL generation |
| `src/core/health.ts` | `HealthService` snapshots, no sensitive information; base capabilities include `task.store`/`task.logs`; appends Agent/session capabilities when enabled |
| `src/core/workspace/types.ts` | `ResolvedWorkspace`, v6 permissions, MCP summary types |
| `src/core/workspace/workspace-manager.ts` | Canonicalizes at construction; `list()` safe summaries; `require()` revalidates the root on every call |
| `src/core/workspace/path-safety.ts` | Relative-path normalization, blocked/ignored, symlink/junction, realpath containment |
| `src/core/workspace/permissions.ts` | `permissionFor` / `assertPermission`; v6 file/Git/Agent/desktop/command/artifact policies |
| `src/approval/types.ts` | Persisted approval record schema, statuses, `apr_<uuid>` ids |
| `src/approval/store.ts` | Atomic file store under `<dataDir>/approvals`, 0600 best effort |
| `src/approval/service.ts` | Create/approve/deny/consume, TTL expiry, paramsHash binding, one-shot use |
| `src/approval/hash.ts` | Stable JSON SHA-256 for approval parameters |
| `src/approval/format.ts` | Local CLI formatting; never used for MCP responses |
| `src/tasks/store-types.ts` | Task statuses/types, bounded log/result schemas, MCP-safe snapshot contract |
| `src/tasks/store.ts` | File-backed TaskStore (`<dataDir>/tasks`), ordered events, atomic metadata/result writes, recovery, symlink checks; plus in-memory store |
| `src/agents/task-manager.ts` | FIFO queue, idempotency, task lifecycle, logs/results/list pagination, cancellation, recovery, Agent approval binding |
| `src/sessions/types.ts` | Session ids/statuses/modes, persisted record schema, public summary/message types |
| `src/sessions/store.ts` | Atomic per-session JSON store under `<dataDir>/sessions`; skips corrupt records without deleting them |
| `src/sessions/service.ts` | Create/list/info/prompt/messages/close, one-active-task serialization, native-id mapping, restart reconciliation |
| `src/desktop` | OpenCode Desktop discovery/client, native session adapter, deep-link launcher, handoff metadata store and service |
| `src/services/filesystem/file-service.ts` | File tree, read, batch read, write/patch (optional `filesystem.write` approval), find, search, stat |
| `src/services/filesystem/change-set.ts` | Ordered write/patch/copy/move/delete preflight/apply, journal, backups, soft delete, rollback/recovery |
| `src/services/filesystem/change-set-policy.ts` | Connects ChangeSet decisions to v5 file permissions and approvals |
| `src/services/filesystem/change-set-types.ts` | ChangeSet input/result/error contracts |
| `src/services/filesystem/change-journal.ts` | `journal.json` validation/atomic write, safe transaction paths, recovery inputs |
| `src/services/filesystem/internal.ts` | Shared walker, line splitting, hashing, binary detection, output budget |
| `src/services/context/context-service.ts` | Bounded AGENTS.md/README/explicit-file context, optional Git/agent/task metadata, cursor pagination |
| `src/services/context/types.ts` | Context input/result types, including the first-page workspace summary |
| `src/services/workspace/workspace-status.ts` | Live root revalidation, availability, v5 permissions, optional task counts |
| `src/services/workspace/workspace-admin.ts` | Local UI workspace config admin: read/persist v6 config, canonicalize paths, validate permissions, live `WorkspaceManager.applyConfig`, delete/path busy guards |
| `src/services/config/config-store.ts` | Serialized v6 config read/write/update used by workspace/setup admin |
| `src/services/setup/setup-admin.ts` | UI Setup status/apply: redacted config state, write-only tunnel key, active-task guard, live runtime apply callback |
| `src/tunnel/resolve.ts` | Resolve default `tunnel-client` to bundled/data-dir/PATH |
| `src/tunnel/manager.ts` | Live tunnel-client start/stop/apply; failed tunnel does not stop the local server |
| `installer/` | Inno Setup script, build script, `agb.cmd`; bundles Node 22 and official tunnel-client |
| `.github/workflows/installer.yml` | GitHub Actions Windows installer build: manual dispatch, `v*` tag release, checksum artifact |
| `src/services/git/git-service.ts` | Read-only Git status/diff/log/show/branch list, ref/OID validation, repository root validation, Git hardening |
| `src/services/process/run.ts` | Fixed commands/arguments, no shell, timeout and output limits; used only by Git |
| `src/services/process/probe.ts` | `execFile` fixed-command probing for `doctor` |
| `src/mcp/server.ts` | `createBridgeMcpServer` + new `McpServer` per request; registers 27 tools, 33 with Agent/Desktop, or 39 with both |
| `src/mcp/services.ts` | Shared `BridgeServices` container + `createBridgeServices`; constructs optional SessionService/DesktopHandoffService |
| `src/mcp/transport.ts` | Pure `node:http`, routing, Host/Origin, token, request body limits, startup ChangeSet/task/session recovery, optional UI routes, graceful shutdown |
| `src/ui` | Local UI routes: per-start token, static `dist/web` serving, CSP/browser headers, `POST /api/rpc` dispatch, ID-free logging |
| `web` | Vite + React client source; builds to `dist/web`; no external runtime assets |
| `desktop/windows-tray` | Optional Windows-only C# WinForms tray supervisor (.NET Framework 4.8), control parsing, Job Object, tray settings, C# tests |
| `src/mcp/tools/workspace.ts` | Workspace tool registration |
| `src/mcp/tools/filesystem.ts` | File tool registration |
| `src/mcp/tools/git.ts` | Git tool registration |
| `src/mcp/tools/agents.ts` | Agent tool registration |
| `src/mcp/tools/tasks.ts` | `task_list` / `task_logs` / `task_result` / `task_cancel` registration |
| `src/mcp/tools/sessions.ts` | Six `agent_session_*` tools; registered only when the Agent/session service is enabled |
| `src/mcp/tools/desktop-handoff.ts` | Six `agent_native_session_*`/`agent_desktop_status` tools; registered only when Desktop Handoff is enabled |
| `src/mcp/tools/schemas.ts` | Base tool input/output schemas, annotations |
| `src/mcp/tools/phase1-schemas.ts` | v0.3.0 schemas: workspace status/context, batch read, ChangeSet |
| `src/mcp/tools/phase2-schemas.ts` | v0.4.0 task/session schemas and pagination limits |
| `src/mcp/tools/tool-result.ts` | Success/error wrapping, safe error details, absolute-path message fallback |
| `src/mcp/tools/bridge-health.ts` | `bridge_health` schema, annotations, and handler |
| `src/shared/errors.ts` | `BridgeError` / `ConfigError`, error classification, optional safe details |
| `src/shared/logger.ts` | stderr JSON-lines logging |
| `src/shared/redact.ts` | Sensitive key redaction, circular reference/Error/Date/BigInt handling |
| `src/shared/version.ts` | Application name, version, protocol constants, capability list |
| `src/tunnel/detect.ts` | Detects the configured `tunnel-client --version` |
| `src/tunnel/supervisor.ts` | Starts/stops `tunnel-client`, environment injection, status, process-tree termination |
| `src/tunnel/install.ts` | Downloads official releases, SHA-256 verification, ZIP extraction (tunnel-client + Windows cloudflared), atomic install |
| `src/services/process/tree.ts` | Windows/POSIX process-tree termination |
| `tests/unit/` | Unit tests for configuration, workspace, paths, files, ChangeSets, approvals, context, Git, processes, health, redaction, doctor, OpenCode adapter, TaskManager, TaskStore, SessionService/Store, UI token, tool probing, lockfile |
| `tests/integration/mcp-http.test.ts` | Real local HTTP, modern/legacy clients, security, token, shutdown, 27-tool default listing |
| `tests/integration/phase1-tools.test.ts` | Workspace, file, path-safety, and Git tools over real HTTP |
| `tests/integration/phase1-foundation.test.ts` | v0.3.0 workspace status/context, batch read, ChangeSet/approval, Git refs, build approval over real HTTP |
| `tests/integration/phase2-agent.test.ts` | Agent listing, tasks, status, cancellation, and permission denial over real HTTP |
| `tests/integration/phase2-session.test.ts` | Session create/prompt/messages/close, busy rejection, and task/session persistence across restart over real HTTP |
| `tests/integration/ui-http.test.ts` | Local UI static assets, token/Host/Origin, approval approve/deny, workspace CRUD/live permissions/reload, read-only pages, disabled UI/approvals over real HTTP |
| `tests/helpers/temp.ts` | Cleans up only prefix-validated temporary directories |
| `tests/helpers/http.ts` | Raw HTTP client with controllable Host/Origin |
| `examples/call-bridge-health.ts` | Calls `bridge_health` using the official MCP client |
| `examples/run-agent-task.ts` | Submits an Agent task and polls status |
| `docs/` | Architecture, configuration, tools, security, OpenCode, tunnel, Web UI, Windows tray, roadmap |
| `dist/` | `tsc` build output, ignored, do not edit by hand |

## 3. Common Commands

```powershell
bun install
bun run typecheck
bun run lint
bun run test
bun run test:watch
bun run build          # tsc + Vite build (dist/web)
bun run build:server   # tsc only
bun run build:web      # Vite only
bun run check          # typecheck + lint + test
bun run format         # biome format --write .
bun run start          # node dist/index.js start
bun run dev            # bun --watch src/index.ts start (no UI)
bun run dev:ui         # bun --watch src/index.ts start --ui (needs dist/web)
bun run dev:web        # Vite build --watch into dist/web
bun run tray:build     # dotnet build desktop/windows-tray (net48; needs .NET SDK)
bun run tray:test      # dotnet test desktop/windows-tray/tests (net48)
bun run installer      # Inno Setup package (requires ISCC + runtime downloads or -NodeExePath/-TunnelClientExePath)
```

Workspace and approval CLI (after global linking, `agb` and `agent-bridge` are equivalent):

```powershell
bun run link
agb setup
agb start                # Bridge + tunnel-client
agb start --local        # Bridge only
agb start --local --ui   # Bridge + local Web UI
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
bun src/index.ts start --local --ui
# In another terminal, use the same AGENT_BRIDGE_HOME / AGENT_BRIDGE_PORT
bun src/index.ts status
```

The UI URL is printed by `start`; open it in a browser, confirm the approval page and token gate, then stop the process with Ctrl+C.

Optional Windows tray verification:

```powershell
bun run build
bun run tray:build
# Use a temporary AGENT_BRIDGE_HOME/AGENT_BRIDGE_PORT and AGENT_BRIDGE_TRAY_HOME
# to avoid touching a user's normal settings; then start the tray exe and check /health.
desktop\windows-tray\bin\Release\net48\AgentBridgeTray.exe
```

The tray opens the UI in the default browser. Verify Open UI, Stop, Restart, Start at login, and Exit manually; do not claim the WinForms menu is automated when only the process-level smoke was run.

Notes:

- Biome only checks files configured in `biome.json` (TS/JSON, etc.), **not Markdown**. Do not use `bun run lint` as documentation validation.
- `bun run check` does not include the build; when changes affect release/runtime artifacts, run `bun run build` as well.
- Tests must actually run. Do not fabricate test passes, tunnel connectivity, or successful ChatGPT calls.
- Current baseline (2026-12-07, v0.8.1): `bun run typecheck`, `bun run lint` (187 files), `bun run test` (56 test files, 505 passing tests), and `bun run build` all pass. The Windows tray builds with 0 warnings/0 errors and passes 24/24 C# tests. The per-user installer was built locally with Inno Setup 6.7.4 and silently installed to a temporary directory; the installed payload returned `/health` 200 and `/ui` 200 and shut down cleanly. The tray menu, clean-VM install, desktop-shortcut/first-run browser smoke, and uninstall data-preservation remain manual-only.
- `bun.lock` must stay on the public `https://registry.npmjs.org/`; the project-root `.npmrc` only pins the registry and contains no credentials. Do not switch back to a corporate registry.
- Use only `tests/helpers/temp.ts` for temporary directories; do not use PowerShell recursive deletion.

## 4. TypeScript / Node Conventions

- ESM; `package.json` is `"type": "module"`.
- Server code uses `NodeNext`; relative imports must use the `.js` extension even when the source file is `.ts`.
- `web/` uses a separate `Bundler` tsconfig, `react-jsx`, DOM libs, and `allowImportingTsExtensions`; it imports shared `src/ui/contracts.ts` with a type-only/runtime `.ts` specifier. Do not import Node-only modules into `web/`.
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

- `createBridgeMcpHandler` is a factory; **each HTTP request creates a new `McpServer`**, sharing `WorkspaceManager`, `FileService`, `ChangeSetService`, `ApprovalService`, `GitService`, `ContextService`, `WorkspaceStatusService`, `AgentRegistry`, `TaskManager`, optional `SessionService`, and `HealthService`.
- The application layer remains stateless across connections: file/Git/context calls do not depend on the previous call; Agent tasks are linked by explicit `task_<uuid>`; Bridge sessions by explicit `ags_<uuid>`; ChangeSet transactions have explicit journal ids. Do not add per-connection state without a design document.
- The transport layer is pure `node:http` + `toNodeHandler`. Routing only allows:
  - `/mcp`: POST/GET/DELETE handed to the MCP handler
  - `/health`: GET/HEAD JSON; other methods 405
  - `/ui`, `/ui/*`, `/api/rpc`, `/api/*` when the UI is enabled (default; `--no-ui` disables); otherwise 404
  - Other paths: 404
- Binds `127.0.0.1:8765` by default. Only loopback hosts are allowed: `127.0.0.1`, `localhost`, `::1`, `[::1]`; `0.0.0.0`, LAN IPs, and public domains must be rejected, and environment variables cannot relax this.
- `/mcp`, `/health`, `/ui`, and `/api` **always** perform Host and Origin validation. Non-browser clients without an Origin can pass; a present but invalid Origin returns 403.
- The local token is an **additional** layer: when the token environment variable exists, `/mcp` additionally requires `X-Agent-Bridge-Token`; a valid token cannot bypass Host/Origin.
- Do not relax Host/Origin to "make the tunnel connect". The verified `tunnel-client` v0.0.21 uses the authority of `MCP_SERVER_URL` as the local Host, so the default loopback configuration works.
- Security response headers: `Cache-Control` contains `no-store` (measured value `no-store, no-cache, no-transform`) and `X-Content-Type-Options: nosniff`; do not add CORS headers.
- The MCP request body limit is `max(4 MiB, 2 × security.maxFileBytes)`: 4 MiB by default (4,194,304 bytes); up to 16 MiB when `maxFileBytes=8 MiB`. Do not hardcode the old 1 MiB value again. The UI RPC body limit is 64 KiB and accepts only `POST` + `application/json`.
- `headersTimeout` 10s, `requestTimeout` 30s, `keepAliveTimeout` 5s, `maxHeadersCount` 100.
- On startup, `startBridgeServer` invokes `changeSetService.recoverPendingChangesets()`, then `taskManager.initialize()`, then `sessionService.initialize()` when the Agent is enabled; it logs only counts/failures and continues startup on failure. ChangeSet recovery scans only `<dataDir>/changesets`; task recovery scans only `<dataDir>/tasks`; session recovery reads only `<dataDir>/sessions`. Recovery must never recursively delete a workspace. Active tasks become `interrupted`; session reconciliation never auto-resumes work.
- Shutdown order: first `taskManager.shutdown()` to cancel running Agents, then `mcpHandler.close()`, then `server.close()` + `closeIdleConnections()`, and `closeAllConnections()` if necessary. `start` force-exits on the second signal.
- `--control-stdio` is opt-in and only changes process I/O: stdout carries one `AGENT_BRIDGE_READY` line, stdin accepts `shutdown`, and stdin EOF triggers the same cleanup. Normal `start` output is unchanged. Never log or persist the ready line because it contains the UI token.
- The Windows tray may supervise only the `agent-bridge start --ui --control-stdio` child; it must not start `tunnel-client` or OpenCode directly. Keep the child in a Job Object with `KILL_ON_JOB_CLOSE`; try graceful `shutdown` before terminating the tree. The tray must not attach to or claim ownership of a manually started Bridge.
- Do not introduce SQLite or another database. Task/session persistence is deliberately file-backed: `<dataDir>/tasks/<taskId>/{meta.json,events.ndjson,result.json}` and `<dataDir>/sessions/<sessionId>.json`. Task/session data is not a configuration field. There is no disk pruning/retention; `maxTasks`/retention only evict in-memory records, and no recursive cleanup is allowed. Approvals and ChangeSet journals remain separate file-backed local records.
- The task queue is FIFO. `agents.opencode.maxConcurrent` is a global concurrency bound; submissions above it wait as `queued` rather than failing with `AGENT_BUSY`. `AGENT_BUSY` is reserved for the in-memory `maxTasks` limit with nothing removable. `agent_run` supports an optional idempotency key; a replay with the same key and request hash returns the existing task, while a different request returns `IDEMPOTENCY_CONFLICT`.
- Task statuses are `queued`, `running`, `awaiting_approval`, `cancelling`, `succeeded`, `failed`, `cancelled`, `timed_out`, and `interrupted`. Agent approvals are resolved synchronously before queueing; the current Agent path does not leave tasks in `awaiting_approval`. `task_retry` is not an MCP tool; because prompts are not persisted, agent tasks return `TASK_NOT_RETRYABLE`.
- Prompt text is memory-only (held for queued/running execution) and must not be persisted in task metadata, events, results, session records, logs, or snapshots. Task output, results, and log text are persisted and may contain model output, file content, or prompt fragments; treat them as sensitive. Task snapshots never contain prompts, native session ids, pids, or absolute paths. Log text is capped at 16 KiB per event.
- A Bridge session maps public `ags_<uuid>` to an internal native `ses_<uuid>`. The native id may be persisted but must never be returned by summaries, info, messages, task snapshots, logs, or errors. Session modes are fixed at creation (`plan`/`build`); a session allows one active queued/running/awaiting/cancelling task at a time; close requires an idle session (`SESSION_BUSY` otherwise). Session messages are Bridge task summaries, not a native transcript. Do not add session resume/attach/abort tools without a design document and real OpenCode verification.
- Tunnel child processes may only be started/stopped through `TunnelSupervisor`; do not `spawn` `tunnel-client` directly from other modules.
- Configuration is **v6**; v1–v5 are only migrated in memory. `init`/`setup` write v6; `workspace add/remove` and other config saves write v6. Do not silently accept unknown versions or unknown fields.
- v4 migration must preserve `filesystem.read`/`write` and `git.read`; new file actions default to `deny`, Git stage/commit default to `deny`, and `agent.run` maps to `agent.plan`/`agent.build` using the configured OpenCode mode (`build` becomes `approval`). Do not weaken this mapping.
- Agents must go through `AgentRegistry` / `AgentAdapter`; do not `spawn` OpenCode directly in the MCP handler.
- OpenCode defaults to `mode=plan`; `build` must be explicitly permitted by `agent.build` and may require a local approval. Do not automatically change the default to `build`, and do not pass `--auto`.
- Each `agent_run` may select `mode=plan|build`; TaskManager must check the corresponding `agent.plan`/`agent.build` policy, and `approval` must be satisfied by a local one-shot approval bound to workspace/agent/mode/prompt.
- `agent_session_prompt` must use the session's fixed workspace, agent, and mode; TaskManager still checks the corresponding Agent policy. A session may submit only one active task at a time.
- Agent child processes must use `shell: false`, fixed arguments, and a `cwd` of the canonical workspace root; do not concatenate commands or insert prompts into a shell. Managed sessions pass `--session <native id>` and omit `--archived`; one-off tasks pass `--archived`. Native `--session` resume is not verified against a real OpenCode process.
- The Agent environment must remove `AGENT_BRIDGE_*`, `CONTROL_PLANE_API_KEY`, `NODE_OPTIONS`, `NODE_PATH`, `BUN_OPTIONS`, and the actual environment variable name specified by `authTokenEnv` in the configuration; do not add new paths that leak the Bridge token.
- Desktop Handoff must connect to the **running** OpenCode Desktop service via the official state discovery file; do not start an isolated `opencode serve`, modify `drafts.sqlite`/`opencode.db`, or simulate keyboard/mouse input.
- OpenCode project identity must be re-resolved on every handoff. Treat `/api/location` as a hint only: OpenCode can keep a stale loaded location and duplicate project records for the same canonical directory after `git init`/the first commit. Create the native session with an explicit canonical `location.directory`, re-read it with `GET /api/session/{id}`, and validate both `session.location.directory` (must equal the workspace root) and `session.projectID` (must resolve through `GET /api/project` to the workspace root or a Git repository ancestor; a Git worktree whose canonical is the main working tree is accepted only when the workspace's root commit equals the project id, and that check requires `git.read`). A mismatch must block the queue write, preserve the created session id in path-free diagnostics, and must not create a second session, delete the session, or call location reload/eviction automatically.
- Desktop Handoff must not trigger inference: only `POST /api/session/{id}/prompt` with `resume:false` and `delivery:"queue"`; never call `session.command`, `session.shell`, `generate`, or a prompt without `resume:false`. The queue is not a composer draft; the result must say so.
- Native `ses_...` ids may be returned by Desktop Handoff tools but must be treated as bearer handles: never log them, put them in URLs, or include them in health output. Existing Bridge `ags_` sessions must still hide their native ids.
- `desktopOpened` may be true only with a public acknowledgement; otherwise return `navigationRequested:true` and `desktopOpened:false`. Do not use `session.viewed` as a navigation ack.
- Desktop `serverUrl` must remain loopback; the discovery password is read-only in memory and must never enter logs, health, MCP responses, approvals, or tests. File fallback is plaintext Markdown, not a Desktop draft.
- `start` starts `tunnel-client` only when `tunnel.enabled=true`; `--local` does not start it. `tunnel.runtimeKey` may only be passed to `tunnel-client` via the child-process environment and must not be written to logs, health output, or MCP responses.
- `tunnel install` may only download the official GitHub release over HTTPS; it must verify `SHA256SUMS.txt`, extract only the target binary from the ZIP, must not execute other files in the archive, and must not commit the binary to the repository.
- Agent timeouts/cancellation/output overflow must terminate the process tree; do not just `child.kill()` and pretend cleanup is complete.
- Task snapshots must not contain prompts, absolute paths, native OpenCode session ids, or pids; output is limited by `agents.opencode.maxOutputBytes`. Task ids and session ids are bearer handles; do not put them in shared documents or URLs.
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
- Local approvals are a local CLI/store feature and must never be registered as an MCP tool. Approval ids are bearer secrets. The optional Web UI may call `ApprovalService.approve/deny` locally, but must not bypass one-shot, TTL, paramsHash, or `approvals.enabled`.
- The Web UI must run in the same process as the MCP service, serve only when enabled (default; `--no-ui` disables), and use `/ui/*` + `POST /api/rpc`. Do not add a second service/port or call MCP to implement UI data.
- The UI token is generated per start with at least 32 random bytes, delivered only in the URL fragment, stored in browser `sessionStorage`, and sent as `X-Agent-Bridge-UI-Token`; compare with `timingSafeEqual`. Never log, persist, or put it in `/health`/MCP responses.
- UI RPC must use an allowlisted op set, strict parameter validation, JSON-only bodies, and Host/Origin checks. Do not add CORS headers. Browser URLs must not contain approval/task/session ids; keep ids in the JSON body.
- UI responses must set a restrictive CSP with no inline scripts/external assets, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and no-store. The React client must not use `dangerouslySetInnerHTML` for task/session content.
- The UI may administer **workspace registration and permissions**: list/get/create/update/delete, presets, full v6 permission matrix, and `workspaces.reload`. It may also run **first-run/ongoing Setup** for Tunnel enable/ID/runtime key/proxy, workspace, OpenCode Agent enable/mode/model, and Desktop Handoff enable/draft-link acknowledgement. It must load the on-disk v6 config, validate through `parseConfig`, save atomically, then apply through the runtime reload hook. Do not add server/security/approvals/logging config editing, arbitrary command-path editing, file editing, Agent prompt submission, session create/close, task cancellation, audit, or multi-user behavior without a new design/threat-model update.
- `setup.apply` must be rejected with `BRIDGE_BUSY` while any task is queued/running. Live reload builds a fresh `BridgeServices` graph, initializes task/session/desktop services, swaps `currentServices`/`currentMcpHandler`, and keeps the HTTP listener and UI token. Do not repeat ChangeSet recovery on reload; the process did not crash. Shut down the old TaskManager only after confirming no active tasks.
- `setup.status` must never return `tunnel.runtimeKey`; return only `runtimeKeyConfigured`. A blank/undefined runtime key preserves the existing value. Never log or include the key in errors. The UI request body is the only accepted transport.
- Tunnel config changes go through `TunnelManager`, which stops/starts `tunnel-client` and records failures without taking down the local server. `start --keep-running-on-tunnel-failure` is the tray path for surviving bad credentials; do not make normal CLI `start` silently ignore tunnel failure unless that flag is present.
- The default `tunnel.command` (`"tunnel-client"`) resolves to the bundled install before `%APPDATA%\agent-bridge\bin` and PATH; an explicit command is used as-is. Do not write a bundled absolute path into `config.json`.
- Workspace admin API may return the configured absolute path to the token-protected local UI. It must never add that path to MCP summaries, `/health`, logs, or Tunnel payloads. The safe `workspaces.list` RPC continues to return only basename labels. Setup status may return local tool paths only to the token-protected UI; they must not enter `/health`, logs, MCP, or Tunnel payloads.
- Workspace deletion removes the registration only; never delete workspace files. Block delete and path changes while the workspace has active tasks or non-closed sessions. A running task keeps its captured root/permissions until it finishes; do not claim live revocation of in-flight work.
- UI writes must apply live via `WorkspaceManager.applyConfig()`. CLI/hand-edited config changes are not watched; `workspaces.reload` may apply them after the same busy guards. Do not describe UI workspace edits as requiring a restart.
- Workspace permission updates must be validated by the v6 schema: reads allow/deny only; write/Agent/desktop fields allow/approval/deny; `command.arbitrary` remains `deny`; unknown fields rejected.
- The UI must never be exposed through the Tunnel; `/ui` and `/api` are loopback-only.
- Command and artifact permissions are reserved configuration placeholders. Do not add Command, Artifact, Audit, or Event tools until the corresponding phase is designed. Task/session tools are implemented only as documented; do not add `task_retry` or session resume/attach/abort tools.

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
- Agent output is not trusted content: only return final text and tool names; do not return tool arguments/output, native session ids, pids, or prompts. Workspace root replacement must not be treated as DLP.
- Do not log Agent prompts, model output, task log text, tool arguments, approval ids, or full sessions; logs only record metadata such as task id/status/byte counts.
- `task_<uuid>` and session ids are bearer handles; do not put them in URLs or shared documents. Bridge logs may record task/session ids as metadata, but never prompts, output, or log text.
- Task/session files are plaintext local files. Task metadata, events, results, and session records may contain task output, model text, tool names, timestamps, workspace/session ids, and the internal native session id. They are not encrypted; a same-user process (including an unsandboxed Agent) may read them. There is no audit log or secure erasure. Task logs can contain prompt fragments; prompts themselves are not persisted.
- Do not add a task/session disk pruning command or recursive cleanup. `maxTasks` and the 1-hour retention only evict in-memory records; `<dataDir>/tasks` and `<dataDir>/sessions` are not automatically pruned.
- Git is read-only: do not execute push/pull/fetch/reset/clean/checkout/stage/commit; do not enable network operations. `git.stage`/`git.commit` are reserved and unimplemented.
- Git refs must be validated and resolved to object ids before use. Reject leading `-`, `..`, control characters, overlong refs, and invalid OIDs. For `git_show`, reject `:` in any path segment to avoid Git object-spec ambiguity.
- The Git environment must be sanitized; do not inherit `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_CONFIG_*`, `GIT_EXTERNAL_DIFF`, etc.
- Git commands must include `--literal-pathspecs`, `--no-ext-diff`, `--no-textconv`, `--ignore-submodules=all`, and an empty attribute source; do not remove this hardening to "fix" attribute/line-ending differences.
- Git commands must pass `-c safe.directory=<canonical workspace root>` for the registered root; do not widen it to `*` or read global Git config.
- Do not use `shell: true`, `eval`, string-concatenated commands, or dynamic `require`/`import` of user input.
- Do not log request bodies, request headers, tokens, or raw HTTP; `tunnel-client`'s raw HTTP log (`--log.http-raw-unsafe`) may contain PII/secrets and must stay off.
- Do not commit `tunnel-client.exe`, `cloudflared.exe`, `.env`, `.npmrc` containing credentials, certificates, private keys, or any real credentials. The project-root `.npmrc` may only pin the public registry and must not contain a token. `.gitignore` covers common items, but manual inspection is still required.
- The Web UI token is a bearer secret. Do not log it, put it in health/MCP responses, persist it in config, or put it in documentation/examples. The token appears only in the local startup URL fragment and browser sessionStorage.
- The Windows tray must not persist or log the UI token/ready line, must not display it in menu/tooltip text, and must validate the reported UI URL as loopback HTTP with a `/ui` path and token fragment before opening it. Tray settings may contain executable paths and an optional data home only; the tray has no inbound listener and must not be exposed through the Tunnel.
- Do not log UI RPC body/params, approval ids, task ids, session ids, or request paths. Log only the allowlisted operation name, status, and safe error code. UI errors must not echo ids or absolute paths.
- The UI must not be reachable through the Tunnel; `/ui` and `/api` are loopback-only. Do not add CORS headers or a remote UI mode without TLS/multi-user authentication.
- UI static serving must reject traversal/encoded separators/symlinks and stay inside the build directory. The React client must not render task/session content as HTML/Markdown or load external scripts/fonts.
- Do not claim "completely secure". Host/Origin are not authentication, the token is a shared secret; there is no TLS, multi-user isolation, auditing, complete approval UI, or OS sandbox.
- Using the Tunnel means MCP payloads (file contents, context, search results, Git diffs, written content, ChangeSet plans, task/session metadata, task logs/results, Agent prompts/output) pass through OpenAI; when the Agent is enabled, they are also sent to the model provider. Documentation describing the data path must state this clearly and must not say "data never leaves the machine".
- OpenCode `build` auto-approves file and shell tools; documentation and code must not describe it as read-only or "requires human confirmation" for each tool.

## 7. Test Requirements

- Behavior changes must have tests; security-related behavior must have regression tests.
- Integration tests use real local HTTP and port 0, and do not depend on external networks or the real OpenAI service.
- Cover:
  - Both modern and legacy MCP clients can `tools/list` / `tools/call`
  - 27 default tool names, 33 with the Agent or Desktop Handoff, 39 with both, `bridge_health` schema/annotations, task/session/Agent/Desktop tool annotations
  - Wrong Host and wrong Origin return 403
  - Missing token 401, wrong token 401, correct token succeeds
  - Correct token + invalid Host/Origin still 403
  - `/health` 200 and no token required; non-GET/HEAD 405
  - Unknown path 404; connections fail after graceful shutdown
  - UI disabled routes 404; `/ui` static shell/assets/CSP/HEAD/traversal rejection; missing/wrong UI token 401; wrong Host/Origin 403; GET/OPTIONS on `/api/rpc` 405; non-JSON 415; oversized 413
  - UI approvals list/get/approve/deny, one-shot `APPROVAL_ALREADY_USED`, disabled approvals 409, session/task disabled states, unknown ops/params 400, unknown routes 404, no CORS header
  - UI workspace create/get/update/delete/reload, custom permission matrix, immediate live `workspaces.list` visibility, duplicate path 409, invalid read policy 400, config persistence, delete leaves files, reload after external config edit, and active-task delete/path `WORKSPACE_BUSY` guard
  - UI `setup.status`/`setup.apply`: runtime key never returned, blank key preserves, tunnel ID/key required, workspace live visibility, build/draft-link acknowledgements, active-task `BRIDGE_BUSY`, config persistence, and in-process reload keeping the listener/UI token
  - Live service reload: health capabilities/tool surface update, old task manager shutdown when idle, no ChangeSet recovery on reload, and no server/UI-token rotation
  - Tunnel fallback: `--keep-running-on-tunnel-failure` keeps `/health`/`/ui` available with a missing/bad tunnel-client; normal start still fails
  - Bundled tunnel-client resolution: bundled > data-dir > PATH for the default command, explicit command preserved, `agb setup` reuses a usable local copy
  - Path traversal, absolute/drive/UNC, `.git`, blocked paths, symlink/junction, read-only workspace
  - File read/write/patch hashes, atomic writes, CRLF line-ending preservation, binary/size/output truncation
  - `file_read_batch` 50-file limit, per-file errors, total budget, truncation
  - ChangeSet dry-run side effects, ordered apply, duplicate/path conflicts, expected hashes, byte limits, journal, backups, trash, rollback, recovery, no recursive directory delete
  - Approval create/approve/deny/consume, one-shot semantics, TTL expiry, paramsHash mismatch, missing/corrupt records, approvals disabled, CLI formatting, approval id not logged
  - UI token generation/comparison, UI RPC log fields (no ids/params/token), static asset path safety, and manual browser smoke for token consumption/approval visibility
  - Control-stdio ready-line format/escaping, once-only ready, `shutdown`, stdin EOF, dispose, token not logged, and a real CLI spawn/shutdown integration test
  - Windows tray C# tests: protocol validation/non-loopback rejection/token not echoed, settings parsing, autostart command, supervisor start/ready/stop, malformed ready, startup timeout, early exit, missing Node; manual tray menu smoke for Open UI/Stop/Restart/Start at login/Exit
  - Direct `file_write`/`file_patch` approval (`APPROVAL_REQUIRED`, approve, retry, one-shot), ChangeSet single-approval/no double-consume, read `approval` rejected by config
  - `workspace_status` live revalidation, unavailable reporting, v5 permissions, task counts
  - `workspace_context` root/target AGENTS.md, README, explicit files, per-file errors, Git status, agent/task metadata, budget/cursor, first-page `workspace` summary, no absolute paths, no full traversal
  - Git status/diff/log/show/branch list, from/to refs, ref validation, `git_show` colon rejection, cursor pagination, repository root validation, subdirectory rejection, clean filter not executing, malicious `GIT_*` environment variables, output limits
  - Agent permissions for plan/build, approval flow, per-run mode, listing, submission, polling, cancellation, FIFO queue/concurrency limits, timeout, output limits, process-tree termination, environment scrubbing, path redaction, prompt not returned
  - Task store create/update/events/results, atomic writes, strict metadata (unknown/prompt-like fields rejected), symlink/path checks, corrupt-record handling, restart recovery to `interrupted` with `TASK_INTERRUPTED`, no auto retry
  - Task manager FIFO queue/concurrency, idempotency replay and `IDEMPOTENCY_CONFLICT`, logs/result/list pagination and cursors, cancellation of queued/running tasks, `TASK_NOT_RETRYABLE`, in-memory `maxTasks`/retention eviction without disk pruning
  - Session create/list/info/prompt/messages/close, one-active-task serialization, `SESSION_BUSY`, fixed modes, public `ags_` vs internal `ses_` boundary, oldest-first message summaries, cursor validation, close idempotency
  - Session persistence/reconciliation: native id retained internally, interrupted/terminal tasks clear the current task, corrupt records skipped without deletion, `recovery_failed` behavior, no auto resume
  - Task/session prompt and path boundaries: no prompt, native session id, pid, or absolute path in snapshots; task logs/results may contain model text but prompts are not persisted
  - OpenCode JSON event parsing, provider errors, missing command, `plan`/`build` arguments, per-run mode, `--archived` for one-off tasks, `--session` for managed sessions, `--auto` absent
  - Workspace preset mapping, `--preset` conflicts with `--write/--agent`, `workspace set`, `--write` grants write+copy, `--agent` grants plan only
  - Non-interactive `setup` v5 writes, approvals defaults, tunnel key/command, duplicate path updates, build protection
  - OpenCode auto-detection: PATH, Windows `.cmd` skipped, desktop app version directory; setup reuses a usable bundled/data-dir tunnel-client
  - tunnel-client download: SHA-256 verification, ZIP extraction, bad checksum, missing binary, unsupported platform; Windows cloudflared companion extraction when present
  - `TunnelSupervisor` start/stop, environment injection, token header, missing command, abnormal exit, health status
  - Configuration v6 migration (v1–v5 → v6), `runtimeKey` not in health output, reserved command/artifact fields, strict unknown fields
  - Desktop Handoff discovery/auth/native create/queue (`resume:false`)/file fallback/open requested-not-confirmed/info redaction/idempotency/permissions/approvals, and no composer-draft or navigation-confirmation claims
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

- Phase 1 v0.3.0 is complete: workspaces/files/read-only Git, workspace status/context, batch reads, ChangeSets, local approvals, Git ref reads, and the OpenCode adapter/task slice are implemented.
- Phase 2 first slice v0.4.0 is complete: file-backed task persistence (`<dataDir>/tasks`), task logs/results/list/cancel tools, FIFO queue, idempotency, restart recovery, and Bridge-managed sessions (`<dataDir>/sessions`) with six session tools when the Agent is enabled. v0.5.0 added a **partial Desktop Handoff** slice: official Desktop discovery, native session create/queue/read, open request (unconfirmed), file fallback, config v6 and workspace `desktop` permissions. There is no SQLite and no task event stream.
- Phase 2 remaining scope is Command/process work: fixed command profiles, process-tree/log capture, stronger retention/pruning policy, and real OpenCode native-session verification. Command tools are **not implemented**; `command.*` permissions remain placeholders. No task/session disk pruning exists.
- Phase 3 is artifact work: artifact read/upload tools and policy enforcement. `artifact.read`/`artifact.upload` config fields are placeholders only; **no artifact tools exist**.
- Phase 4 is governance/sandbox work. v0.6.0 added an **early, limited local UI slice**, v0.7.0 added an optional **Windows tray** productization slice, and v0.8.0 adds a **per-user installer**, **Setup UI** for Tunnel/Agent/Desktop, and **in-process config reload**. The remaining Phase 4 work — complete approval UI with attribution/audit, multi-user/TLS, OS sandbox, general policy administration, code signing/auto-update, and cross-platform desktop integration — does not exist.
- Before each new phase begins, define: goals, non-goals, threat model updates, acceptance criteria, migration/compatibility strategy, and documentation update plan.
- A new phase must not break the behavior of already released configuration versions; configuration structure changes require a version number and migration logic. Older versions are only migrated in memory; do not silently rewrite user files.
- At the end of each phase, run typecheck/lint/test/build, update README, related docs, and the roadmap, and distinguish "implemented and verified", "documented but unverified", and "future plans".
- Do not pretend functionality exists with placeholder tools, empty schemas, or untested configuration fields.
- v0.8.1 has config v6, local approvals, a limited local Web UI (approvals, monitoring, live workspace registration/permission admin, and Setup for Tunnel/Agent/Desktop), an optional Windows tray supervisor, a per-user unsigned installer with bundled Node/tunnel-client, 27/33/39 tools, the OpenCode adapter, file-backed task/session/handoff stores, Bridge sessions, and partial Desktop Handoff with dynamic project identity resolution. v0.8.1 is a patch on v0.8.0 and does not add configuration fields or tools. Do not document Command, Artifact, Audit, Event dispatcher, SQLite, task/session disk pruning, Git write, complete approval UI, code signing/auto-update, cross-platform tray, or multiple Agents as implemented. Do not claim native session resume, composer draft write, navigation confirmation, real Desktop UI acceptance, automated tray menu interaction, clean-VM installer verification, or real ChatGPT invocation is verified.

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
- Do not claim that OpenCode `build` full tasks, a complete approval UI/audit system, or sandboxing have been verified; only document what was actually executed. The v0.8.0 UI Setup/live-reload flow is covered by unit/integration tests but still needs a manual browser smoke; the local approvals/monitoring/workspace-admin flow is the earlier verified slice. The Windows tray is verified for its control channel, supervisor tests, build, and a process-level smoke; the installer build/clean-VM install is not verified until executed. Do not claim the WinForms menu was automated, the installer signed/auto-updating, or macOS/Linux tray support exists.
- Do not claim that local file-backed approvals are encrypted, tamper-proof, or an audit system.

## 10. Pre-Commit Checklist

- [ ] Only changed files within the current phase's allowed scope
- [ ] `bun run typecheck` passes
- [ ] `bun run lint` passes (does not include Markdown)
- [ ] `bun run test` passes, and new behavior has tests
- [ ] `bun run build` passes (if runtime code is involved)
- [ ] `bun run tray:build` and `bun run tray:test` pass if the Windows tray changed
- [ ] `bun run installer` passes (or the missing Inno/network prerequisite is explicitly reported) if the installer changed
- [ ] No secrets, real credentials, approval ids, internal registry URLs, or user absolute paths introduced
- [ ] `bun.lock` still uses only the public `registry.npmjs.org`
- [ ] Documentation matches the actual CLI/configuration/tools (currently 27 default / 33 Agent-or-Desktop / 39 both, configuration v6, version 0.8.1)
- [ ] Verification status is not exaggerated; unverified items are clearly marked
- [ ] Approval/ChangeSet docs state the local plaintext store, best-effort rollback, soft delete/trash, and residual TOCTOU risks
- [ ] UI docs state loopback-only, per-start token, no Tunnel exposure, no audit/multi-user/TLS, live workspace/Setup apply (no restart), runtime-key write-only handling, and the manual browser verification status
- [ ] Setup/live-reload docs state the active-task `BRIDGE_BUSY` guard, server/security/approvals/logging startup-only boundary, and MCP tool-list refresh
- [ ] Windows tray/installer docs state the token/stdin boundary, Job Object cleanup, per-user HKCU autostart, unsigned installer, no code signing/auto-update/service/embedded browser, data-preserving uninstall, manual menu verification, and Windows-only scope
- [ ] No recursive/destructive delete commands were used, and temporary file cleanup follows section 0
