# Changelog

All notable changes to Agent Bridge are documented here.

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
