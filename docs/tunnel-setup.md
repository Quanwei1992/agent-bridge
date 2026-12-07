# Secure MCP Tunnel Setup (Simplified Mode)

This document explains how to connect Agent Bridge to ChatGPT using OpenAI Secure MCP Tunnel. The current implementation has **`agent-bridge start` supervise `tunnel-client`**: you only enter the tunnel details on first run, and afterwards a single command starts everything.

Verification status: local `tunnel-client v0.0.21` has been detected; auto-install has been verified against the official `v0.0.22` release; the v0.8.0 installer was built with the pinned `tunnel-client`/`cloudflared` and silently installed to a temporary directory, but clean-VM install and online Tunnel/ChatGPT remain unverified. The current environment has no real tunnel ID, runtime key, or account permissions. Do not claim that it is "connected".

## 1. The Simplest Flow

### 1.0 Installer / Setup UI (v0.8.0)

The Windows installer bundles the official `tunnel-client` executable. After install, the tray opens the local UI; the **Setup** page can set Tunnel ID, runtime key, proxy, and workspace without a terminal. Saving applies the tunnel config through an in-process reload: the local HTTP server and UI token stay the same, and a bad key leaves the UI available for correction.

The runtime key is write-only in the UI and is stored in the plaintext local `config.json`; it is not returned by `setup.status`, `/health`, logs, or MCP responses.

### 1.1 CLI Preparation

- Create a tunnel in the OpenAI Platform and obtain the tunnel ID.
- Create a Restricted API key with **Tunnels Read + Use** permission (the runtime key).
- Install `tunnel-client`, or let Bridge download it automatically:

```powershell
agb tunnel install
```

Auto-install does the following:

- Reads the latest GitHub release (currently `v0.0.22`)
- Downloads the ZIP for the current platform
- Verifies SHA-256 against the official `SHA256SUMS.txt`
- Extracts the `tunnel-client` executable and, on Windows, the official `cloudflared.exe` companion; it does not execute any other file in the archive
- Writes `%APPDATA%\agent-bridge\bin\tunnel-client.exe` and, when present in the release, `cloudflared.exe` beside it
- Updates `tunnel.command` in an existing configuration

Install a specific version or force an update:

```powershell
agb tunnel install --release v0.0.22
agb tunnel install --force
```

If a matching version already exists, it is used directly by default; `--force` downloads and verifies it again.

`agb setup` first looks for a bundled `<install>\bridge\tunnel-client.exe` or a previously installed `%APPDATA%\agent-bridge\bin\tunnel-client.exe`; it downloads the official release only when no usable local copy exists. An explicitly configured `tunnel.command` is always kept.

> Auto-install verifies `SHA256SUMS.txt`, not Sigstore or code signing. If you need stronger assurance, verify the release provenance and hashes yourself.

### 1.2 First Start

```powershell
bun src/index.ts start
```

The first run asks:

```text
Use Secure MCP Tunnel? [y/N] y
Tunnel ID: tunnel_xxx
Runtime key: ******
Proxy (optional):
Add a workspace now? [y/N] y
Workspace path [C:\current\dir]: C:\project
Workspace preset [readonly/review/write/coding] [review]:
Enable OpenCode Agent? [y/N]:
```

setup always downloads/reuses the official `tunnel-client`; the OpenCode path is detected automatically and the corresponding prompt is skipped.

When it finishes:

- The configuration is written to `config.json` (v5)
- Bridge starts
- `tunnel-client` starts
- `Ctrl+C` stops both

After that you only need:

```powershell
bun src/index.ts start
```

Local-only mode:

```powershell
bun src/index.ts start --local
```

### 1.3 Non-Interactive Setup

```powershell
bun src/index.ts setup `
  --yes `
  --tunnel-id "<tunnel-id>" `
  --runtime-key "<runtime-key>" `
  --workspace "C:\project" `
  --preset coding
```

## 2. Configuration File

`config.json` is located at `%APPDATA%\agent-bridge\config.json` by default.

```json
{
  "version": 5,
  "tunnel": {
    "provider": "openai",
    "enabled": true,
    "tunnelId": "tunnel_xxx",
    "runtimeKey": "<runtime-key>",
    "command": "D:\\Tools\\tunnel-client.exe",
    "proxy": ""
  }
}
```

Notes:

- When `tunnel.enabled=true`, `start` launches `tunnel-client`; `--local` still starts only Bridge.
- `tunnel.runtimeKey` is a plaintext local secret. It is only suitable for single-user local use; do not commit or share `config.json`.
- `tunnel.command` must be an executable file, not an npm-generated `.cmd` shim; do not add `run` yourself, because Bridge executes `tunnel-client run --health.listen-addr 127.0.0.1:0`. The default `"tunnel-client"` is resolved to the bundled install first, then `%APPDATA%\agent-bridge\bin`, then PATH; an explicit path is used as-is.
- When `tunnel.proxy` is non-empty, `start` sets `CONTROL_PLANE_HTTP_PROXY` only. The local MCP channel (`127.0.0.1`) stays direct; sending it through a global `TUNNEL_CLIENT_HTTP_PROXY` would block the startup probe.
- You do not need to set variables such as `CONTROL_PLANE_API_KEY`, `CONTROL_PLANE_TUNNEL_ID`, or `MCP_SERVER_URL` manually; Bridge sets them internally when launching the child process.

## 3. Status After Start

`agent-bridge start` prints:

```text
Agent Bridge 0.8.1
  MCP:    http://127.0.0.1:8765/mcp
  Health: http://127.0.0.1:8765/health
  UI:     http://127.0.0.1:8765/ui/#token=...   # served by default; --no-ui disables
  Tunnel: running (tunnel-client running)
  Tunnel UI: http://127.0.0.1:<random port>/ui
```

`Tunnel UI` is the local management interface of `tunnel-client` and binds to loopback only. The port is assigned randomly on each start by `--health.listen-addr 127.0.0.1:0`, and Bridge reads it via `--health.url-file` before printing it. The UI shows control-plane poll status, logs, and metrics; `Tunnel: running` only means the child process is alive, not that the control plane is connected. The Agent Bridge `UI:` line is a different local page served by Bridge on its own port; it is not the tunnel-client UI and must not be exposed through the Tunnel.

Health states:

| state | Meaning |
| --- | --- |
| `disabled` | `tunnel.enabled=false` or `start --local` |
| `starting` | `tunnel-client` is starting |
| `running` | The child process has started |
| `failed` | Startup failed or the process exited unexpectedly |
| `stopped` | Stopped |
| `unavailable` | No supervised state (normally should not occur) |

If `tunnel-client` exits unexpectedly, Bridge keeps running locally and does not restart it automatically. Check `agent-bridge status` or `/health`.

## 4. Data Path

```text
ChatGPT
  │ HTTPS
  ▼
OpenAI Secure MCP Tunnel
  │
  ▼
tunnel-client (local child process, started by start)
  │ local HTTP
  ▼
Agent Bridge  http://127.0.0.1:8765/mcp
```

When using the Tunnel, the following content passes through OpenAI:

- File contents, batch reads, workspace context (AGENTS.md/README/explicit files), search results, Git diffs/show/log/ref lists
- Written content, ChangeSet plans/conflicts/results, and approval ids/parameter hashes passed as tool arguments/errors
- Agent prompts and model output, task logs/results, task summaries, and session summaries/messages
- Task/session ids and tool parameters/errors

Task logs/results are persisted locally and may contain model output, file content, or prompt fragments; the prompt itself is not persisted by Bridge. When the Agent is enabled, prompts and the content OpenCode reads/sends are also sent to the configured model provider. Local approval records, task/session files, ChangeSet journals/backups, and trash stay on the local disk unless their content is explicitly included in a tool argument/response.

The local Web UI is **outside** this data path. `tunnel-client` is configured for `/mcp`; `/ui` and `/api` are loopback-only and must not be exposed through the Tunnel. The UI token is not a tunnel credential.

## 5. Limits

Tunnel side:

| Limit | Value |
| --- | --- |
| Tunnels per workspace/organization | 1,000 |
| MCP request rate | 600 requests/minute |
| Serialized request/response envelope | 10 MiB |
| Absolute request deadline | 120 seconds |
| Pending requests per tunnel | 1,000 |

Bridge side:

| Limit | Value |
| --- | --- |
| `/mcp` request body | `max(4 MiB, 2 × security.maxFileBytes)`; 4 MiB by default |
| `file_read` output | 256 KiB by default |
| `file_read_batch` | At most 50 files; total content bounded by `security.maxOutputBytes` |
| `workspace_context` | 64 KiB default (`security.maxContextBytes`), also clamped by `maxOutputBytes` |
| `file_apply_changes` | `maxBatchChanges` 50 / `maxBatchBytes` 4 MiB by default |
| Agent prompt | Maximum 16,384 characters |
| Agent timeout | 600 seconds by default |
| Agent output | 1 MiB by default |
| Task logs | 100 entries per page (MCP), 16 KiB per event |
| Session messages | 100 messages per page; 16 KiB per message; 256 KiB per page |
| Task list | Summaries only (no `output`); up to 100 per page |
| Request timeout | 30 seconds |
| Git child-process timeout | 10 seconds |

Agent tasks are asynchronous: `agent_run` immediately returns a task id, and `agent_task_status` polls, avoiding the Tunnel's 120-second deadline.

## 6. Troubleshooting

| Symptom | Possible cause | Action |
| --- | --- | --- |
| `TUNNEL_CLIENT_NOT_FOUND` | `tunnel.command` cannot be found | Change it to the actual `.exe` path, or install it on PATH |
| `TUNNEL_CONFIG_MISSING` | Tunnel ID or runtime key is empty | Run `agent-bridge setup` |
| Tunnel state `failed` | Wrong key/tunnel ID, network/proxy, insufficient permissions | Check Platform permissions, tunnel ID, proxy, and CA |
| `Tunnel: running` but ChatGPT creation/probing fails | The child process is alive, but the control-plane poll fails (commonly 403/network errors) | Open `Tunnel UI` or `/health/control-plane`; check the proxy and the runtime key's Tunnels **Read + Use** |
| `Ready: startup catalog pending` / local MCP probe hangs | A global proxy is applied to the local MCP channel | Use `tunnel.proxy`; Bridge only sets `CONTROL_PLANE_HTTP_PROXY`. If running `tunnel-client` manually, use `--control-plane.http-proxy`, not global `--http-proxy` |
| `/mcp` 401 | Bridge has a local token configured, but `tunnel-client` does not send the header | Run `start` again; Bridge injects it automatically |
| `/mcp` 403 | Host/Origin mismatch | Keep `MCP_SERVER_URL=http://127.0.0.1:8765/mcp`; do not relax `allowedHosts` |
| 407 | Corporate proxy | Configure `tunnel.proxy` or `CONTROL_PLANE_HTTP_PROXY`; do not proxy the loopback MCP channel |
| ChatGPT cannot find tools | Tunnel not running, ChatGPT workspace not linked, propagation delay | Call `tools/list` locally first, then check Tunnel status |

Do not use `tunnel-client --log.http-raw-unsafe`; it may log complete MCP payloads, Authorization headers, tokens, and file contents.

## 7. Online Verification Status

| Item | Status |
| --- | --- |
| `tunnel-client v0.0.21` install/version | ✅ Local |
| `start` launches an actual `tunnel-client run` | ✅ Local | Exits with code 1 when using an invalid dummy ID, as expected |
| Bridge + `tunnel-client` child-process management (fake) | ✅ Unit tests |
| Real tunnel ID/runtime key | ❌ Unverified |
| ChatGPT discovers/calls the current tools | ❌ Unverified |
| macOS/Linux runtime | ⚠️ Partial |

Online verification requires an account with Tunnels Read + Use, a real tunnel ID, and a runtime key. Until it has actually been performed, do not describe starting the local `tunnel-client` as "ChatGPT is connected".
