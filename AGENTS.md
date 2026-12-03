# AGENTS.md

This file is for AI Agents and human contributors working in this repository. Documentation is in English; code, APIs, commands, and configuration fields remain in English.

## 0. Zero Tolerance for Destructive Commands (Post-Incident Rule)

This repository once experienced an incident where an AI Agent deleted a user directory using a recursive delete command. The following rules have no exceptions:

- **Do not** run `Remove-Item`, `Remove-Item -Recurse`, `rm -rf`, `del /s`, `rmdir /s`, `Clear-Content`, `format`, `diskpart`, or any recursive/bulk delete command.
- **Do not** assign `$home`, `$HOME`, `$env:USERPROFILE`, `$env:APPDATA`, the project root, or any user directory to a variable and then delete/overwrite it.
- **Do not** clean user directories, project directories, repository directories, or temporary directories of uncertain origin just to make tests "clean". Do not run `git clean`, `git reset --hard`, or similar commands.
- When a temporary directory is needed, create it only via Node `fs.mkdtemp` under the operating system temporary directory; cleanup is only allowed via `cleanupTempDirectories` in `tests/helpers/temp.ts`, which verifies the target is under the temporary directory and the directory name starts with `agent-bridge-phase1-`. Do not use PowerShell to delete.
- If a file/directory must be deleted, first confirm it was created by this task, that the path is within the expected temporary directory, and that the name and prefix are verifiable; if uncertain, keep it and report it. Do not "guess and delete".
- This rule also applies to documentation: do not tell users to run recursive delete commands to clean up configuration, workspaces, or tunnel files.

## 1. Project and Phase

Agent Bridge is a local-first MCP bridge service. It currently completes **Phase 1 (workspaces, files, and read-only Git)** and the **first Phase 2 slice (OpenCode Agent adapter)**, including:

- Local Streamable HTTP MCP service (`/mcp`) and health endpoint (`/health`)
- Configuration v4: `agents`, `workspaces`, `security`, `tunnel.runtimeKey`/`command`; v1/v2/v3 files are migrated to v4 in memory
- WorkspaceManager, canonical root revalidation, `allow`/`deny` permissions (including `agent.run`)
- Workspace CLI: `workspace add`, `workspace set`, `workspace list`, `workspace remove`; `--preset` / `--write` / `--agent`
- `setup` first-run wizard; `start` starts Bridge + `tunnel-client`; `start --local` starts only Bridge
- Path safety, blocked/ignored paths, symlink/junction rejection, `.git` always blocked
- 9 workspace/file tools, 3 read-only Git tools
- 4 Agent tools: `agent_list`, `agent_run`, `agent_task_status`, `agent_task_cancel`
- **17 tools** total (including `bridge_health`)
- `AgentAdapter` / registry / OpenCode adapter / in-memory TaskManager / Mock adapter
- Real local HTTP integration tests, path safety tests, Git hardening tests, Agent process tests, and documentation

The Phase 2 first slice **still does not include** per-operation approval, task event streams, task persistence, SQLite, multiple Agents, file deletion, Bridge arbitrary command/shell tools, automatic Tunnel restart/full crash recovery, TLS, multi-user isolation, or Agent OS sandboxing. Do not implement remaining Phase 2/Phase 3 features ahead of time. Phase plans and acceptance criteria are in [`docs/roadmap.md`](docs/roadmap.md).

**Key facts**: OpenCode `plan` is read-only by default; `build` auto-approves file and shell tools under non-interactive `run` (verified with `opencode-cli 2.4.4`), which is equivalent to local code execution. OpenCode runs with the current user's permissions and is not a sandbox.

## 2. Repository Map

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | Node entry point, calls `runCli` |
| `src/cli/index.ts` | commander program, command registration, unified error exit |
| `src/cli/commands/init.ts` | Creates v4 configuration; `--force` overwrites |
| `src/cli/commands/setup.ts` | First-run/non-interactive wizard; tunnel, workspace, agent configuration |
| `src/cli/commands/tunnel.ts` | `tunnel install` downloads/verifies the official tunnel-client |
| `src/cli/presets.ts` | readonly/review/write/coding permission presets |
| `src/cli/detect-tools.ts` | OpenCode CLI auto-detection (PATH + desktop app directory) |
| `src/cli/prompt.ts` | Interactive prompts, hidden input |
| `src/cli/commands/start.ts` | Foreground startup, builds shared services, graceful SIGINT/SIGTERM shutdown |
| `src/cli/commands/status.ts` | Requests `/health`, verifies it is Agent Bridge, prints JSON |
| `src/cli/commands/doctor.ts` | Node/Bun, configuration, data directory, workspaces, port, tunnel-client, tunnel key, Git, OpenCode checks |
| `src/cli/commands/workspace.ts` | `workspace add/set/list/remove`; canonicalize paths, presets, default write/agent deny |
| `src/config/paths.ts` | Platform data directory resolution, injectable platform/env/home for testing |
| `src/config/schema.ts` | zod v4 strict schema, v4 defaults, v1/v2/v3 schemas, migration, limits |
| `src/config/index.ts` | Load/migrate/initialize/atomically save configuration, environment variable overrides, URL generation |
| `src/core/health.ts` | `HealthService` snapshots, no sensitive information; appends capabilities when Agent is enabled |
| `src/core/workspace/types.ts` | `ResolvedWorkspace`, permissions, MCP summary types |
| `src/core/workspace/workspace-manager.ts` | Canonicalizes at construction; `list()` safe summaries; `require()` revalidates the root on every call |
| `src/core/workspace/path-safety.ts` | Relative-path normalization, blocked/ignored, symlink/junction, realpath containment |
| `src/core/workspace/permissions.ts` | `assertPermission`; file/Git/Agent permissions |
| `src/agents/types.ts` | `AgentAdapter`, task snapshots, ID patterns |
| `src/agents/registry.ts` | Agent registry; enable/disable and `AGENT_DISABLED` |
| `src/agents/task-manager.ts` | In-memory task state, concurrency/task limits, cancellation, shutdown, output truncation |
| `src/agents/process.ts` | Agent environment scrubbing, Windows/POSIX process-tree termination |
| `src/agents/opencode/opencode-adapter.ts` | `opencode run --format json` invocation, event parsing, timeout/cancellation/redaction |
| `src/services/filesystem/file-service.ts` | File tree, read, write, patch, find, search, stat |
| `src/services/filesystem/internal.ts` | Shared walker, line splitting, hashing, binary detection, output budget |
| `src/services/git/git-service.ts` | Read-only Git status/diff/log, repository root validation, Git hardening |
| `src/services/process/run.ts` | Fixed commands/arguments, no shell, timeout and output limits; used only by Git |
| `src/services/process/probe.ts` | `execFile` fixed-command probing for `doctor` |
| `src/mcp/server.ts` | `createBridgeMcpServer` + new `McpServer` per request; registers 17 tools |
| `src/mcp/services.ts` | Shared `BridgeServices` container + `createBridgeServices` |
| `src/mcp/transport.ts` | Pure `node:http`, routing, Host/Origin, token, request body limits, graceful shutdown |
| `src/mcp/tools/workspace.ts` | Workspace tool registration |
| `src/mcp/tools/filesystem.ts` | File tool registration |
| `src/mcp/tools/git.ts` | Git tool registration |
| `src/mcp/tools/agents.ts` | Agent tool registration |
| `src/mcp/tools/schemas.ts` | Tool input/output schemas, annotations |
| `src/mcp/tools/tool-result.ts` | Success/error result wrapping, absolute-path message fallback |
| `src/mcp/tools/bridge-health.ts` | `bridge_health` schema, annotations, and handler |
| `src/shared/errors.ts` | `BridgeError` / `ConfigError`, error classification |
| `src/shared/logger.ts` | stderr JSON-lines logging |
| `src/shared/redact.ts` | Sensitive key redaction, circular reference/Error/Date/BigInt handling |
| `src/shared/version.ts` | Application name, version, protocol constants, capability list |
| `src/tunnel/detect.ts` | Detects the configured `tunnel-client --version` |
| `src/tunnel/supervisor.ts` | Starts/stops `tunnel-client`, environment injection, status, process-tree termination |
| `src/tunnel/install.ts` | Downloads official releases, SHA-256 verification, ZIP single-file extraction, atomic install |
| `src/services/process/tree.ts` | Windows/POSIX process-tree termination |
| `tests/unit/` | Unit tests for configuration, workspace, paths, files, Git, processes, health, redaction, doctor, OpenCode adapter, TaskManager, tool probing, lockfile |
| `tests/integration/mcp-http.test.ts` | Real local HTTP, modern/legacy clients, security, token, shutdown, 17-tool listing |
| `tests/integration/phase1-tools.test.ts` | Workspace, file, path-safety, and Git tools over real HTTP |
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

Workspace CLI (after global linking, `agb` and `agent-bridge` are equivalent):

```powershell
bun run link
agb setup
agb start          # Bridge + tunnel-client
agb start --local  # Bridge only
agb workspace add "C:\path\to\project" --preset coding
agb workspace set demo --preset review
agb workspace list
agb workspace remove demo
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
- Current baseline (2026-12-03): `bun run check` passes (Biome checks 81 files, `bun run test` is 20 test files and 246 passing tests); `bun run build` passes.
- `bun.lock` must stay on the public `https://registry.npmjs.org/`; the project-root `.npmrc` only pins the registry and contains no credentials. Do not switch back to a corporate registry.
- Use only `tests/helpers/temp.ts` for temporary directories; do not use PowerShell recursive deletion.

## 4. TypeScript / Node Conventions

- ESM; `package.json` is `"type": "module"`.
- `module` / `moduleResolution` are `NodeNext`; relative imports must use the `.js` extension even when the source file is `.ts`.
- `strict`, `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`, `verbatimModuleSyntax` are enabled. Do not use `any` (Biome `noExplicitAny` is an error).
- Use `import type` for type imports.
- Use zod v4 style: `import * as z from "zod/v4"`.
- Use `BridgeError` / `ConfigError` for expected user errors so the CLI prints clean messages; do not use bare `throw new Error` for expected failures.
- Use `createLogger` to write stderr JSON lines. Do not `console.log` request content; CLI user output may go to stdout.
- Code formatting is managed by Biome: 2 spaces, double quotes, semicolons, trailing commas, line width 100, LF.
- Do not introduce Express/Hono/Fastify to replace `node:http`.
- Do not introduce `shell: true`, `eval`, string-concatenated commands, or dynamic `require`/`import` of user input.

## 5. Architecture Invariants

- `createBridgeMcpHandler` is a factory; **each HTTP request creates a new `McpServer`**, sharing `WorkspaceManager`, `FileService`, `GitService`, `AgentRegistry`, `TaskManager`, and `HealthService`.
- The application layer remains stateless: file/Git tool calls do not depend on previous connections or sessions; Agent tasks are linked by explicit `task_<uuid>`. Do not add per-connection state without a design document.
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
- Shutdown order: first `taskManager.shutdown()` to cancel running Agents, then `mcpHandler.close()`, then `server.close()` + `closeIdleConnections()`, and `closeAllConnections()` if necessary. `start` force-exits on the second signal.
- Do not introduce a database or persistent task queue; TaskManager is memory-only. Tunnel child processes may only be started/stopped through `TunnelSupervisor`; do not `spawn` `tunnel-client` directly from other modules.
- Configuration is v4; v1/v2/v3 are only migrated in memory. `init`/`setup` write v4; `workspace add/remove` write v4 on first save. Do not silently accept unknown versions or unknown fields.
- Agents must go through `AgentRegistry` / `AgentAdapter`; do not `spawn` OpenCode directly in the MCP handler.
- OpenCode defaults to `mode=plan`; `build` must be explicitly configured. Do not automatically change `mode` to `build`, and do not pass `--auto`.
- Agent child processes must use `shell: false`, fixed arguments, and a `cwd` of the canonical workspace root; do not concatenate commands or insert prompts into a shell.
- The Agent environment must remove `AGENT_BRIDGE_*`, `CONTROL_PLANE_API_KEY`, `NODE_OPTIONS`, `NODE_PATH`, `BUN_OPTIONS`, and the actual environment variable name specified by `authTokenEnv` in the configuration; do not add new paths that leak the Bridge token.
- `start` starts `tunnel-client` only when `tunnel.enabled=true`; `--local` does not start it. `tunnel.runtimeKey` may only be passed to `tunnel-client` via the child-process environment and must not be written to logs, health output, or MCP responses.
- `tunnel install` may only download the official GitHub release over HTTPS; it must verify `SHA256SUMS.txt`, extract only the target binary from the ZIP, must not execute other files in the archive, and must not commit the binary to the repository.
- Agent timeouts/cancellation/output overflow must terminate the process tree; do not just `child.kill()` and pretend cleanup is complete.
- Task snapshots must not contain prompts, absolute paths, OpenCode session ids, or pids; output is limited by `agents.opencode.maxOutputBytes`.
- `agent.run` defaults to `deny`; before per-operation approval exists, do not claim that `build` mode is secure.
- `WorkspaceManager.require()` must be called before every tool operation to re-run `realpath` and confirm the root has not moved/been replaced.
- All file/Git paths must first go through `resolveWorkspacePath`; do not bypass it and directly `join` user input.
- Writes must use a same-directory temporary file + `fsync` + revalidation + rename; do not change this to direct overwrite.
- Git must use only fixed argument arrays and `runCommand` (`shell: false`); do not add arbitrary command tools.
- Do not add delete, move, rename, batch-write, or approval tools.

## 6. Security Invariants

- Do not write tokens, API keys, cookies, Authorization headers, private keys into code, logs, prompts, MCP responses, `/health`, or test snapshots.
- **Exception**: `tunnel.runtimeKey` is a single-user local convenience mode and may exist in plaintext in `config.json`; it must remain 0600 best effort, must not enter logs/health/MCP output, and must not be committed or shared.
- `authTokenEnv` may only be an **environment variable name** (`^[A-Za-z_][A-Za-z0-9_]*$`), not a secret value. The configuration schema rejects invalid values.
- All remote MCP input is untrusted. Do not casually add "debug" shell, file-deletion, arbitrary path-read, or Git write tools.
- MCP responses, error messages, and logs must not contain absolute host paths, usernames, or raw OS error text; `tool-result.ts` is only a fallback, and the service layer should still keep error messages path-free.
- `security.allowOutsideWorkspace` can only be `false`; do not add configuration or environment variables that bypass it.
- `.git` is always blocked, even when `security.blockedPaths` is empty. Do not open `.git` for "convenience".
- Symlinks and Windows junctions are always rejected; do not allow them after `realpath`, and do not follow links recursively.
- There is no separate hard-link rejection logic; do not claim that path isolation solves hard links. When making security conclusions, explicitly note the residual risk.
- Permissions are only `allow` / `deny`; `filesystem.write` and `agent.run` default to `deny`; `git.write` is not a supported permission and is always denied. The `approval` value does not exist, and per-operation approval is unimplemented.
- Writes must require `expectedHash` to overwrite existing files; do not relax this to unconditional overwrite for "easy retries".
- Agent output is not trusted content: only return final text and tool names; do not return tool arguments/output, session ids, pids, or prompts. Workspace root replacement must not be treated as DLP.
- Do not log Agent prompts, model output, tool arguments, or full sessions; logs only record metadata such as task id/status/byte counts.
- `task_<uuid>` is a bearer token; do not write it into logs, URLs, or shared documents. Tasks exist only in memory.
- Git is read-only: do not execute push/pull/fetch/reset/clean/checkout/stage; do not enable network operations.
- The Git environment must be sanitized; do not inherit `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_CONFIG_*`, `GIT_EXTERNAL_DIFF`, etc.
- Git commands must include `--literal-pathspecs`, `--no-ext-diff`, `--no-textconv`, `--ignore-submodules=all`, and an empty attribute source; do not remove this hardening to "fix" attribute/line-ending differences.
- Git commands must pass `-c safe.directory=<canonical workspace root>` for the registered root; do not widen it to `*` or read global Git config.
- Do not use `shell: true`, `eval`, string-concatenated commands, or dynamic `require`/`import` of user input.
- Do not log request bodies, request headers, tokens, or raw HTTP; `tunnel-client`'s raw HTTP log (`--log.http-raw-unsafe`) may contain PII/secrets and must stay off.
- Do not commit `tunnel-client.exe`, `cloudflared.exe`, `.env`, `.npmrc` containing credentials, certificates, private keys, or any real credentials. The project-root `.npmrc` may only pin the public registry and must not contain a token. `.gitignore` covers common items, but manual inspection is still required.
- Do not claim "completely secure". Host/Origin are not authentication, the token is a shared secret; there is no TLS, multi-user isolation, auditing, per-operation approval, or OS sandbox.
- Using the Tunnel means MCP payloads (file contents, search results, Git diffs, written content, Agent prompts/output) pass through OpenAI; when the Agent is enabled, they are also sent to the model provider. Documentation describing the data path must state this clearly and must not say "data never leaves the machine".
- OpenCode `build` auto-approves file and shell tools; documentation and code must not describe it as read-only or "requires human confirmation".

## 7. Test Requirements

- Behavior changes must have tests; security-related behavior must have regression tests.
- Integration tests use real local HTTP and port 0, and do not depend on external networks or the real OpenAI service.
- Cover:
  - Both modern and legacy MCP clients can `tools/list` / `tools/call`
  - 17 tool names, `bridge_health` schema/annotations, Agent tool annotations
  - Wrong Host and wrong Origin return 403
  - Missing token 401, wrong token 401, correct token succeeds
  - Correct token + invalid Host/Origin still 403
  - `/health` 200 and no token required; non-GET/HEAD 405
  - Unknown path 404; connections fail after graceful shutdown
  - Path traversal, absolute/drive/UNC, `.git`, blocked paths, symlink/junction, read-only workspace
  - File read/write/patch hashes, atomic writes, CRLF line-ending preservation, binary/size/output truncation
  - Git status/diff/log, repository root validation, subdirectory rejection, clean filter not executing, malicious `GIT_*` environment variables, output limits
  - Agent permissions, listing, submission, polling, cancellation, concurrency limits, timeout, output limits, process-tree termination, environment scrubbing, path redaction, prompt not returned
  - OpenCode JSON event parsing, provider errors, missing command, `plan`/`build` arguments, `--auto` absent
  - Workspace preset mapping, `--preset` conflicts with `--write/--agent`, `workspace set`
  - Non-interactive `setup` v4 writes, tunnel key/command, duplicate path updates, build protection
  - OpenCode auto-detection: PATH, Windows `.cmd` skipped, desktop app version directory; setup always downloads tunnel-client
  - tunnel-client download: SHA-256 verification, ZIP extraction, bad checksum, missing binary, unsupported platform
  - `TunnelSupervisor` start/stop, environment injection, token header, missing command, abnormal exit, health status
  - v4 configuration migration (v1/v2/v3 → v4), `runtimeKey` not in health output
- Do not use `.skip`, loosen assertions, or fabricate output to "make tests pass". If a test cannot run, clearly report why.
- Before committing, at minimum run:

```powershell
bun run typecheck
bun run lint
bun run test
bun run build
```

If the CLI was changed, additionally use a temporary `AGENT_BRIDGE_HOME` to manually execute `init`/`workspace add`/`workspace list`/`doctor`/`start`/`status` (`start` needs a brief start followed by a stop). Do not delete user workspaces.

## 8. Phase Discipline

- The Phase 2 first slice (OpenCode adapter + in-memory tasks) is complete. Do not implement the remaining Phase 2 approval/event stream, Phase 3 SQLite/multiple Agents, or Phase 4 productization features ahead of time.
- Before each new phase begins, define: goals, non-goals, threat model updates, acceptance criteria, migration/compatibility strategy, and documentation update plan.
- A new phase must not break the behavior of already released configuration versions; configuration structure changes require a version number and migration logic. v1/v2 are only migrated in memory; do not silently rewrite user files.
- At the end of each phase, run typecheck/lint/test/build, update README, related docs, and the roadmap, and distinguish "implemented and verified", "documented but unverified", and "future plans".
- Do not pretend functionality exists with placeholder tools, empty schemas, or untested configuration fields.
- The Phase 2 first slice already has `agents.opencode` / `agent.run` / 4 Agent tools; do not document per-operation approval, task persistence, event streams, or multiple Agents as implemented.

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
- Do not put real tokens, runtime keys, internal registry URLs, or user environment paths in documentation, examples, or commands.
- `bun.lock` must use the public `registry.npmjs.org`; do not commit corporate registry URLs or registry tokens.
- Do not claim that online Tunnel, ChatGPT discovery/invocation, or macOS/Linux runtime has been verified unless it was actually executed and evidence recorded.
- Do not claim that OpenCode `build` full tasks, approval, or sandboxing have been verified; only document what was actually executed.

## 10. Pre-Commit Checklist

- [ ] Only changed files within the current phase's allowed scope
- [ ] `bun run typecheck` passes
- [ ] `bun run lint` passes (does not include Markdown)
- [ ] `bun run test` passes, and new behavior has tests
- [ ] `bun run build` passes (if runtime code is involved)
- [ ] No secrets, real credentials, internal registry URLs, or user absolute paths introduced
- [ ] `bun.lock` still uses only the public `registry.npmjs.org`
- [ ] Documentation matches the actual CLI/configuration/tools (currently 17 tools, configuration v4)
- [ ] Verification status is not exaggerated; unverified items are clearly marked
- [ ] No recursive/destructive delete commands were used, and temporary file cleanup follows section 0
