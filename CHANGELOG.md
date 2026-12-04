# Changelog

All notable changes to Agent Bridge are documented here.

## 0.6.0 — 2026-12-04

### Added

- Limited local Web UI on the same loopback process/port as MCP: approvals center, health/workspace/task/session monitoring, and live workspace registration/permission administration.
- Per-start UI token in the URL fragment, browser `sessionStorage`, JSON-only `/api/rpc`, Host/Origin checks, CSP, and no CORS.
- UI workspace administration applies changes live through `WorkspaceManager.applyConfig()`; deletion never deletes workspace files and is blocked while active tasks/sessions exist.

### Changed

- Configuration remains v6; the UI adds no MCP tools or configuration fields. Tool counts remain 27/33/39.

### Limitations

- The UI is not an audit system or a multi-user console; it has no TLS, file editing, Agent prompt submission, task cancellation, or Tunnel exposure.
- The frontend has no automated component/E2E harness; browser verification is manual.

## 0.7.0 — 2026-12-04

### Added

- Optional **Windows tray** (`desktop/windows-tray`): C# WinForms `NotifyIcon` supervisor targeting .NET Framework 4.8, with Open UI, status, start/stop/restart, settings, last-error, and opt-in start-at-login menu items.
- `agent-bridge start --control-stdio`: a private, line-based stdin/stdout control channel that emits one `AGENT_BRIDGE_READY` handshake and accepts `shutdown` (stdin EOF also stops).
- Tray supervision uses a Windows Job Object with `KILL_ON_JOB_CLOSE` to prevent orphaned Bridge/tunnel/Agent processes.
- Tray local settings for `node.exe`, `dist/index.js`, and an optional Bridge data home; the per-start UI token is never persisted.
- `bun run tray:build` and `bun run tray:test`; Windows process-level smoke and 18 C# unit tests.

### Changed

- Version bumped to 0.7.0; configuration remains **v6** and the MCP tool surface remains **27 default / 33 Agent-or-Desktop / 39 both**.
- No new MCP tools or configuration fields.

### Limitations

- The tray is unsigned and has no installer, code signing, auto-update, embedded browser, approval badge, or Windows service mode.
- The tray cannot attach to a manually started Bridge or recover its UI token.
- WinForms menu interaction was not automated; only the process-level tray/Job Object smoke was executed.
- The tray is Windows-only; macOS/Linux tray support is not implemented.

## 0.5.0 — 2026-12-04

### Added

- **Partial Desktop Handoff**: six MCP tools (`agent_desktop_status`, `agent_native_session_create`, `agent_native_session_set_draft`, `agent_native_session_open`, `agent_native_session_info`, `agent_native_session_handoff`).
- Official OpenCode Desktop local service discovery and HTTP Basic authentication; no isolated `opencode serve` instance is started.
- Native OpenCode session creation without model inference.
- Non-inference pending input via `resume:false` + `delivery:"queue"`; content is queued, not written to the composer.
- Desktop navigation request via `opencode://session/<ses_id>`; navigation and confirmation are reported separately.
- Bounded native assistant-result and inbox reads with path redaction.
- Workspace Markdown fallback under `.agent-bridge/handoffs/<handoffId>.md` when `filesystem.write=allow` and `desktop.draft` permits it.
- Configuration v6: `agents.opencode.desktop` and workspace `desktop` permissions (`create`, `draft`, `open`, `read`). v5 files migrate in memory with all desktop permissions denied.
- `bridge_health.desktopHandoff` capability snapshot based on the actual probe.
- `--desktop-handoff` for `workspace add`/`workspace set`; `setup --desktop-handoff`/`--desktop-command`; `doctor` desktop check.

### Changed

- Tool surface: **27 default**, **33 with the Agent or Desktop Handoff**, **39 with both**.
- Version bumped to 0.5.0; configuration version is 6.
- Native session status now reports a never-run session with creation timing as `idle`; `unknown` is reserved for responses with no session timing.

### Limitations

- OpenCode Desktop 2.4.4 has no public API for writing an existing native session's composer draft or for confirming navigation.
- `native_queue` is the default; queued content is not editable in place and is delivered the next time the session runs.
- The experimental `new-session` deep link is disabled by default because it puts full prompt content in a URL and does not create a native session with a title.
- Real Desktop UI acceptance, macOS/Linux desktop, multiple-window/server scenarios, and online Tunnel/ChatGPT remain unverified.
