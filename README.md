# Agent Bridge

Agent Bridge is a local-first MCP bridge service: it lets ChatGPT access your local project files and read-only Git information through Secure MCP Tunnel, and delegates coding tasks to a local OpenCode instance.

> **One-line flow**: Install Agent Bridge → create a Tunnel and runtime key in the OpenAI Platform → `agb setup` → `agb start` → create a custom MCP server in ChatGPT → use it.

> Current version: **0.2.0**. Local features are verified; the online Tunnel / ChatGPT path requires your own OpenAI account permissions, and this document does not claim that it "is already connected".

---

## 0. What You Will Set Up

```text
Your computer
  ├─ Agent Bridge (local MCP service)
  ├─ tunnel-client (started by Agent Bridge)
  └─ OpenCode (local coding Agent)
          │
          │ outbound HTTPS
          ▼
OpenAI Secure MCP Tunnel
          │
          ▼
ChatGPT (custom MCP server / plugin)
```

Once set up, you can use ChatGPT to:

- List workspaces registered on this machine
- Read project files
- View Git status / diff / log
- Have OpenCode execute coding tasks (read-only `plan` by default)

---

## 1. Preparation

### 1.1 Local Environment

- Windows 10/11 (the primary verified platform)
- Node.js >= 22.12, Bun >= 1.3
- Git (required for `git_status` / `git_diff` / `git_log`)
- A local project directory, for example `C:\projects\my-app`
- OpenCode CLI (optional; required for the Agent)

The OpenCode desktop app usually includes the CLI; Agent Bridge detects it automatically:

```text
opencode-cli / opencode on PATH
%APPDATA%\ai.opencode.desktop\cli\<version>\opencode-cli.exe
```

### 1.2 ChatGPT Permissions

Custom MCP servers are primarily available to **ChatGPT Business / Enterprise / Edu** and can only be used in **ChatGPT on the web**. Creating and publishing usually require workspace admin/owner rights, or custom MCP permission granted by an administrator.

Personal Pro accounts may only be able to use read/fetch-style connections; your actual workspace permissions take precedence.

Confirm that:

- Your account can **Create plugins with MCPs**
- Your ChatGPT workspace can use custom MCP servers
- You have Tunnel permissions for the target Platform organization

### 1.3 OpenAI Platform Permissions

Tunnels and runtime keys are created in the **OpenAI Platform**, not in ChatGPT.

| Action | Required permission |
| --- | --- |
| Create/edit Tunnels | Tunnels **Read + Manage** |
| Run `tunnel-client`, select a Tunnel in ChatGPT | Tunnels **Read + Use** |

If you are not the owner/RBAC administrator of the Platform organization, ask an administrator to grant the permissions.

---

## 2. Install Agent Bridge

Currently installed from source:

```powershell
cd <your agent-bridge repository directory>
bun install
bun run link
```

`bun run link` does the following:

1. Builds `dist/`
2. Runs `npm link`
3. Registers two equivalent commands:

```text
agb
agent-bridge
```

Verify:

```powershell
agb --version
agb --help
```

If `agb` is not on PATH, check the npm global bin directory:

```powershell
npm prefix -g
```

You usually need to add `%APPDATA%\npm` to PATH.

---

## 3. Create a Tunnel and Runtime Key in the OpenAI Platform

### 3.1 Create a Tunnel

Open:

<https://platform.openai.com/settings/organization/tunnels>

1. Select the target Platform organization
2. Create a Tunnel
3. Copy the `tunnel_id`, which looks like:

```text
tunnel_<32 lowercase letters or digits>
```

This ID is entered later in `agb setup` and in the ChatGPT connector.

### 3.2 Create a Runtime API Key

Open:

<https://platform.openai.com/settings/organization/api-keys>

1. Create a **Restricted API key**
2. Select the **Tunnels Read + Use** permission
3. Copy the key; it is entered later in `agb setup`

Notes:

- Do not use `OPENAI_ADMIN_KEY` as the runtime key; it has excessive permissions and is only suitable for creating/managing Tunnels.
- Do not enter the runtime key in ChatGPT's authentication field.
- Do not expose the runtime key in this document or in screenshots.

### 3.3 Link the ChatGPT Workspace

The Tunnel must be linked to the target ChatGPT workspace; otherwise ChatGPT cannot see it when creating a connector.

In the Platform Tunnel settings:

- Link the Platform organization that created the Tunnel
- Link the ChatGPT workspace that will use it
- If Codex/Responses API will also use it, link the corresponding organization as well

If the Tunnel does not appear in ChatGPT, check this step and the **Tunnels Read + Use** permission first.

---

## 4. Initialize Agent Bridge

Run:

```powershell
agb setup
```

A typical flow:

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

- **Tunnel ID**: the tunnel_id created in the Platform
- **Runtime key**: a Restricted API key with Tunnels Read + Use
- **tunnel-client**: setup always uses the official installation logic; you do not enter a path, and if there is no cache it downloads and verifies SHA-256 automatically
- **Workspace**: optional; setup does not force adding one, and you can use `agb workspace add` later
- **OpenCode**: auto-detects the CLI; press Enter at model to use the default model

### 4.1 Workspace Presets

| preset | File read | File write | Git read | Agent |
| --- | --- | --- | --- | --- |
| `readonly` | allow | deny | allow | deny |
| `review` | allow | deny | allow | allow |
| `write` | allow | allow | allow | deny |
| `coding` | allow | allow | allow | allow |

Recommendations:

- Only want ChatGPT to inspect code: `readonly`
- Let OpenCode perform read-only reviews: `review`
- Allow remote file writes: `write`
- Allow file writes + OpenCode: `coding`

### 4.2 If No Workspace Was Added During setup

```powershell
agb workspace add "C:\projects\my-app" --preset coding
agb workspace list
```

The workspace path must be an existing directory. To use Git tools, provide the Git repository root, not a subdirectory.

---

## 5. Start Agent Bridge

```powershell
agb start
```

Normal output looks like:

```text
Agent Bridge 0.2.0
  MCP:    http://127.0.0.1:8765/mcp
  Health: http://127.0.0.1:8765/health
  Tunnel: running
  Tunnel UI: http://127.0.0.1:<random port>/ui

Press Ctrl+C to stop.
```

`agb start` starts both:

- The local MCP service
- The configured `tunnel-client`

Pressing `Ctrl+C` stops both.

`Tunnel UI` is the local management interface of `tunnel-client`; it binds to loopback only, and the port is assigned randomly by the system on each start. It can show control-plane connection status, logs, and metrics; `Tunnel: running` only means the child process is alive. To see whether the control plane is actually connected, check that UI or `/health/control-plane`.

Local-only use:

```powershell
agb start --local
```

Check status:

```powershell
agb status
agb doctor
```

`doctor` checks the configuration, workspaces, ports, tunnel-client, tunnel key, and OpenCode.

---

## 6. Create a Custom MCP Server in ChatGPT

Open ChatGPT on the web:

<https://chatgpt.com/plugins>

Current official flow:

1. Open **Plugins**
2. Click **+**
3. Select **Add custom MCP server**
4. Enter a name, for example `Agent Bridge`
5. For **Connection**, select **Tunnel**
6. Select the linked Tunnel, or paste the `tunnel_id`
7. For **Authentication**, select **None**
   - If Bridge has a local token configured, `tunnel-client` injects it automatically; ChatGPT does not need to hold it directly
8. Read the risk notice and check the confirmation
9. Select **Create as a plugin**
10. Install the generated plugin

If the UI shows **Connectors** / **Apps** instead of Plugins, use the corresponding custom MCP server entry point; the official name for this path is currently Plugins.

### 6.1 Confirm Tool Discovery

After creation, ChatGPT should discover 17 tools, including:

```text
bridge_health
workspace_list / workspace_info / workspace_tree
file_read / file_write / file_patch / file_find / file_search / file_stat
git_status / git_diff / git_log
agent_list / agent_run / agent_task_status / agent_task_cancel
```

If the tool list is empty:

- Confirm that `agb start` is running
- Confirm `Tunnel: running`
- Confirm that the Tunnel is linked to the current ChatGPT workspace
- Confirm that the account has **Tunnels Read + Use**

---

## 7. Using It in ChatGPT

Start a new conversation, type `@` in the input box, and select the **Agent Bridge** you just created.

### 7.1 List Workspaces

```text
@Agent Bridge List the currently available workspaces and explain the permissions of each.
```

### 7.2 Read a File

```text
@Agent Bridge In the demo workspace, read README.md and summarize the project structure.
```

### 7.3 View Git

```text
@Agent Bridge In the demo workspace, show git status and the last 5 commits.
```

### 7.4 Have OpenCode Execute a Task

```text
@Agent Bridge In the demo workspace, run an OpenCode plan task:
"Read README.md and list the three main modules of the project."
Then poll agent_task_status until the task completes and show the result.
```

`agent_run` is asynchronous and returns a task id immediately; ChatGPT must continue polling with `agent_task_status`.

### 7.5 Modify Files (Caution)

File writes are only allowed when the workspace preset is `write` / `coding`.

OpenCode's `build` mode auto-approves file and shell tools, which is equivalent to local code execution. **Use it only for trusted workspaces**, and do not enable it for untrusted repositories.

---

## 8. FAQ

### The Tunnel Does Not Appear in ChatGPT

Check:

1. Whether the Tunnel is linked to the target **ChatGPT workspace**, not just the Platform organization
2. Whether the current account has **Tunnels Read + Use**
3. Whether the current ChatGPT account can create custom MCP servers
4. Whether you are using ChatGPT on the web (mobile is not supported)
5. Whether `agb start` and `Tunnel: running` are normal

### `agb start` Reports That Port 8765 Is in Use

```powershell
Get-NetTCPConnection -LocalPort 8765 -State Listen
```

Stop the process using the port, or change `server.port` in `config.json`.

### Tunnel Status Is `failed`

Check:

- Whether the Tunnel ID is correct
- Whether the runtime key is valid and has Tunnels Read + Use
- Whether the network/proxy can reach `api.openai.com:443`
- Corporate proxy/CA settings

Reinstall/update tunnel-client:

```powershell
agb tunnel install --force
```

### Tunnel UI Shows `Ready: startup catalog pending`

The local MCP probe is being sent through a global proxy. Agent Bridge only proxies control-plane traffic; if you run `tunnel-client` manually, use `--control-plane.http-proxy`, not global `--http-proxy` / `TUNNEL_CLIENT_HTTP_PROXY`.

### `/mcp` Returns 401

Bridge has a local token configured, but `tunnel-client` did not send the header. Run `agb start` again so Bridge injects it automatically; do not manually enter the token in ChatGPT.

### `/mcp` Returns 403

Host/Origin mismatch. Keep:

```text
MCP_SERVER_URL=http://127.0.0.1:8765/mcp
```

Do not relax `allowedHosts` just to "make the tunnel connect".

### `PERMISSION_DENIED`

The workspace preset does not allow the operation. Use:

```powershell
agb workspace set <id> --preset review
# or
agb workspace set <id> --preset coding
```

### `AGENT_PROVIDER_ERROR`

The OpenCode model is unavailable, restricted by region, or the provider configuration is faulty. First verify in a local terminal:

```powershell
opencode run --model <provider/model> "Reply OK"
```

Then re-enter the model in `agb setup`, or change `agents.opencode.model` in `config.json`.

---

## 9. Security and Limitations

### Where the Runtime Key Is Stored

For local single-user convenience, `tunnel.runtimeKey` is stored directly in:

```text
%APPDATA%\agent-bridge\config.json
```

It is plaintext. Do not commit it to Git, share it, or put it in public backups. Bridge logs, health output, and MCP responses do not include it.

### Tunnel Data Path

When using Secure MCP Tunnel, the following content passes through OpenAI:

- File contents, search results, Git diffs
- Written content
- Agent prompts and model output
- Tool arguments and errors

When the Agent is enabled, prompts and the content read by OpenCode are also sent to the model provider.

### Capabilities Not Present Today

- Per-operation approval
- Task persistence / restart recovery
- Multi-Agent scheduling
- Agent OS sandbox
- TLS / multi-user isolation

OpenCode `plan` is read-only by default; `build` auto-approves file and shell tools. Do not treat `build` as a safe mode.

---

## 10. Verification Status

Verified locally (Windows):

- `bun run check`: 20 test files, 246 tests passed
- Biome: 81 files passed
- `bun run build`: passed
- Real OpenCode `plan` task: read a file and returned the result
- Real OpenCode `build` task: created a file in a temporary workspace
- `agb tunnel install`: downloaded official `v0.0.22`, SHA-256 verification passed
- `agb setup` / `agb start --local` / `doctor`: manually verified

Unverified:

- Establishing an online Tunnel with a real tunnel ID / runtime key
- ChatGPT actually discovering and calling this project's 17 tools
- Full macOS / Linux runtime
- Independent security review

Do not mark online paths that have not actually been executed as "connected".

---

## 11. More Documentation

| Document | Contents |
| --- | --- |
| [`docs/tunnel-setup.md`](docs/tunnel-setup.md) | Tunnel details, limits, and troubleshooting |
| [`docs/configuration.md`](docs/configuration.md) | v4 configuration fields, migration, permissions |
| [`docs/mcp-tools.md`](docs/mcp-tools.md) | Inputs/outputs and error codes for the 17 tools |
| [`docs/opencode-adapter.md`](docs/opencode-adapter.md) | OpenCode adapter and task model |
| [`docs/security.md`](docs/security.md) | Threat model and residual risks |
| [`docs/architecture.md`](docs/architecture.md) | Architecture and ADRs |
| [`docs/roadmap.md`](docs/roadmap.md) | Later phases |

---

## 12. Developer Appendix

### Run from Source

```powershell
bun install
bun src/index.ts setup
bun src/index.ts start
```

### Global Commands

```powershell
bun run link
agb --version
agent-bridge --version
```

`agb` and `agent-bridge` are equivalent.

### Lockfile

`bun.lock` tarball URLs use the public `https://registry.npmjs.org/`. The project-root `.npmrc` only pins the public registry and contains no credentials.

### Tests

```powershell
bun run typecheck
bun run lint
bun run test
bun run build
```

### License

MIT, see [`LICENSE`](LICENSE).
