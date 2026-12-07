# Agent Bridge

Agent Bridge is a local-first MCP bridge service: it lets ChatGPT access your local project files, bounded project context, and read-only Git information through Secure MCP Tunnel, and delegates coding tasks to a local OpenCode instance.

> **One-line flow**: Install Agent Bridge (Windows installer or source) → create a Tunnel and runtime key in the OpenAI Platform → run the installer's local Setup page or `agb setup` → start the service → create a custom MCP server in ChatGPT → use it.

> Current version: **0.8.1**. A patch release on top of 0.8.0 that fixes Desktop Handoff project identity resolution: OpenCode project ids can change after `git init`/the first commit, and the loaded `/api/location` hint can stay stale. Bridge now validates the created session against the canonical workspace root and `GET /api/project` before queueing input. The 0.8.0 feature set (Windows installer, bundled Node/tunnel-client/cloudflared runtime, local Setup, limited local Web UI, partial Desktop Handoff) is described below.

## 0. What Is New in 0.8.1

- **Desktop Handoff project identity fix**: OpenCode 2.4.x project ids can change after `git init`/the first commit while `/api/location` keeps a stale loaded project. Bridge treats the location hint as advisory, canonicalizes the workspace root, creates the native session with an explicit canonical `location.directory`, re-reads the session, and validates its directory and `projectID` through `GET /api/project` (including Git subdirectories and worktrees) before queueing input.
- **Safe failure diagnostics**: a project/directory mismatch blocks the queue write, preserves the created native session id, and returns path-free `expectedProjectId`/`actualProjectId`/`actualDirectory` values (labels plus fingerprints) with `recoveryAttempted`/`recoveryResult`. No second session, no session deletion, and no automatic OpenCode location reload/eviction.
- **Status transparency**: `agent_desktop_status` reports `projectHintId`, `projectStale`, and `projectAmbiguous` instead of silently presenting a stale project id as authoritative.
- **Verified locally**: a real OpenCode Desktop 2.4.5 handoff created the session in the root-commit project, queued one inbox item, kept `executionTriggered:false`, and an idempotent replay returned the same handoff/session without a second queue item. Test baseline: 56 files / 505 tests.
- **No configuration or tool-surface change**: still configuration v6 and 27/33/39 tools. The 0.8.1 installer has not been rebuilt in this working tree; installer evidence below is from 0.8.0.

## 0.1 What Is New in 0.8.0

- **Single Windows installer**: `AgentBridgeSetup-0.8.0-x64.exe` installs per-user under `%LOCALAPPDATA%\Programs\Agent Bridge`, creates a desktop shortcut, and bundles Node 22 and the official `tunnel-client`/`cloudflared`.
- **Bundled runtime**: the installed app does not require Node.js or a separately installed tunnel-client. The tray detects `<install>\bridge\node.exe`, and the app resolves `<install>\bridge\tunnel-client.exe` before `%APPDATA%\agent-bridge\bin` and PATH.
- **UI Setup from zero**: a new Setup page writes the same v6 `config.json` as the CLI and can configure Tunnel ID/runtime key/proxy, a workspace path/preset, OpenCode Agent, and Desktop Handoff. The runtime key is write-only and is never returned by the UI or health.
- **Live config apply**: Setup changes build a fresh `BridgeServices` graph and swap the MCP handler in place, keeping the HTTP listener and per-start UI token. No tray restart or browser re-authentication is required.
- **Safety guard**: applying setup while a task is queued/running is rejected with `BRIDGE_BUSY`; server/security/approvals/logging settings are not editable from the UI and still require a process restart.
- **Tunnel degradation**: the tray starts the Bridge with `--keep-running-on-tunnel-failure`, so a bad tunnel key keeps the local UI/health endpoint available for correction.
- **Tool counts and configuration unchanged**: **27 default / 33 with the Agent or Desktop Handoff / 39 with both**; configuration remains **v6**.
- The installer and binaries are **unsigned**; there is no code signing, auto-update, Windows service, TLS, or multi-user isolation. See [`docs/installer.md`](docs/installer.md).

## 0.2 What Was New in 0.7.0

- **Optional Windows tray**: `AgentBridgeTray.exe` runs as a per-user notification-area app and supervises `agent-bridge start --ui --control-stdio`.
- **Tray menu**: Open UI, status, start, stop, restart, start at login, settings, last error, exit.
- **Per-start UI access**: the tray receives the local UI URL/token over a private stdin/stdout control channel and opens it in the default browser. The token is not written to the tray settings, registry, or logs.
- **Process-tree cleanup**: a Windows Job Object with `KILL_ON_JOB_CLOSE` prevents orphaned Bridge/tunnel/Agent processes if the tray exits or crashes; normal Stop uses the graceful control channel first.
- **No configuration change**: configuration remains **v6**; the tray stores only its own `node.exe`/`dist/index.js` paths and optional data home under `%APPDATA%\AgentBridgeTray`.
- **Tool counts unchanged**: **27 default / 33 with the Agent or Desktop Handoff / 39 with both**.
- At 0.7.0 the tray was unsigned and had no installer; v0.8.0 adds the per-user installer described above.
- See [`docs/windows-tray.md`](docs/windows-tray.md) for the protocol, security boundaries, build flow, and verification evidence.

## 0.3 What Was New in 0.6.0

- **Local Web UI**: `agb start` serves `/ui` from the same loopback process and port as `/mcp` and `/health` by default; `--no-ui` disables it.
- **Approvals center**: pending/approved/denied/expired/used lists, details, TTL countdown, **Approve once** and **Deny**. The existing one-shot/TTL/paramsHash semantics are unchanged.
- **Monitoring**: health/tunnel/runtime, workspaces and v6 permissions, task output/logs/result, and Bridge session messages.
- **Workspace administration**: create, rename, change path, delete registration, choose a preset, and edit the full v6 permission matrix from the UI. Changes are saved to `config.json` and applied immediately to subsequent operations via `WorkspaceManager.applyConfig()`; no restart is required. Deletion never deletes files and is blocked while active tasks or non-closed sessions exist.
- **Per-start UI token**: printed only in the `/ui/#token=…` startup URL, stored in browser `sessionStorage`, and required on every `/api/rpc` request. It is not written to config, logs, or `/health`.
- **Browser hardening**: Host/Origin validation, no CORS, JSON-only RPC, CSP with no inline scripts or external assets, `X-Frame-Options: DENY`, and no-store responses.
- **Explicit non-goals**: no file editing, Agent prompt submission, session close, task cancellation, server/tunnel/Agent/approval config editing, audit log, multi-user/TLS, or Tunnel exposure.
- **No configuration version change**: still v6; the UI is a CLI flag, not a config section. Workspace admin edits existing `workspaces` entries only.
- **Tool counts unchanged**: **27 default / 33 with the Agent or Desktop Handoff / 39 with both**.
- See [`docs/web-ui.md`](docs/web-ui.md) for the API, threat model, build flow, and verification evidence.

## 0.4 What Was New in 0.5.0

- **Desktop Handoff (partial)**: six tools — `agent_desktop_status`, `agent_native_session_create`, `agent_native_session_set_draft`, `agent_native_session_open`, `agent_native_session_info`, `agent_native_session_handoff`.
- **Tool counts**: **27 default**, **33 with the Agent or Desktop Handoff enabled**, **39 with both**.
- **Configuration v6**: adds `agents.opencode.desktop` and a workspace `desktop` permission group (`create`, `draft`, `open`, `read`). v5 files migrate in memory with Desktop Handoff disabled and all desktop permissions denied.
- **Official local discovery**: reads `%USERPROFILE%\.local\state\opencode\service.json` (or `XDG_STATE_HOME/opencode/service.json`) and authenticates with HTTP Basic; no isolated `opencode serve` instance is started.
- **Native session creation**: `POST /api/session` creates a session without model inference. The server-generated `ses_...` id is returned only by Desktop Handoff tools; the existing Bridge `ags_` session boundary is unchanged.
- **Non-inference pending input**: `POST /api/session/{id}/prompt` with `resume:false` and `delivery:"queue"` writes to the desktop inbox/queue. It does **not** write the composer and does **not** start the model. Queued input can be sent/removed/reordered in Desktop, but not edited in place.
- **Desktop open**: sends `opencode://session/<ses_id>` to the OpenCode Desktop executable. The result distinguishes `navigationRequested` from `desktopOpened`; 2.4.x has no public acknowledgement, so `desktopOpened` remains false/unconfirmed.
- **File fallback**: when a composer draft is unavailable, writes `<workspace>/.agent-bridge/handoffs/<handoffId>.md` only when `filesystem.write=allow` and `desktop.draft` permits it. This is a file, not a Desktop draft.
- **Bounded native reads**: `agent_native_session_info` returns assistant text (capped/redacted) and tool names, plus inbox counts; it does not return user prompts, tool arguments/output, or absolute paths.
- **Health**: `bridge_health.desktopHandoff` reports the actual probe result; capability discovery is not based on tool registration.

### Desktop Handoff limitations

OpenCode Desktop 2.4.x supports native session creation, inbox queuing, and deep-link navigation, but not composer draft injection or a navigation success callback. Therefore:

- `native_queue` is the default and reliable strategy: the session title and native ID exist, the content is queued, and no model inference happens. The content is not in the composer and is not editable in place.
- `desktop_draft` is opt-in (`agents.opencode.desktop.allowComposerDraftLink=true`) and creates a **new draft tab**, not a native session with a title. Full prompt content enters a URL and may be retained by Desktop/OS logging; it is disabled by default.
- The complete "native session + title + composer content + edit + confirmed open" flow requires an OpenCode upstream API or a Desktop extension. Do not describe it as implemented.

## 0.5 What Was New in 0.4.0

- **27 MCP tools by default** (up from 23): adds `task_list`, `task_logs`, `task_result`, and `task_cancel`.
- **33 tools when `agents.opencode.enabled=true`**: six additional session tools — `agent_session_create`, `agent_session_list`, `agent_session_info`, `agent_session_prompt`, `agent_session_messages`, and `agent_session_close`.
- **Durable task store**: `<dataDir>/tasks/<taskId>/{meta.json,events.ndjson,result.json}`. Metadata and results are written atomically; events are ordered and bounded. No SQLite, no task database.
- **Task queue and lifecycle**: FIFO queue with a global `agents.opencode.maxConcurrent` bound; statuses `queued`, `running`, `awaiting_approval`, `cancelling`, `succeeded`, `failed`, `cancelled`, `timed_out`, and `interrupted`. Optional idempotency keys return the same task for an identical retry and reject a different request with `IDEMPOTENCY_CONFLICT`.
- **Task logs/results/list/cancel**: sequence-based log pagination, bounded results with truncation metadata, newest-first task listing with cursors, and cancellation of queued or running tasks. `task_retry` is not an MCP tool; agent prompts are not stored, so agent tasks are not retryable.
- **Crash recovery**: on restart, tasks left queued/running/awaiting/cancelling become `interrupted` with `TASK_INTERRUPTED`; no task is retried automatically.
- **Bridge-managed sessions**: public `ags_<uuid>` ids map to an internal native `ses_<uuid>`; a session fixes its workspace, agent, and plan/build mode; one queued/running/awaiting/cancelling task is allowed at a time. Messages are Bridge task summaries, not the native agent transcript.
- **Session persistence and reconciliation**: records live under `<dataDir>/sessions`; on restart, interrupted/terminal tasks clear the session back to `active` with `lastTaskStatus`; no auto resume. Corrupt records are skipped and logged.
- **Prompt and native-id boundaries**: prompt text is memory-only and never written to task files, logs, session records, or snapshots. The native `ses_` id is persisted internally but never returned by summaries, info, messages, or task snapshots.
- **No disk pruning**: `maxTasks` and the 1-hour retention only evict in-memory task records. `<dataDir>/tasks` and `<dataDir>/sessions` are not automatically pruned.
- **Health capabilities**: base capabilities now include `task.store` and `task.logs`; the enabled Agent adds `agent.opencode`, `agent.tasks`, and `agent.sessions`.
- **At 0.4.0, still not implemented**: Command profiles/tools, artifacts, audit log, event dispatcher, a complete approval UI, SQLite/task DB, Git write, OS sandbox, multiple agents, and TLS/multi-user. Real OpenCode native-session resume and real ChatGPT invocation remain unverified.

## 1. Architecture at a Glance

```text
Your computer
  ├─ Agent Bridge (local MCP service + optional local Web UI)
  ├─ tunnel-client (started by Agent Bridge)
  └─ OpenCode (optional local coding Agent)
          │
          │ outbound HTTPS
          ▼
OpenAI Secure MCP Tunnel
          │
          ▼
ChatGPT (custom MCP server / plugin)
```

All tool calls go through the local MCP server. Workspace roots are registered in configuration; tools accept only workspace-relative paths and return no absolute host paths. Tasks and sessions are durable local files, not a database:

```text
<dataDir>/tasks/<taskId>/meta.json       # status, timing, bounded output/tools, error
<dataDir>/tasks/<taskId>/events.ndjson   # ordered lifecycle/text/tool events
<dataDir>/tasks/<taskId>/result.json     # terminal result (written on completion)
<dataDir>/sessions/<sessionId>.json      # public id, native id, title, mode, status
```

## 2. Preparation

### 2.1 Local Environment

- Windows 10/11 (the primary verified platform)
- Node.js >= 22.12, Bun >= 1.3
- Git (required for `git_status` / `git_diff` / `git_log` / `git_show` / `git_branch_list`)
- A local project directory, for example `C:\projects\my-app`
- OpenCode CLI (optional; required for the Agent)

The OpenCode desktop app usually includes the CLI; Agent Bridge detects it automatically:

```text
opencode-cli / opencode on PATH
%APPDATA%\ai.opencode.desktop\cli\<version>\opencode-cli.exe
```

### 2.2 ChatGPT and OpenAI Platform

Custom MCP servers are primarily available to ChatGPT Business / Enterprise / Edu on the web, and the account needs permission to create MCP servers. Creating a Tunnel and runtime key happens in the OpenAI Platform:

- Create/edit Tunnels: Tunnels **Read + Manage**
- Run `tunnel-client` and select a Tunnel in ChatGPT: Tunnels **Read + Use**

Ask your workspace administrator if you do not have those permissions. See [`docs/tunnel-setup.md`](docs/tunnel-setup.md) for the platform flow.

## 3. Install

### 3.1 Windows installer

Build or download the per-user installer, then run it:

```text
AgentBridgeSetup-0.8.0-x64.exe
```

It installs under `%LOCALAPPDATA%\Programs\Agent Bridge`, creates a desktop shortcut, and includes Node 22, `tunnel-client`, `cloudflared`, the compiled server/Web UI, and the optional tray. It does **not** require a separate Node.js installation.

To build it from source (requires Inno Setup 6):

```powershell
bun run build
bun run tray:build
bun run installer
# build\installer\AgentBridgeSetup-0.8.0-x64.exe
```

GitHub Actions can also build it: run the **Windows installer** workflow manually from the Actions tab, or push a `v*` tag to build and attach the installer plus `SHA256SUMS.txt` to a GitHub Release. CI runs the same `installer/build.ps1` on a `windows-latest` runner and does not sign the output.

The installer is unsigned; SmartScreen may warn on first run. It does not auto-update or install a Windows service. See [`docs/installer.md`](docs/installer.md).

### 3.2 Source install

```powershell
cd <your agent-bridge repository directory>
bun install
bun run link
```

`bun run link` builds `dist/`, runs `npm link`, and registers two equivalent commands:

```text
agb
agent-bridge
```

Verify:

```powershell
agb --version
agb --help
```

If `agb` is not on PATH, check `npm prefix -g` and add the reported global bin directory (usually `%APPDATA%\npm`) to PATH.

## 4. Setup

### 4.1 Installer / local Web UI first-run

After installing, double-click the desktop shortcut. The tray starts the Bridge and opens the local UI; if no workspace is configured, the UI opens the **Setup** page automatically.

The Setup page can configure:

- Secure MCP Tunnel: enable, Tunnel ID, runtime key (write-only), proxy;
- Workspace: path, name, preset;
- OpenCode Agent: enable, detected CLI, plan/build, model;
- OpenCode Desktop Handoff: enable, detected executable, optional composer draft-link experiment.

Saving applies the changes through an in-process service reload: the HTTP listener and UI token stay the same. Applying while a task is queued/running is rejected. Server/security/approvals/logging changes are not editable here and still require a process restart.

### 4.2 CLI setup

```powershell
agb setup
```

Typical interactive flow:

```text
Use Secure MCP Tunnel? [y/N] y
Tunnel ID: tunnel_xxx
Runtime key: ******
Proxy (optional):
Add a workspace now? [y/N] y
Workspace path [C:\current\dir]: C:\projects\my-app
Workspace preset [readonly/review/write/coding] [review]: coding
Enable OpenCode Agent? [y/N] y
OpenCode model (optional):
```

Notes:

- **Tunnel ID / runtime key**: enter the Platform values; the runtime key should be a Restricted API key with Tunnels Read + Use.
- **tunnel-client**: the installer bundles the official client; a source checkout reuses a bundled/data-directory copy or downloads the official release with SHA-256 verification.
- **Workspace**: optional; you can add one later.
- **OpenCode**: auto-detected; press Enter at model to use OpenCode's default model.
- setup writes configuration **v6**. Existing v1–v5 files are migrated in memory; saving writes v6.

Non-interactive setup is also available:

```powershell
agb setup --yes --tunnel-id "<tunnel-id>" --runtime-key "<runtime-key>" `
  --workspace "C:\project" --preset coding
```

### 4.1 Workspace Presets (v6)

All four presets keep `command.arbitrary=deny`, `command.profiles=deny`, and `git.stage`/`git.commit=deny`.

| preset | FS read | FS write | FS copy | FS move | FS delete | Agent plan | Agent build | Artifact upload |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `readonly` | allow | deny | deny | deny | deny | deny | deny | deny |
| `review` | allow | deny | deny | deny | deny | allow | deny | deny |
| `write` | allow | allow | allow | deny | deny | deny | deny | allow |
| `coding` | allow | allow | allow | approval | approval | allow | approval | approval |

`git.read` and `artifact.read` are `allow` in every preset. `workspace add --write` grants `filesystem.write` **and** `filesystem.copy`; `workspace add --agent` grants only `agent.plan` (not build). The `review` and `coding` presets grant `desktop.create/draft/open/read=allow`; `readonly` and `write` deny them. `workspace add --desktop-handoff` grants the desktop group explicitly, and `workspace set <id> --preset <preset> --desktop-handoff` adds it to an existing preset.

Recommendations:

- Only inspect code: `readonly`
- Let OpenCode review code in plan mode: `review`
- Allow remote file writes and copies: `write`
- Allow file writes plus OpenCode plan, with approvals for moves/deletes and build: `coding`

### 4.2 Add a Workspace Later

```powershell
agb workspace add "C:\projects\my-app" --preset coding
agb workspace list
```

The workspace path must be an existing directory. To use Git tools, register the Git repository root, not a subdirectory.

## 5. Local Approvals

When a workspace policy is `approval`, `file_write`, `file_patch`, `file_apply_changes`, `agent_run`, or `agent_session_prompt` does not execute. It returns `APPROVAL_REQUIRED` with a pending local approval id and a parameters hash. Direct write/patch approvals bind the exact path/content/hash/edit parameters; a ChangeSet approval binds the whole ordered set and is consumed once. Read operations have no approval flow. Review and resolve locally:

```powershell
agb approvals list --status pending
agb approvals show apr_<uuid>
agb approvals approve apr_<uuid>
agb approvals deny apr_<uuid>
```

Then retry the same operation with `approvalId=apr_<uuid>`. The approval is one-shot and is consumed only when the parameters hash matches. The default TTL is 300 seconds; configure `approvals.ttlSeconds` (30–3600) and `approvals.enabled`.

With the local Web UI (served by default), the same pending approvals can be reviewed and approved or denied there. The UI calls the same `ApprovalService`; it does not change the one-shot/TTL/hash rules.

Approvals are stored as plaintext JSON under the Agent Bridge data directory (`<dataDir>/approvals`). They are not encrypted, are not an audit system, and a same-user process — including an unsandboxed Agent — could read or tamper with them. Treat the approval id as a local bearer secret and do not paste it into shared documents.

## 6. Start

```powershell
agb start
```

Normal output looks like:

```text
Agent Bridge 0.8.0
  MCP:    http://127.0.0.1:8765/mcp
  Health: http://127.0.0.1:8765/health
  UI:     http://127.0.0.1:8765/ui/#token=…
  Tunnel: running
  Tunnel UI: http://127.0.0.1:<random port>/ui

Press Ctrl+C to stop.
```

`agb start` starts both the local MCP service and the configured `tunnel-client`. The local Web UI is served by default. Local-only use:

```powershell
agb start --local
agb start --local --no-ui
```

The UI URL is `http://127.0.0.1:<port>/ui/#token=…`. The token fragment is consumed once by the browser and removed from the visible URL. `--no-ui` disables `/ui` and `/api` (they return `404`); `--ui` is accepted as an explicit default. The token is not written to config or logs; normal `start` prints it only in the startup URL, while the tray receives it over the private control pipe.

The `Tunnel UI` printed above is the tunnel-client's own diagnostic page; it is unrelated to the Agent Bridge `UI` page served by default on Bridge's own port.

### 6.1 Optional Windows Tray

Windows users can run the optional tray companion instead of leaving a terminal open. It starts the same headless Bridge with `--ui --control-stdio`, opens the existing local UI in the default browser, and can stop/restart the process from the notification area.

```powershell
bun run build
bun run tray:build
desktop\windows-tray\bin\Release\net48\AgentBridgeTray.exe
```

The installer bundles Node 22, `tunnel-client`, and `cloudflared`; a source checkout still requires .NET Framework 4.8 (included with Windows 10/11) and Node.js on PATH, or paths selected in **Settings**. The tray is unsigned; **Start at login** is opt-in and per-user. It never starts `tunnel-client` or OpenCode directly, never stores the UI token, and does not expose the UI through the Tunnel. See [`docs/windows-tray.md`](docs/windows-tray.md).

Check status:

```powershell
agb status
agb doctor
```

`Tunnel: running` only means the child process is alive; it does not prove the control plane is connected. Check the Tunnel UI or `/health/control-plane` for the control-plane state.

At startup the Bridge also runs **ChangeSet recovery** for `<dataDir>/changesets`, then **task recovery** for `<dataDir>/tasks`, then **session reconciliation** for `<dataDir>/sessions` when the Agent is enabled. Active tasks are marked `interrupted`; sessions are returned to `active` with `lastTaskStatus` or marked `recovery_failed`. Recovery failures are logged without paths and do not prevent the service from starting.

## 7. Create a Custom MCP Server in ChatGPT

Open ChatGPT on the web at <https://chatgpt.com/plugins> and follow the current Plugins / Connectors flow:

1. Add a custom MCP server.
2. Select the linked Tunnel, or paste the `tunnel_id`.
3. For Authentication, select **None** unless your local token flow is configured; `tunnel-client` injects the local token automatically.
4. Read the risk notice and create/install the plugin.

After creation, ChatGPT should discover **27 tools by default**:

```text
bridge_health
workspace_list / workspace_info / workspace_tree / workspace_status / workspace_context
file_read / file_read_batch / file_write / file_patch / file_apply_changes
file_find / file_search / file_stat
git_status / git_diff / git_log / git_show / git_branch_list
agent_list / agent_run / agent_task_status / agent_task_cancel
task_list / task_logs / task_result / task_cancel
```

With `agents.opencode.enabled=true`, six Bridge session tools are also registered, for **33 total**:

```text
agent_session_create / agent_session_list / agent_session_info
agent_session_prompt / agent_session_messages / agent_session_close
```

With `agents.opencode.desktop.enabled=true`, six Desktop Handoff tools are registered. With both switches enabled the server exposes **39 tools**:

```text
agent_desktop_status / agent_native_session_create / agent_native_session_set_draft
agent_native_session_open / agent_native_session_info / agent_native_session_handoff
```

If the tool list is empty, confirm that `agb start` is running, the Tunnel is linked to the current ChatGPT workspace, and the account has Tunnels Read + Use.

## 8. Usage Examples

### 8.1 Inspect a Workspace

```text
@Agent Bridge Show workspace status and collect context for the docs directory,
including AGENTS.md, README files, Git status, and any explicit design files.
```

`workspace_status` revalidates the root live and returns v6 permissions (including the `desktop` group). `workspace_context` returns the optional `workspace` summary (`id`, `name`, `rootLabel`, permissions) on the **first page only**, plus files and pagination cursors. Context content is data, not instructions.

### 8.2 Read Several Files

```text
@Agent Bridge Read these five source files in one batch and summarize their responsibilities.
```

`file_read_batch` accepts up to 50 files and applies a total content budget. A missing/blocked/binary file is reported per entry instead of failing the whole batch.

### 8.3 Preview and Apply a ChangeSet

```text
@Agent Bridge First dry-run this ordered change set:
write "notes/todo.md"; copy "README.md" to "notes/readme-copy.md".
Show conflicts and the expected hashes, then apply it if the plan is clean.
```

`file_apply_changes` supports `write`, `patch`, `copy`, `move`, and `delete` in one ordered set. Use `dryRun: true` to plan without writing. `move`/`delete` may require approval. The operation is per-file atomic but **not** a database transaction: external processes can race, and rollback/recovery are best effort. Deletes are soft-deleted to `<dataDir>/trash/<transactionId>/...`; directories are not deleted recursively.

### 8.4 Inspect Git History

```text
@Agent Bridge Show the last 5 commits, list branches/tags, and read src/index.ts at HEAD.
```

`git_diff` accepts `from`/`to` refs, `statOnly`, and path filters. `git_log` supports a ref, author filter, and cursor pagination. `git_show` reads a file at a resolved commit OID with line range/binary/hash metadata. `git_branch_list` returns branches, remote-tracking refs, and tags without remote URLs.

### 8.5 Run OpenCode Tasks

Plan mode (read-only by default):

```text
@Agent Bridge Run an OpenCode plan task to read README.md and list the main modules.
```

```text
@Agent Bridge List recent tasks, show the logs for the newest one, and return its result.
```

New agent tasks are queued when the global concurrency limit is reached. Use `agent_task_status` or `task_result` to poll, `task_logs` for ordered events, `task_list` for history summaries (it omits output to bound size), and `task_cancel`/`agent_task_cancel` to cancel queued or running work. The task store survives restarts, but a task interrupted by a restart is not retried.

Build mode (local code execution):

```text
@Agent Bridge Run OpenCode in build mode with the coding preset.
```

If `agent.build=approval`, the first call returns `APPROVAL_REQUIRED`; approve it locally and retry with the same prompt, mode, and `approvalId`. OpenCode `build` auto-approves its own file and shell tools in non-interactive `run`; Bridge approval authorizes the task, not each individual OpenCode tool.

### 8.6 Use a Managed Session

```text
@Agent Bridge Create an OpenCode plan session for this workspace, prompt it to inspect
the architecture, then list its messages and close it when idle.
```

`agent_session_create` fixes the workspace, agent, and plan/build mode. `agent_session_prompt` submits one asynchronous task and returns its task id; a second prompt while a task is queued/running/awaiting/cancelling returns `SESSION_BUSY`. `agent_session_messages` returns Bridge task summaries (task id, status, output, tools, error), **not** the native OpenCode transcript. `agent_session_close` requires an idle session. The native `ses_` id is never returned. Real native session resume is not verified.

## 9. Security and Limitations

- The service binds loopback only and validates Host/Origin; the local token is an optional additional shared secret. There is no TLS or multi-user isolation.
- The Web UI is loopback-only and uses a per-start bearer token in the URL fragment. It must not be exposed through the Tunnel. The token also authorizes workspace registration/permission edits plus Tunnel/Agent/Desktop Setup (including replacing the runtime key), so treat it as a local setup/config-admin secret. It lives in terminal output and browser `sessionStorage`; it is not an audit or multi-user authorization system.
- Remote MCP input and workspace content are untrusted. Path validation is not an OS sandbox; TOCTOU and hard-link risks remain.
- ChangeSets are not database transactions; rollback and startup recovery are best effort. If rollback fails, the journal is left for recovery and `ROLLBACK_FAILED` is returned.
- File deletion is a soft delete to local trash, not secure erasure. The trash may contain sensitive content and is not automatically purged.
- Local approvals are plaintext, one-shot, and TTL-bound; there is no approval signature or audit log. The v0.6.0+ Web UI provides a limited local approval center, not an audit or multi-user console. `filesystem.read`, `git.read`, and `artifact.read` are allow/deny only and cannot use approval.
- The Windows installer and tray are unsigned per-user components; there is no code signing, auto-update, embedded browser, Windows service, TLS, or multi-user isolation. The installer keeps `%APPDATA%\agent-bridge` data on uninstall. The tray holds the UI token in memory and hands it to the default browser, so browser history/same-user processes remain residual exposure. It cannot attach to a manually started Bridge or recover that instance's token. The tray does not add an OS sandbox or multi-user isolation.
- The Agent runs with the current user's permissions and may read files outside the workspace. `plan` restricts OpenCode tools, not OS access. `build` is local code execution.
- **Tasks and sessions are persisted as plaintext local files.** Task metadata/results/logs may contain model output, file content, or prompt fragments; prompts themselves are not stored. The native `ses_` session id is persisted internally. Same-user processes can read these files. There is no audit log or encryption.
- Restart recovery marks active tasks `interrupted`; it never retries a task with side effects. `maxTasks`/retention only evict in-memory records; task/session directories are not pruned automatically.
- `git.stage`/`git.commit` and `command.*`/`artifact.*` permissions are reserved configuration fields; no Git write, command, or artifact tools are implemented. `command.arbitrary` is always denied.
- `git_blame`, `git_worktree_list`, `.gitignore`-driven ignore fidelity, and byte-range/streaming reads are not implemented; `ignoredDirectories` is the only ignore rule.
- When using the Tunnel, MCP payloads (file contents, context, diffs, ChangeSet plans, written content, task/session metadata, task logs/results, Agent prompts/output) pass through OpenAI; the model provider also receives Agent input/output. Do not describe the Tunnel path as "data never leaves the machine".
- `tunnel.runtimeKey` is stored in plaintext in the local `config.json` for single-user convenience. Do not commit or share it.
- **Desktop Handoff** reads the OpenCode Desktop service password from the local discovery file; it is never logged or returned. Native `ses_` ids are bearer handles. The native queue is not the composer: queued content will be delivered the next time the session runs, so remove it in Desktop if it is no longer wanted. Full prompt content in the experimental `new-session` deep link may be retained by Desktop/OS logging; that path is disabled by default. The file fallback is plaintext Markdown and is not a Desktop draft.

## 10. Verification Status

Verified locally on 2026-12-04 (Windows):

- `bun run typecheck`: passed
- `bun run lint`: passed, 183 files checked
- `bun run test`: passed, 56 test files / 505 tests
- `bun run build`: passed (server + `dist/web` Vite bundle)
- `dotnet build desktop/windows-tray/AgentBridgeTray.csproj -c Release`: passed, 0 warnings / 0 errors
- `dotnet vstest` on the built tray tests: passed, 24 tests
- Installer: built `build\installer\AgentBridgeSetup-0.8.0-x64.exe` (48,950,795 bytes, SHA-256 `8ac6ef70f8bb9aed4852e01022bcec1266530ce7aafc32e8e5a5e02601056cd9`) with Inno Setup 6.7.4 and locally supplied official Node/tunnel-client/cloudflared binaries.
- Installer silent install: passed to a temporary per-user directory with temporary `AGENT_BRIDGE_HOME`/port; installed Node 22.19.0, tunnel-client 0.0.22, cloudflared 2026.10.2; the installed payload returned the 0.8.0 ready line, `/health` 200, `/ui` 200, and clean shutdown.
- Installer clean-VM install, desktop-shortcut/first-run browser smoke, and uninstall data preservation: not yet executed.
- Process-level Windows tray smoke (v0.7.0 evidence): started the tray with a temporary data home/port, `/health` returned `agent-bridge 0.7.0`, and force-closing the tray removed the child process and health endpoint via the Job Object. **The tray menu items were not clicked through in automated verification.**
- Earlier real OpenCode `plan` and `build` tasks with `opencode-cli 2.4.4` (see [`docs/opencode-adapter.md`](docs/opencode-adapter.md))
- `agb tunnel install`: downloaded the official `v0.0.22`, SHA-256 verification passed
- `agb setup` / `agb start --local` / `doctor`: manually verified
- Desktop Handoff is covered by unit tests plus a real local HTTP integration test with a fake OpenCode service; native create/queue/read/OpenAPI probe and Basic auth are verified.
- The local Web UI is covered by token/static/RPC integration tests and a manual Chromium smoke test: `/ui` shell/CSP, token gate, approval approve/deny, disabled states, and workspace display. Workspace create/update/delete/reload and live permissions are covered by real local HTTP tests; the browser smoke also created a workspace, changed its permissions, saw the live list update without restart, and removed the registration without deleting files. See [`docs/web-ui.md`](docs/web-ui.md).
- A real local MCP E2E against OpenCode Desktop 2.4.4 (temporary config/workspace) returned **58/58 checks**: 33 tools, native session created, `resume:false` queue item with `delivery:"queue"`, inbox count 1, no assistant messages after 3 seconds, idempotent replay without a second queue item, prompt text absent from handoff metadata/logs, and test session deleted via the public API. `openInDesktop` was `false` to avoid stealing focus.
- A real local probe against OpenCode Desktop 2.4.4 returned: server available, `queuedInput: supported`, `composerDraftExistingSession: unsupported`, `desktopOpenConfirmed: unsupported`. The **real Desktop UI** and navigation confirmation are not verified.
- A real Handoff against OpenCode Desktop 2.4.5 on 2026-12-07 verified dynamic project identity: the workspace had a stale `/api/location` hint plus two project records for the same canonical directory (pre-Git and root-commit). `agent_desktop_status` reported `projectStale: true` with `projectHintId`; `agent_native_session_handoff` created the session in the root-commit project, queued exactly one inbox item, kept `executionTriggered: false`, and an idempotent replay returned the same handoff/session without a second queue item. The created session's directory and `projectID` were confirmed through the public API.

Tool schema JSON is larger than v0.4.0; the earlier 35 KB target is not met. Feature tools are gated: six Bridge session tools require the Agent, six Desktop Handoff tools require `agents.opencode.desktop.enabled`.

Unverified:

- Establishing an online Tunnel with a real tunnel ID / runtime key
- ChatGPT actually discovering and calling this project's tools
- Full macOS / Linux runtime
- Independent security review
- A real OpenCode build task through the current approval flow (approval is covered by unit/integration tests with a fake process)
- Real OpenCode native `--session` resume for managed sessions (argument selection is unit-tested; no real resumable session has been exercised)
- Real OpenCode Desktop 2.4.x manual UI acceptance of `agent_native_session_open` / visible `agent_native_session_handoff` (the API handoff was exercised locally, but the deep link and visible UI were not; source-verified deep links only)
- Composer draft write for an existing native session and confirmed Desktop navigation (no public 2.4.x API)

Do not mark online paths that have not actually been executed as "connected".

## 11. More Documentation

| Document | Contents |
| --- | --- |
| [`docs/tunnel-setup.md`](docs/tunnel-setup.md) | Tunnel details, limits, and troubleshooting |
| [`docs/configuration.md`](docs/configuration.md) | v6 configuration fields, data directory, migration, permissions, approvals |
| [`docs/mcp-tools.md`](docs/mcp-tools.md) | Inputs/outputs, approval flow, and error codes for the 27/33/39 tools |
| [`docs/opencode-adapter.md`](docs/opencode-adapter.md) | OpenCode adapter, sessions, mode/approval, and task model |
| [`docs/web-ui.md`](docs/web-ui.md) | Local Web UI scope, RPC API, security model, build, and verification |
| [`docs/security.md`](docs/security.md) | Threat model and residual risks |
| [`docs/architecture.md`](docs/architecture.md) | Architecture, task/session stores, ChangeSet flow, and ADRs |
| [`docs/roadmap.md`](docs/roadmap.md) | Phase 2–4 plans and verification status |

## 12. Developer Appendix

### Run from Source

```powershell
bun install
bun src/index.ts setup
bun src/index.ts start
bun src/index.ts start --local --ui
```

### Global Commands

```powershell
bun run link
agb --version
agent-bridge --version
```

`agb` and `agent-bridge` are equivalent.

### Lockfile

The project-root `.npmrc` pins the public `https://registry.npmjs.org/` and contains no credentials. `bun.lock` is generated against that registry; if a tarball URL is present, it must use the public registry.

### Tests

```powershell
bun run typecheck
bun run lint
bun run test
bun run build
```

### License

MIT, see [`LICENSE`](LICENSE).
