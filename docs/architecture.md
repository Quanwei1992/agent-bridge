# Architecture (Phase 2 First Slice)

This document describes the structures and decisions **already implemented** in Phase 1 and the Phase 2 first slice. Future phases are explicitly marked as "future" and are not part of the current API.

## 1. Context and Goals

Phase 1 added user-registered workspaces, file reads/writes, and read-only Git; the Phase 2 first slice adds the OpenCode Agent and asynchronous tasks:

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
        ├─ workspace_list / workspace_info / workspace_tree
        ├─ file_read / file_write / file_patch / file_find / file_search / file_stat
        ├─ git_status / git_diff / git_log
        └─ agent_list / agent_run / agent_task_status / agent_task_cancel
                   │
                   ▼
            TaskManager (in memory)
                   │
                   ▼
            OpenCodeAdapter
                   │ fixed arguments, no shell, --standalone --format json
                   ▼
            opencode CLI (plan / build)
```

Goals:

- Let remote clients read files and read-only Git within user-authorized workspaces, and delegate local coding tasks.
- Writes must be explicitly authorized, conflict-detectable, and atomically committed; the Agent must be explicitly enabled and constrained by workspace permissions.
- All file/Git path access is constrained by the workspace root, blocked/ignored rules, and symlink protection.
- Long tasks are made asynchronous to avoid occupying the Tunnel's 120-second request deadline.
- Preserve stateless MCP, loopback binding, Host/Origin/token protections, and testability.

Non-goals (remaining Phase 2 and later): file deletion, Bridge arbitrary command/shell tools, per-operation approval, task persistence, SQLite, multiple Agents, automatic Tunnel restart/full crash recovery, multi-user/TLS, Agent OS sandbox.

## 2. Component Flow

### 2.1 Startup

```text
CLI start
  │
  ├─ loadConfig() ── config v4 (v1/v2/v3 in-memory migration)
  │
  ├─ TunnelSupervisor(config.tunnel)
  ├─ createBridgeServices(config, logger, tunnelStatus)
  │    ├─ WorkspaceManager(config)
  │    │    └─ realpath + lstat each workspace, record canonical root/availability
  │    ├─ FileService(workspaceManager, security)
  │    ├─ GitService(workspaceManager, security)
  │    ├─ AgentRegistry(config.agents) → OpenCodeAdapter
  │    ├─ TaskManager(workspaceManager, registry)
  │    └─ HealthService(config)
  │
  └─ startBridgeServer({ config, services })
       ├─ createBridgeMcpHandler(services)
       ├─ node:http server (loopback)
       └─ per request → new McpServer → register 17 tools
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
       ├─ assertPermission(...)              # read/write/git.read/agent.run
       ├─ resolveWorkspacePath(...)          # relative path + blocked + symlink + realpath
       ├─ FileService / GitService
       │   or TaskManager.submit/status/cancel → OpenCodeAdapter
       └─ toolOk / toolError
```

### 2.3 Agent Task Flow

```text
agent_run
  │
  ├─ TaskManager.submit
  │    ├─ workspaceManager.require + agent.run permission
  │    ├─ concurrency/task limit check
  │    ├─ generate task_<uuid>, immediately return a running snapshot
  │    └─ background adapter.run
  │
  └─ OpenCodeAdapter
       ├─ spawn(opencode, fixed arguments, cwd=workspace root, shell=false)
       ├─ parse JSON line by line: text / tool_use / error / step_finish
       ├─ accumulate only text and tool names; tool arguments/output do not enter results
       ├─ timeout/cancellation/overflow → terminate process tree
       └─ completion/failure → TaskManager updates in-memory state
```

## 3. Code Structure

It remains a **modular monolith**: single process, single repository, directories organized by responsibility.

| Module | Responsibility |
| --- | --- |
| `src/cli` | `init`/`setup`/`start`/`status`/`doctor`/`workspace` commands; first-run wizard, presets, and shared services |
| `src/config` | Data directory, v4 schema, v1/v2/v3 migration, load/atomic save, environment variable overrides |
| `src/core/health.ts` | Transport-agnostic `HealthService`; appends capabilities when the Agent is enabled |
| `src/core/workspace` | `WorkspaceManager`, permissions, path safety, workspace types |
| `src/agents` | `AgentAdapter`, registry, OpenCode adapter, process cleanup, TaskManager |
| `src/services/filesystem` | File tree, read, write, patch, find, search, stat; shared walker/output budget |
| `src/services/git` | Read-only Git status/diff/log; repository root validation and Git hardening |
| `src/services/process` | `runCommand` (Git) and `probeCommand` (doctor) |
| `src/mcp` | MCP server factory, HTTP transport, shared service construction, tool registration, result wrapping |
| `src/shared` | Errors, logging, redaction, version constants |
| `src/tunnel` | Official `tunnel-client` release download/verification, `TunnelSupervisor` start/stop and health state |

Future phases add persistence/approval modules within the same process, preserving "one local service + clear module boundaries". Microservices are not introduced until there is an independent scaling requirement.

## 4. WorkspaceManager

- At construction, reads `config.workspaces` and runs `realpathSync.native` on each path, capturing the canonical root.
- Unavailable workspaces do not prevent the service from starting; a short reason is recorded (`path does not exist`, `path is not a directory`, `path is not absolute`, `filesystem root is not allowed as a workspace`).
- `list()` returns MCP-safe summaries: id, name, `rootLabel` (basename), permissions, available, and optional unavailableReason. **No absolute paths.**
- `require(id)` on every call:
  1. Confirms the id is registered and has a canonical root;
  2. `realpath(config.path)` and compares it with the root captured at construction (case-insensitive on Windows);
  3. `stat` confirms it is still a directory;
  4. Returns the canonical root and a copy of the permissions.
- Returns `WORKSPACE_CHANGED` when the root has been moved/replaced/become a link; error messages contain no paths.
- Permission checks are performed by `assertPermission`; Git writes are always denied.

## 5. Path Safety

`src/core/workspace/path-safety.ts` is the single entry point for file/Git paths:

1. **Input normalization**: reject control characters, absolute POSIX/Windows paths, drive-relative paths, UNC, `~`, and `file:` URLs; convert backslashes to `/`; `posix.normalize`; reject `..` traversal.
2. **Blocked paths**: match `security.blockedPaths` before any filesystem access; `.git` components are always blocked.
3. **Root check**: `lstat` the workspace root, reject symlinks/junctions and non-directories; `realpath` must be inside the root.
4. **Per-segment lstat**: reject symbolic links at every existing path component (Windows junctions are also reported as symlinks); intermediate components must be directories.
5. **realpath containment**: the target `realpath` must still be inside the canonical root; with `allowMissing`, validate the nearest existing ancestor.
6. **Return**: `{ absolute, relative }`; `relative` is a POSIX-style workspace-relative path.

Traversal utilities (tree/find/search) re-run path safety before reading each directory; directories that disappear/become links are not recursed into and are marked `truncated`. Blocked paths and `ignoredDirectories` are skipped during traversal.

## 6. FileService

`src/services/filesystem/file-service.ts` provides:

```text
tree(workspaceId, { path?, depth?, maxEntries? })
read(workspaceId, { path, startLine?, maxLines? })
write(workspaceId, { path, content, expectedHash?, createParents? })
patch(workspaceId, { path, expectedHash, edits[] })
find(workspaceId, { pattern, path?, maxResults? })
search(workspaceId, { query, path?, caseSensitive?, maxResults? })
stat(workspaceId, { path, includeHash? })
```

### 6.1 Reading

- `readFile` first `lstat`s to confirm a regular file and size ≤ `maxFileBytes`, then reads; it checks the size again after reading.
- Content containing NUL bytes is treated as binary (`BINARY_FILE`).
- `splitLinesWithEndings` preserves each line's original `\r\n` / `\n` / `\r`; `file_read` returns the original line endings between selected lines, but excludes the final selected line's ending, so a multi-line `oldText` can be used with `file_patch`.
- `sha256` is the full-file hash; `maxOutputBytes` truncates by complete lines.
- `totalLines` is the logical line count; a trailing newline does not produce an extra empty line.

### 6.2 Writes and Patches

- `write` requires `filesystem.write=allow`.
- Existing files must provide `expectedHash` matching the current full content; supplying `expectedHash` for a new file fails.
- `patch` requires `expectedHash` and performs literal replacements in order; empty `oldText`, zero matches, and multiple matches (without `replaceAll`) each produce an error; no file is written when the content is unchanged.
- Atomic write: temporary file in the target directory (`0600`) → write → `fsync` → close → attempt chmod to the original mode/`0644` → re-resolve target and verify hash → `rename`.
- On failure, close the handle and best-effort delete the temporary file; no partially written target is left behind.
- Existing file mode is preserved on a best-effort basis; chmod semantics are limited on Windows.
- There are no delete/move/rename tools.

### 6.3 Tree, Find, Search

- Shared `walkWorkspace`: does not follow symlinks/junctions, skips blocked/ignored entries, and limits visited entries/depth/result count.
- `tree` returns directories and files; symlinks are listed as entries but not recursed into; directories sort first.
- `find` returns only regular files; glob matches relative paths; patterns without `/` match the basename.
- `search` is a literal substring search, case-insensitive by default; skips binary/oversized files and links; returns line/column/preview.
- All three use `OutputBudget` to limit JSON output bytes; when truncated, they return a complete subset of results with `truncated: true`.

## 7. GitService and Process Runner

### 7.1 `runCommand`

`src/services/process/run.ts`:

- `spawn(command, args, { shell: false, windowsHide: true, stdio: pipe })`.
- Fixed argument arrays; no shell string interpolation.
- stdout/stderr limited separately (default 256 KiB / 64 KiB); on overflow, `SIGKILL` the child process and mark `*Truncated`.
- Timeout (default 10s) sends `SIGKILL` and marks `timedOut`.
- Closes stdin; supports empty stdin (SHA-256 empty-tree calculation).
- ENOENT/startup failure throws `BridgeError` (`COMMAND_NOT_FOUND` / `COMMAND_START_FAILED`).
- Used only by Git; no arbitrary command tools.

### 7.2 GitService

- Every operation first calls `workspaceManager.require()` + `assertPermission(workspace, "git", "read")`.
- `verifyRepositoryRoot`: checks that `.git` is not a symlink; the realpath of `git rev-parse --show-toplevel` must equal the workspace root.
- Computes the empty-tree OID: a fixed constant for SHA-1; `git hash-object -t tree --stdin` with empty stdin for SHA-256.
- Fixed commands, no shell, `-C <root>`, sanitized env, literal pathspec, empty attribute source, ext-diff/textconv/color disabled, submodules ignored.
- `status` parses branch/ahead/behind and rename `origPath` from porcelain v1 `-z`; output overflow fails outright.
- `diff` uses `--cached` to separate staged changes; `maxBytes` is further constrained by `maxOutputBytes`; truncation sets `truncated: true`.
- `log` uses NUL-separated four fields (hash/author/date/subject), without email addresses; incomplete output sets `truncated: true`.
- Error mapping: `NOT_A_GIT_REPOSITORY`, `GIT_ROOT_MISMATCH`, `GIT_COMMAND_FAILED`, `GIT_OUTPUT_TOO_LARGE`, `PERMISSION_DENIED`; no absolute paths or raw stderr exposed.

## 8. Agent Layer and TaskManager

- `AgentAdapter` is the only execution interface: `id`, `name`, `mode`, `run(request)`. Future adapters do not change the MCP tool schema.
- `AgentRegistry` registers adapters and descriptors; when `enabled=false` the list item remains, but `get()` returns `AGENT_DISABLED`.
- Current `OpenCodeAdapter`:
  - Fixed arguments `run --standalone --format json --agent <plan|build> --archived --title ... -- <prompt>`; does not pass `--auto`.
  - `spawn` uses `shell: false`, `cwd=workspace root`, `windowsHide`; POSIX uses a separate process group.
  - Parses JSON lines: `text` accumulates text, `tool_use` records only tool names, `error` maps to `AGENT_PROVIDER_ERROR`.
  - Final text is limited by `maxOutputBytes`; the raw event stream has a separate 32 MiB limit.
  - The workspace root is replaced with `<workspace>` in text; error messages are further scrubbed of home directories/whitespace.
  - Timeout, cancellation, and output overflow call `killProcessTree`; Windows uses `taskkill /T /F`, POSIX uses a process-group `SIGKILL`.
- `TaskManager` is an in-memory state machine: `running → succeeded | failed | cancelled`.
  - On submission, re-runs `WorkspaceManager.require` and checks `agent.run`.
  - The concurrency limit comes from `agents.opencode.maxConcurrent`; there is no queue.
  - Task IDs are `task_<uuid>`; snapshots contain no prompt, absolute paths, session id, or pid.
  - Partial text and tool names can be polled; final output is subject to limits.
  - At most 100 tasks, with completed tasks evicted after 1 hour; `shutdown()` cancels running tasks and waits at most 5 seconds.
- The child-process environment removes `AGENT_BRIDGE_*`, `CONTROL_PLANE_API_KEY`, `NODE_OPTIONS`, `NODE_PATH`, `BUN_OPTIONS`, and the actual variable name specified by `authTokenEnv` in the configuration; provider credentials are preserved.
- The Agent still runs under the user's OS permissions and is not a sandbox; `plan` only restricts OpenCode tools, not its file-read scope.

## 9. MCP Layer and Stateless Design

- `createBridgeMcpHandler(services)` uses the `createMcpHandler` factory.
- **A new `McpServer` is created for every HTTP request**; tool registration happens inside the factory.
- Shared services: `WorkspaceManager`, `FileService`, `GitService`, `AgentRegistry`, `TaskManager`, `HealthService`.
- The application layer keeps no per-connection session state; file/Git tool calls do not depend on the previous call; Agent tasks are linked by explicit task id.
- Success result: `content[0].text` + `structuredContent`; error result: `isError: true` + `{error:{code,message}}` in `content[0].text`.
- Error messages go through the absolute-path fallback scrubbing in `tool-result.ts`; the service layer also keeps error messages path-free (Agent output is model data and gets separate root replacement).
- `maxToolInputElements=10,000`; input schemas are strict and unknown fields are rejected.

## 10. Configuration v4 and Migration

- `version: 4`; adds `agents.opencode`, `agent.run`, `tunnel.runtimeKey`, and `tunnel.command`.
- v1/v2/v3 are only used for in-memory migration: v1 adds default workspace/security/Agent; v2 adds the Agent and `agent.run=deny`; v3 discards `runtimeKeyEnv` and sets `runtimeKey` empty.
- Merely loading an old configuration does not rewrite disk; `setup`/`saveConfig`/`workspace add/remove` write v4.
- `saveConfig` runs `parseConfig` first, then atomic write: temporary file + rename; directory `0700`, file `0600` (best effort).
- Strict schema: unknown fields, duplicate workspace ids, invalid permissions, `allowOutsideWorkspace=true`, and invalid Agent/Tunnel configuration are all rejected.
- Environment variable overrides are limited to host/port/log level; `workspace` commands use `loadConfigFile` and do not write environment overrides into the configuration.
- `tunnel.runtimeKey` is a plaintext local convenience mode; it does not enter logs/health/MCP output, but the same user can read the configuration.
- `.npmrc` pins the public npm registry; `bun.lock` contains no internal registry URLs.

## 11. Key Designs and ADRs

### ADR-001: Use the Official MCP TypeScript SDK v2

**Decision**: `@modelcontextprotocol/server@2.4.0`, `@modelcontextprotocol/node@2.1.2`, and `@modelcontextprotocol/client@2.4.0` for tests.

**Rationale**: Implements MCP `2026-07-28` and 2025-era stateless compatibility; provides `createMcpHandler`, `registerTool`, `toNodeHandler`, and Host/Origin validation.

**Consequences**: SDK upgrades require regression testing on both modern/legacy paths; already verified with Vitest and Inspector 2.17.0.

### ADR-002: Stateless MCP Handler

**Decision**: Create a new `McpServer` for every HTTP request; share process-level services.

**Rationale**: Remote clients may reconnect/retry/be rescheduled by the Tunnel; Phase 1 tools do not depend on connection state.

**Consequences**: Cannot rely on "the previous call"; long Agent tasks need explicit task IDs (see section 8) and future persistence (see section 13).

### ADR-003: Pure `node:http` + `toNodeHandler`

**Decision**: Do not introduce Express/Hono/Fastify.

**Rationale**: There are only two routes, `/mcp` and `/health`; precise control over Host/Origin, security headers, timeouts, body size, and shutdown flow is required.

**Consequences**: New endpoints must be explicitly routed; do not introduce implicit wildcards.

### ADR-004: Modular Monolith

**Decision**: Single process, single repository, directories organized by domain; CLI and MCP share config/core/services.

**Rationale**: Local tool deployment cost is low; splitting services too early adds IPC, lifecycle, and permission complexity.

**Consequences**: File/Git access must go through service interfaces; modules must not read each other's internal state directly.

### ADR-005: Loopback by Default and Enforced

**Decision**: `server.host` accepts only the four loopback values; environment variable overrides are revalidated too.

**Rationale**: Phase 1 still has no TLS, user system, or strong authentication; remote access should be accomplished by the Tunnel making outbound connections.

**Consequences**: The service cannot be exposed to the public internet through configuration; future direct remote access requires TLS, authentication, authorization, and auditing.

### ADR-006: Host/Origin Always Enforced; Token Is an Additional Layer

**Decision**: `/mcp` and `/health` always validate Host/Origin; the token is validated after that; `/health` does not require a token.

**Rationale**: Host/Origin reduces DNS rebinding/browser cross-origin risk; the token is an optional local shared secret. It has been verified that `tunnel-client` v0.0.21 uses the authority of `MCP_SERVER_URL` as the local Host, so the default loopback configuration works.

**Consequences**: The token is not multi-user authorization; Host/Origin must not be relaxed for the Tunnel.

### ADR-007: Strict JSON Configuration; Local Convenience Mode Allows the Tunnel Key on Disk

**Decision**: `config.json` uses a strict schema. `server.authTokenEnv` remains an environment variable name; `tunnel.runtimeKey` is stored in plaintext for single-user local convenience, but never enters logs/health/MCP output.

**Rationale**: Target users do not want to set environment variables or run tunnel-client manually; in a single-user local scenario, the convenience of a `0600` configuration file takes priority over the strict rule of "keys never touch disk".

**Consequences**: `config.json` becomes a sensitive file and must not be committed/shared; Windows ACL is not a strong guarantee; if multi-user/production use is needed later, it should move to the system credential store or per-session input.

### ADR-008: `start` Supervises tunnel-client

**Decision**: When `tunnel.enabled=true`, `start` starts/stops `tunnel-client`; `--local` starts only Bridge. `tunnel.runtimeKey` is stored directly in the local configuration and passed via the child-process environment at startup.

**Rationale**: Target users want "one command to start" and do not want to manually set `CONTROL_PLANE_API_KEY`, `MCP_SERVER_URL`, and similar variables. In a single-user local scenario, plaintext configuration buys significantly lower operational cost.

**Consequences**: Child-process lifecycle, proxy/CA, health state, and unexpected exits must be managed; `tunnel-client` is not downloaded/restarted automatically. The key does not enter logs/health/MCP output, but the same user can read the configuration file.

### ADR-009: Configuration Versioning and In-Memory Migration

**Decision**: v2 introduces `workspaces`/`security`, v3 introduces `agents`/`agent.run`, and v4 introduces `tunnel.runtimeKey`/`tunnel.command`; older versions are migrated in memory only at load time, and the current version is written on save.

**Rationale**: Workspaces, security limits, Agent, and Tunnel configuration need persistence; rejecting old configurations outright would break existing users, while automatic disk rewriting would make a "read-only load" have side effects.

**Consequences**: Old users upgrade on their first `setup`/`workspace add/remove`; v3's `runtimeKeyEnv` cannot recover the key value and requires re-entry; future configuration changes continue to bump the version.

### ADR-010: Workspace Root + Relative Paths + Canonical Revalidation

**Decision**: Tools accept only paths relative to a registered workspace root; before every operation, `WorkspaceManager.require()` re-runs `realpath` on the root; paths are `lstat`ed segment by segment, rejecting symlinks/junctions, and the final realpath must still be inside the root.

**Rationale**: A single allowlisted root + relative paths is more controllable than "arbitrary absolute paths + prefix string checks"; canonical revalidation can detect root moves/replacements.

**Consequences**: Cross-workspace paths, absolute paths, and links are unsupported; manually configured relative-path workspaces are unavailable; TOCTOU remains a residual risk.

### ADR-011: Hash-Conflict Writes + Atomic Replacement + No Deletion

**Decision**: Overwriting an existing file requires `expectedHash`; writes use a same-directory temporary file + `fsync` + target/hash recheck + `rename`; no delete/move/rename tools are provided.

**Rationale**: Remote calls may retry or run concurrently; unconditional overwrites would silently lose user changes. Atomic replacement avoids half-written files. Deletion is high risk and is not provided in Phase 1.

**Consequences**: Callers must first obtain the hash via `file_stat`/`file_read`; concurrent writes fail and require a retry; there is no "truncate file" semantic (empty content is still a file).

### ADR-012: Read-Only Git + Empty Attribute Source

**Decision**: Implement only status/diff/log; fixed arguments, sanitized env, `--literal-pathspecs`, `--no-ext-diff`, `--no-textconv`, `--ignore-submodules=all`, `--attr-source=<empty-tree>`, and `-c safe.directory=<canonical workspace root>`; the workspace must be the exact repository root.

**Rationale**: Clean filters configured in the repository can execute commands during status/diff; an empty attribute source blocks such filters. Exact root matching prevents operating on a parent repository. The per-workspace `safe.directory` entry supports repositories whose `.git` was created by another local account (for example a sandbox) without trusting arbitrary paths or reading global Git config.

**Consequences**: eol/working-tree-encoding/diff attributes are disabled; diffs may show raw bytes; Git versions/configuration/child-process cleanup remain residual risks; the registered root's ownership is trusted by the explicit `safe.directory` entry.

### ADR-013: Static Workspace Permissions; Per-Operation Approval Still Unimplemented

**Decision**: Workspace permissions are only `allow`/`deny` for `filesystem.read/write`, `git.read`, and `agent.run`; writes are explicitly enabled via CLI `--write`, and the Agent via `--agent`; there is no per-request approval and no delete permission.

**Rationale**: Approval must be bound to a specific operation/arguments/workspace/validity period and requires task/audit/UI support; providing a testable static boundary first avoids building a "fake approval".

**Consequences**: Callers with write permission can directly overwrite unblocked files; workspaces with `agent.run` can let OpenCode perform local operations; finer-grained control must wait for later phases, and static allow must not be treated as approval.

### ADR-014: OpenCode as the First AgentAdapter

**Decision**: Integrate via `opencode run --standalone --format json --agent <plan|build>`; `plan` by default, `build` must be explicitly configured; do not pass `--auto`.

**Rationale**: The CLI's JSON lines provide text, tool names, and error events, and Bridge can own the lifecycle; `--standalone` lets the CLI own its server child process, making it easier to terminate the whole process tree. Compared with calling an unstable internal HTTP API directly, the CLI contract is easier to test at the process level.

**Consequences**: The adapter depends on the arguments and event format of `opencode-cli 2.4.4`; upgrades require rerunning real tasks. `build` auto-approves file and shell tools in non-interactive mode and must be treated as local code execution.

### ADR-015: In-Memory TaskManager, Asynchronous Task ID

**Decision**: `agent_run` immediately returns `task_<uuid>`; status/output are polled via `agent_task_status`; tasks are kept in memory only, at most 100, with completed tasks evicted after 1 hour; `shutdown` cancels running tasks.

**Rationale**: The Tunnel has a 120-second absolute deadline, and the Bridge HTTP request timeout is 30 seconds; long tasks cannot occupy a synchronous request. The Phase 2 first slice avoids introducing SQLite/migrations first and stays testable.

**Consequences**: Restarts lose task history; no cross-process recovery; no event stream/approval; Phase 3 needs persistence and must mark incomplete tasks `interrupted`, without automatically retrying operations with side effects.

### ADR-016: Agent Process Tree, Environment, and Output Boundaries

**Decision**: Fixed arguments, `shell: false`, workspace cwd; remove Bridge/tunnel secrets and Node/Bun injection variables; terminate the process tree on timeout/cancellation/overflow; expose only final text and tool names, replacing the workspace root; do not log prompts/output.

**Rationale**: The Agent is a high-privilege local execution surface; Bridge must at least prevent its own token leakage, limit output, and clean up child processes.

**Consequences**: Windows `taskkill /T` and POSIX process-group cleanup are best effort; OpenCode still runs with user permissions and may read files outside the workspace; output redaction is not DLP.

## 12. Request Lifecycle Examples

### `file_read`

1. `POST /mcp` passes Host/Origin/token.
2. A `McpServer` is created per request and calls the `file_read` handler.
3. `FileService.read` → `workspaceManager.require` (root revalidation) → `assertPermission(read)`.
4. `resolveWorkspacePath` normalizes/checks blocked/does per-segment lstat/realpath.
5. `lstat` regular file, size check, read, binary check, hash, line splitting, output budget.
6. Returns `content`/line numbers/hash/truncated; no absolute paths.

### `git_status`

1. Passes through the transport layer as above.
2. `GitService.status` → `require` → `assertPermission(git.read)`.
3. Checks that `.git` is not a symlink; the realpath of `git rev-parse --show-toplevel` exactly matches the workspace root.
4. Computes the empty-tree OID; runs the hardened `git status`.
5. Parses porcelain `-z`; output overflow fails; returns branch/ahead/behind/files.

### `agent_run`

1. Passes through the transport layer as above.
2. `TaskManager.submit` → `workspaceManager.require` → `assertPermission(agent.run)`.
3. Checks `maxConcurrent` and the task count limit; generates `task_<uuid>` and a snapshot, immediately returning `running`.
4. Calls `OpenCodeAdapter.run` in the background: fixed arguments, `shell: false`, cwd set to the canonical workspace root, sanitized env.
5. Parses JSON line by line: text/tool names/errors; workspace root replacement; timeout/cancellation/overflow terminates the process tree.
6. `agent_task_status` returns the in-memory snapshot; `agent_task_cancel` triggers the AbortSignal and terminates the process tree.
7. On Bridge shutdown, `TaskManager.shutdown()` cancels running tasks and waits at most 5 seconds.

## 13. Remaining Tasks/Approval and Future Persistence

The Phase 2 first slice has implemented the in-memory TaskManager and OpenCode adapter, but still has:

- No per-operation approval. `agent.run` is a workspace-level switch; `build` auto-approves OpenCode tools.
- No task event stream; clients can only poll complete snapshots.
- No queueing; reaching the concurrency limit immediately returns `AGENT_BUSY`.
- No persistence/crash recovery; restarts lose tasks; Phase 3's SQLite must mark incomplete tasks as `interrupted` and must not automatically retry operations with side effects.
- No Agent OS sandbox; OpenCode can read files outside the workspace and can execute shell commands in `build` mode.
- No multi-Agent scheduling/fairness; the registry reserves the interface but only OpenCode is registered.
- The Tunnel still has a **120-second absolute request deadline**; the asynchronous task model cannot replace task persistence.

The specific approval schema, event format, and SQLite migration are **undecided** until the corresponding phase is designed.

## 14. Known Limitations

- No TLS, no multi-user, no fine-grained authorization; the token is a single shared secret.
- No local rate limiting, audit logs, or alerting.
- No persistence; workspace registrations remain in the configuration after a process restart, but task/session state is lost.
- No file delete/move/rename; Bridge does not expose arbitrary command/shell tools, but OpenCode `build` may execute shell commands.
- The Agent is not an OS sandbox: `plan` only restricts OpenCode tools, not its read scope; `build` auto-approves file and shell tools.
- Per-operation approval, task event streams, task persistence, and multiple Agents remain unimplemented.
- Path validation has TOCTOU; hard links are not explicitly rejected; other Windows reparse points/Unicode normalization are not fully covered.
- Read-only Git hardening disables attributes, which may affect eol/encoding/diff attributes; Git versions/configuration/child-process cleanup remain residual risks.
- Agent process-tree cleanup and output redaction are best effort; the model/provider may persist prompts and file contents.
- The local body limit defaults to 4 MiB (`max(4 MiB, 2×maxFileBytes)`), smaller than the Tunnel's 10 MiB envelope; `requestTimeout` is 30 seconds, shorter than the Tunnel's 120-second deadline.
- Under Bun 1.3.10, `runtime.node` is the Node-compatible version emulated by Bun, not the host Node version.
- The macOS/Linux configuration/path/Agent logic has unit tests, but no full runtime smoke test; Windows is the primary platform.
