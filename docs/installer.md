# Windows Installer (v0.8.0)

**Status: ✅ Locally built and silently installed to a temporary per-user directory; ✅ GitHub Actions built the installer and published the `v0.8.0` GitHub Release on 2026-12-04; ⚠️ clean-Windows VM install, desktop-shortcut/first-run browser smoke, and uninstall data-preservation are still manual.** The installer is a per-user Windows packaging layer; it does not change configuration v6 or the **27 / 33 / 39** MCP tool counts.

> **v0.8.1 note:** the source version and installer defaults are bumped to `0.8.1` for the Desktop Handoff project-identity patch. The build/install evidence in this document is from `0.8.0`; a `0.8.1` installer has **not** been rebuilt or verified in this working tree.

## 1. Scope

`AgentBridgeSetup-0.8.0-x64.exe` installs under `%LOCALAPPDATA%\Programs\Agent Bridge` without administrator rights and creates:

- `AgentBridgeTray.exe` and its `.config`;
- `app.ico` and `agb.cmd`;
- `bridge\node.exe` (Node.js 22.19.0 x64);
- `bridge\tunnel-client.exe` (official tunnel-client release, pinned);
- `bridge\cloudflared.exe` (official companion from the same pinned release);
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
- network access to the Node.js and tunnel-client release assets, or local `-NodeExePath` / `-TunnelClientExePath` / `-CloudflaredExePath` overrides. When using local binaries, also provide `-NodeLicensePath` and `-TunnelClientLicensePath` unless the build can fetch the upstream license; the build fails rather than silently omitting a license. For a local tunnel-client, `cloudflared.exe` must be supplied or present beside it.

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

- **Manual run** (`workflow_dispatch` from the Actions tab): runs `bun run build` and `bun run check`, builds the setup, and uploads it with `SHA256SUMS.txt` as a workflow artifact.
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
| Installer compile | ✅ Inno Setup 6.7.4 built `build\installer\AgentBridgeSetup-0.8.0-x64.exe`, 48,950,795 bytes; SHA-256 `8ac6ef70f8bb9aed4852e01022bcec1266530ce7aafc32e8e5a5e02601056cd9` |
| Silent per-user install | ✅ Installed to a temporary directory with `AGENT_BRIDGE_HOME`/port overrides; installed Node 22.19.0, tunnel-client 0.0.22, cloudflared 2026.10.2; config created; payload `start --local --control-stdio` returned version 0.8.0, `/health` 200, `/ui` 200, shutdown exit 0 |
| GitHub Actions installer build | ✅ Run 47301324434 (manual artifact) and run 47306130740 (`v0.8.0` release) completed; the release contains `AgentBridgeSetup-0.8.0-x64.exe` (48,951,802 bytes; GitHub asset digest `sha256:47522137a04935ef4255b159cdf58e5ce58d6b54bff9c502688bb394e072d080`) and `SHA256SUMS.txt`; output remains unsigned |
| Node and tunnel-client integrity | ⚠️ Node ZIP and tunnel-client ZIP SHA-256 were verified manually against official sums; the build's own download path could not be exercised because the environment proxy returns 407 |
| Tray build/tests | ✅ `dotnet build` 0 warnings/errors; `dotnet vstest` 24/24 passed |
| Clean Windows install without Node/tunnel-client | ❌ Not yet executed (payload contains both; temporary install used this machine) |
| Desktop shortcut and first-run Setup page | ❌ Not yet executed |
| Uninstall keeps `%APPDATA%\agent-bridge` | ❌ Not executed (uninstaller not run to avoid deleting the temporary install) |
| Code signing/auto-update | ❌ Not implemented |

Do not claim the installer is signed, verified on a clean machine, or auto-updating until the corresponding checks have actually run.
