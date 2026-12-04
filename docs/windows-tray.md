# Windows Tray (v0.8.0)

**Status: ✅ Implemented and locally verified for the Windows control channel and process supervisor; ⚠️ the WinForms menu itself was not clicked through in the automated verification; the v0.8.0 installer was built and silently installed to a temporary per-user directory, but clean-VM install and uninstall data-preservation are still unverified.** The tray is an optional, Windows-only companion. It does not add MCP tools or configuration fields, and it keeps Agent Bridge **v0.8.0**, configuration **v6**, and the **27/33/39** tool counts unchanged.

## 1. Purpose and Scope

The tray lets a user start, stop, restart, and monitor Agent Bridge from the Windows notification area instead of keeping a terminal open:

- start `agent-bridge start --ui --control-stdio` as a hidden child process;
- open the existing local Web UI in the default browser with the per-start token;
- show running/stopped/failed/tunnel state from `/health`;
- stop the child through the control channel, with a Windows Job Object fallback;
- optionally start at login for the current user;
- keep the bridge configuration and workspace administration in the existing CLI/Web UI surfaces.

Implemented in this slice:

| Area | Implementation |
| --- | --- |
| Core control channel | `--control-stdio`, one tab-separated ready line, `shutdown` command, stdin EOF shutdown |
| Tray shell | C# WinForms `NotifyIcon` + `ContextMenuStrip`, no main window |
| Process lifecycle | Hidden `node.exe dist/index.js start --ui --control-stdio --keep-running-on-tunnel-failure`; Windows Job Object with `KILL_ON_JOB_CLOSE` |
| UI access | Default browser opens the loopback UI URL; URL/token validated before opening; `--open-ui` can reopen the existing tray from a shortcut |
| Status | `/health` polling every 5 seconds; tunnel state in the tray tooltip/menu |
| Settings | Tray-only `settings.ini` for `node.exe`, `dist/index.js`, optional data home; never stores the UI token |
| Login startup | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, opt-in, no administrator rights |
| Installer | v0.8.0 per-user Inno Setup package with bundled Node/tunnel-client/cloudflared, desktop shortcut and data-preserving uninstall |

Explicit non-goals in v0.8.0:

- No embedded WebView2/browser window; the UI opens in the default browser.
- No code signing, auto-update, Windows service, or embedded browser (the v0.8.0 installer is unsigned and data-preserving).
- No approval badge, task/session management, or approval actions in the tray.
- No attach/control of a manually started `agb start` instance.
- No macOS/Linux tray; the tray is Windows-only.
- No new MCP tools, configuration fields, or Tunnel exposure.

## 2. Architecture

```text
AgentBridgeTray.exe (per-user WinForms app)
  ├─ single-instance Mutex (Local\AgentBridgeTray)
  ├─ Tray menu: Open UI / Status / Start / Stop / Restart
  │              Start at login / Settings / Last error / Exit
  ├─ spawn: node.exe "<dist/index.js>" start --ui --control-stdio
  │    ├─ stdout: AGENT_BRIDGE_READY <tab-separated fields>
  │    ├─ stdin:  shutdown
  │    └─ Windows Job Object: kill the child tree if the tray exits
  ├─ GET http://127.0.0.1:<port>/health (no token) every 5s
  └─ Open UI: default browser at http://127.0.0.1:<port>/ui/#token=...

Agent Bridge (unchanged headless service)
  └─ /mcp, /health, /ui, /api/rpc
```

The tray never starts `tunnel-client` or OpenCode directly. `agb start` continues to own those child processes. The tray only supervises the Bridge process.

## 3. Control Channel

`agent-bridge start --control-stdio` keeps stdout for a single machine-readable line and writes normal logs to stderr. It does not print the human startup banner, so the UI URL/token is not duplicated in logs.

```text
AGENT_BRIDGE_READY\t1\t<appVersion>\t<mcpUrl>\t<healthUrl>\t<uiUrl>\t<tunnelState>\n
```

- `uiUrl` is empty when `--no-ui` is used. The tray always passes `--ui`.
- `uiUrl` contains the per-start token in the URL fragment (`#token=...`).
- `mcpUrl`, `healthUrl`, and `uiUrl` must be loopback HTTP endpoints; the tray rejects anything else before opening the UI.
- stdin accepts `shutdown`; the process also shuts down on stdin EOF, which happens when the tray exits or crashes.
- The tray tries `shutdown` first, waits up to 10 seconds, then terminates the Job Object/process tree.
- The normal `agb start` (without `--control-stdio`) is unchanged.

The protocol is deliberately small and versioned; it is not an MCP tool and is not exposed over the network.

## 4. Build and Run

Prerequisites:

- Windows 10/11 x64;
- Node.js >= 22.12 on PATH, or the bundled `<install>\bridge\node.exe` (the installer provides it);
- .NET Framework 4.8 (included with Windows 10 1903+ and Windows 11);
- .NET SDK to build the tray (the end user does not need the SDK);
- `bun run build` so `dist/index.js` and `dist/web` exist.

```powershell
bun run build
bun run tray:build
dotnet test desktop/windows-tray/tests/AgentBridgeTray.Tests/AgentBridgeTray.Tests.csproj -c Release

# Run the built tray
desktop\windows-tray\bin\Release\net48\AgentBridgeTray.exe
```

The tray auto-detects Node and the bridge entry in common locations:

1. `NODE_EXE` / `AGENT_BRIDGE_ENTRY` environment overrides;
2. the bundled `<tray directory>\bridge\node.exe` and `<tray directory>\bridge\dist\index.js` (installer layout);
3. `%ProgramFiles%\nodejs\node.exe` and the Node.js PATH entries;
4. `%APPDATA%\npm\node_modules\agent-bridge\dist\index.js` for a global/linked install;
5. a repository checkout discovered by walking up from the tray executable and checking `package.json` plus `dist\index.js`;
6. the tray Settings dialog.

A tray-local settings file is written only when the user confirms Settings or the first-run dialog:

```text
%APPDATA%\AgentBridgeTray\settings.ini
  node=C:\Program Files\nodejs\node.exe
  entry=C:\...\agent-bridge\dist\index.js
  dataHome=            # optional; sets AGENT_BRIDGE_HOME for the child
```

`AGENT_BRIDGE_TRAY_HOME` can override the tray settings directory for portable/testing use. It does not affect the Bridge data directory; use `dataHome` or `AGENT_BRIDGE_HOME` for that. An autostart registry entry launches the tray without this environment override unless the user's login environment provides it.

The tray passes `AGENT_BRIDGE_HOME`, `AGENT_BRIDGE_PORT`, and other inherited environment variables to the Bridge. If `AGENT_BRIDGE_PORT` is set, `/health` and the UI use that port.

### 4.1 Start at login

The **Start at login** menu writes one value under:

```text
HKCU\Software\Microsoft\Windows\CurrentVersion\Run
  AgentBridgeTray = "<absolute tray exe path>" --autostart
```

No administrator rights are required. Unchecking the menu removes the value. The registry value contains an executable path, not a token or runtime key. Windows 11 may place the new icon in the notification-area overflow; the user can pin it.

## 5. Tray Behavior and Error Handling

- **Single instance**: a second `AgentBridgeTray.exe` shows a message and exits; the existing tray keeps ownership.
- **Start**: the tray validates the Node/entry paths, starts the hidden child, and waits up to 30 seconds for the ready line.
- **Stop**: sends `shutdown`, closes stdin, waits up to 10 seconds, and then terminates the Job Object. A forced stop is a crash-style stop for Bridge tasks; the next Bridge start applies normal task/ChangeSet recovery.
- **Restart**: stops and starts with the current settings.
- **Unexpected exit**: the tray marks the bridge failed; **Last error...** shows the last CLI error line from stderr (not the token-bearing ready line).
- **Missing configuration**: the child exits with the CLI "Config not found" message; run `agb setup` in a terminal first.
- **Port in use**: the child exits with the `EADDRINUSE` message; the tray does not attach to another instance.
- **Settings change**: saving Settings restarts the Bridge.
- **Exit**: hides the icon, stops the Bridge, closes the Job Object, and exits.
- **Logs**: stdout is parsed only for the ready line; stderr is kept in a bounded in-memory ring for the Last error dialog and is never written to disk by the tray.

## 6. Security Boundaries

- The tray runs as the current user (`asInvoker`) and has no network listener.
- It only talks to loopback `/health` and opens a validated loopback `/ui` URL.
- The UI token is held in memory by the tray, passed only to the default browser, and is not written to `settings.ini`, registry values, logs, or the tray menu/tooltip. The browser may retain the URL in its history; this is the same residual exposure as manually opening the printed URL.
- The control channel is a private stdin/stdout pipe between the tray and the child; it is not a TCP port. The ready line is treated as sensitive.
- The Job Object contains the Bridge and its tunnel/Agent descendants; closing it prevents orphan processes. A tray crash therefore stops the tree.
- The tray does not read or edit `config.json`, does not manage tunnel keys, and does not bypass approvals or workspace permissions.
- The tray does not expose `/ui` or `/api` through the Tunnel. The Web UI remains loopback-only.
- This is not multi-user isolation or OS sandboxing. A same-user process can read the tray/UI memory or browser history, and the Bridge/approval/task stores remain plaintext local files.

## 7. Verification

Environment: Windows 10.0.26100, Node.js 22.19.0, Bun 1.3.10, .NET SDK 10.0.302, targeting .NET Framework 4.8. Verification date: 2026-12-04.

| Item | Result | Evidence |
| --- | --- | --- |
| Control channel serialization/commands | ✅ | `tests/unit/control-stdio.test.ts`: 7 tests (ready line, empty UI, invalid fields, once-only ready, shutdown, EOF, dispose) |
| Real CLI control channel | ✅ | `tests/integration/control-stdio-cli.test.ts`: launches the CLI, receives the ready line, sends `shutdown`, exits 0; also verifies tolerant tunnel failure keeps `/health` up |
| Tray build | ✅ | `dotnet build ... -c Release` with an alternate output path: 0 warnings/0 errors; default `bin\Release\net48` was locked by a pre-existing tray process during this run |
| Tray unit tests | ✅ | `dotnet vstest` on the alternate build: 24/24 passed (protocol, settings, autostart, supervisor start/stop, malformed ready, timeout, early exit, missing Node, command-line/bundled Node, argument check) |
| Process-level tray smoke | ✅ | v0.7.0 evidence: started `AgentBridgeTray.exe` with a temporary data home and port; `/health` returned `agent-bridge 0.7.0`; force-killing the tray removed the child |
| Tray menu interaction | ⚠️ | The menu items were built but not clicked through in automated verification; perform a manual Open UI/Stop/Restart/Start at login smoke on Windows |
| macOS/Linux tray | ❌ Not applicable | Windows-only .NET Framework/WinForms |
| Installer build/signing/auto-update | ⚠️/❌ | v0.8.0 installer was built with Inno Setup 6.7.4 and silently installed to a temporary per-user directory; clean-VM install, uninstall data-preservation, and code signing/auto-update remain unverified/not implemented. |

## 8. Known Limitations

- .NET Framework 4.8 is the target; this is a Windows component, not a cross-platform runtime.
- The tray and installer are unsigned; SmartScreen may warn on first launch. The installer is per-user and does not auto-update.
- The tray owns its Bridge instance. It cannot recover the UI token from a manually started Bridge; stop the terminal instance first.
- Settings changes require a restart; there is no live config watching. The local Setup UI applies Tunnel/Workspace/Agent/Desktop changes in-process, but server/security/approvals/logging changes still require a restart.
- The tray does not show approval counts or allow approve/deny; use the local Web UI for that.
- The tray icon is drawn at runtime and may be scaled by Windows at high DPI; the executable/shortcut use `app.ico`.
- A forced stop (10-second timeout) is a crash-style stop; startup recovery applies.
- A same-user process can still read the pipe/memory/browser history; the tray does not create a new isolation boundary.
