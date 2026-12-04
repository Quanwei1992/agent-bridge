# Windows Installer (v0.8.0)

**Status: ⚠️ Scripts implemented and partially exercised (staging, production dependencies, Node/tunnel-client execution checks); the final Inno Setup compile and clean-VM install still need a machine with Inno Setup 6 and network access (or local license/binary overrides). A GitHub Actions workflow is included but has not been executed in this repository yet.** The installer is a per-user Windows packaging layer; it does not change configuration v6 or the **27 / 33 / 39** MCP tool counts.

## 1. Scope

`AgentBridgeSetup-0.8.0-x64.exe` installs under `%LOCALAPPDATA%\Programs\Agent Bridge` without administrator rights and creates:

- `AgentBridgeTray.exe` and its `.config`;
- `app.ico` and `agb.cmd`;
- `bridge\node.exe` (Node.js 22.19.0 x64);
- `bridge\tunnel-client.exe` (official tunnel-client release, pinned);
- `bridge\dist` (server and built Web UI);
- `bridge\node_modules` (production dependencies only);
- `bridge\package.json`, `LICENSE`, and the Node/tunnel-client license files.

Desktop and Start Menu shortcuts launch `AgentBridgeTray.exe --open-ui`. A post-install launch is optional.

The installer does **not**:

- install a Windows service, WebView2, or a code-signing certificate;
- auto-update itself;
- expose `/ui` or `/api` through the Tunnel;
- delete `%APPDATA%\agent-bridge` or `%APPDATA%\AgentBridgeTray` on uninstall.

## 2. Build

Prerequisites:

- Windows 10/11 x64;
- Bun >= 1.3 and the repository dependencies;
- .NET SDK for the tray;
- Inno Setup 6 (`ISCC.exe`);
- network access to the Node.js and tunnel-client release assets, or local `-NodeExePath` / `-TunnelClientExePath` overrides. When using local binaries, also provide `-NodeLicensePath` and `-TunnelClientLicensePath` unless the build can fetch the upstream license; the build fails rather than silently omitting a license.

```powershell
bun install
bun run build
bun run tray:build
bun run installer
```

`installer/build.ps1` verifies the Node and tunnel-client SHA-256 checksums, stages a timestamped directory under `build\installer\`, installs production dependencies with Bun, and invokes Inno Setup. It never recursively deletes staging directories; old staging directories are retained and can be removed by the user.

Output:

```text
build\installer\AgentBridgeSetup-0.8.0-x64.exe
```

The script prints the setup SHA-256.

### 2.1 GitHub Actions

`.github/workflows/installer.yml` runs the same build on a `windows-latest` runner:

- **Manual run** (`workflow_dispatch` from the Actions tab): runs `bun run check`, builds the setup, and uploads it with `SHA256SUMS.txt` as a workflow artifact.
- **Tag push** (`v*`): does the same after requiring the tag to match the `package.json` version, then attaches both files to a GitHub Release.

The workflow pins Bun 1.3.10 and installs Inno Setup 6 with Chocolatey when the runner image does not provide it. Node/tunnel-client downloads and SHA-256 verification remain in `installer/build.ps1`. The output is still unsigned, and a successful CI build is not a clean-machine install test.

## 3. First Run

1. The installer writes a default v6 `config.json` only when the target config does not already exist. It runs the bundled Node with `dist/index.js init` and checks the exit code.
2. The tray starts `node.exe dist/index.js start --ui --control-stdio --keep-running-on-tunnel-failure`.
3. The tray opens the local UI with the per-start token.
4. With no workspace configured, the UI opens the **Setup** page. Tunnel, workspace, Agent, and Desktop Handoff changes are applied through an in-process service reload; the HTTP listener and UI token stay the same.

The runtime key is entered only in the Setup page, is stored in the plaintext local v6 config, and is never returned by `setup.status`, `/health`, logs, or MCP responses.

## 4. Upgrade and Uninstall

- Re-running the installer preserves an existing `config.json` and user data.
- The uninstaller removes the installation directory and the `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\AgentBridgeTray` autostart value.
- It intentionally leaves `%APPDATA%\agent-bridge` (config, approvals, tasks, sessions, handoffs, ChangeSet journals/trash) and `%APPDATA%\AgentBridgeTray` settings. Remove those manually only after confirming they are no longer needed.
- The installer and tray are unsigned; SmartScreen may warn.

## 5. Verification Checklist

| Item | Status |
| --- | --- |
| Installer scripts and payload layout | ⚠️ Partial run: staging, production dependency install, and Node/tunnel-client `--version` checks passed with local binaries; Inno Setup 6 was not installed, so no setup EXE was produced |
| GitHub Actions installer build | ⚠️ Workflow added; not yet executed in this repository |
| Node and tunnel-client checksum verification | ⚠️ Script implemented; release downloads could not be exercised because the environment proxy returns 407 |
| Tray build/tests | ✅ | Alternate-output `dotnet build` 0 warnings/errors; `dotnet vstest` 24/24 passed. Default `bin\Release\net48` was locked by a pre-existing tray process during this run. |
| Clean Windows install without Node/tunnel-client | ❌ Not yet executed |
| Desktop shortcut and first-run Setup page | ❌ Not yet executed |
| Uninstall keeps `%APPDATA%\agent-bridge` | ❌ Not yet executed |
| Code signing/auto-update | ❌ Not implemented |

Do not claim the installer is signed, verified on a clean machine, or auto-updating until the corresponding checks have actually run.
