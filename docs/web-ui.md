# Local Web UI (v0.8.0)

**Status: ✅ Implemented and locally verified for the v0.6.0 UI, carried forward in v0.7.0/v0.8.0; the v0.8.0 Setup page and in-process configuration reload are covered by unit/integration tests and still require a manual browser smoke.** The UI is a **limited Phase 4 early slice**: local approvals, read-only monitoring, workspace registration/permission administration, and a first-run/setup editor for Tunnel, Agent, and Desktop Handoff. It is **not** an audit system, a multi-user console, or a complete Phase 4 approval UI. The optional Windows tray opens this UI in the default browser.

## 1. Purpose and Scope

`agent-bridge start` serves a local, loopback-only Web UI from the same process and port as the MCP service (use `--no-ui` to disable it):

```text
http://127.0.0.1:8765/ui/
```

The UI reuses the in-process services, so it sees the live FIFO task queue, Bridge sessions, approvals, and workspace state. It never calls the MCP endpoint and does not add MCP tools.

Implemented pages:

| Page | Capabilities |
| --- | --- |
| Overview | Health, version, uptime, tunnel state, runtime, capabilities, workspaces, recent tasks |
| Setup | First-run/ongoing setup: Tunnel ID/runtime key/proxy, workspace path/preset, OpenCode Agent, Desktop Handoff; saves v6 config and applies through an in-process service reload |
| Approvals | Pending/approved/denied/expired/used/all lists, details, TTL countdown, **Approve once** and **Deny** |
| Tasks | List/filter, detail, output, tool names, logs, result, errors (read-only) |
| Sessions | List/filter, detail, current task, Bridge task messages (read-only) |
| Workspaces | List, detail, create, rename, path change, delete registration, preset/full v6 permission matrix; changes apply to the running process immediately |

Explicit non-goals in this slice:

- File browsing/editing, ChangeSets, Git writes
- Agent prompt submission, session create/close/resume, task cancellation
- Server host/port, security, approvals, logging, or arbitrary command-path editing
- Editing an existing runtime key readback: runtime keys are write-only and never returned
- Audit log, approval attribution, signed approvals, multi-user/TLS
- Any UI exposure through the Tunnel
- New MCP tools or configuration fields

## 2. Starting and Stopping

```powershell
agb start                  # MCP + optional tunnel + local UI (default)
agb start --local          # MCP + local UI, no tunnel
agb start --no-ui          # disable the local UI
```

On Windows, the optional tray (`docs/windows-tray.md`) starts `agent-bridge start --ui --control-stdio` and opens this UI via **Open UI** in the default browser. The tray receives the per-start token over a private stdin/stdout pipe; it does not change the UI token rules below.

The startup output includes a one-time UI URL:

```text
UI:     http://127.0.0.1:8765/ui/#token=<per-start token>
```

The token is generated for each process start with 32 random bytes (base64url). It is **not** written to `config.json`, logs, or `/health`. Opening the URL stores the token in `sessionStorage`, removes the fragment with `history.replaceState`, and sends it as `X-Agent-Bridge-UI-Token` on every `/api/rpc` request. Reopening `/ui/` without a token shows a reconnect screen.

This is **not** the `Tunnel UI` line printed by `tunnel-client` (a different local diagnostic page on a random port).

With `--no-ui`, `/ui` and `/api` remain `404` and the HTTP surface is unchanged.

### 2.1 Setup and live apply

The `setup.status` RPC returns redacted config state (workspace count, tunnel enabled/ID/proxy, `runtimeKeyConfigured`, Agent/Desktop detection, tunnel-client source/version). It never returns the runtime key.

The `setup.apply` RPC accepts Tunnel, Workspace, Agent, and Desktop Handoff changes. It:

1. rejects `BRIDGE_BUSY` if a task is queued/running;
2. writes the same v6 `config.json` as the CLI via the shared config store;
3. asks the runtime to build a fresh service graph and swap the MCP handler in place;
4. keeps the HTTP listener and per-start UI token, so no browser re-authentication or tray restart is needed.

Enabling Agent/Desktop changes the MCP tool list on the next `tools/list`; clients that cache tools must refresh. Server/security/approvals/logging settings are not editable in this page and still require a process restart.

Runtime-key input is a local write-only password field: it is sent in the JSON body over loopback HTTP, stored in the plaintext config, cleared from the form after save, and never placed in URLs, logs, `/health`, MCP responses, or `setup.status`.

## 3. Security Model

- Only the existing loopback bind is allowed; the UI cannot be configured on `0.0.0.0` or a LAN address.
- `/ui` and `/api` perform the same Host and Origin validation as `/mcp` and `/health`.
- All data operations require the per-start UI token; static assets do not contain data and may load anonymously.
- The RPC endpoint is `POST /api/rpc` with `Content-Type: application/json`; form/text bodies return `415`, oversized bodies return `413`, and `OPTIONS` returns `405`.
- No CORS headers are added. A cross-origin page cannot read responses, and its preflight fails.
- Responses set:
  - `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
  - `X-Frame-Options: DENY`
  - `Referrer-Policy: no-referrer`
  - `Permissions-Policy: camera=(), microphone=(), geolocation=()`
  - `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`
- The React build uses no inline scripts, external fonts, CDNs, or third-party runtime requests.
- Task logs, results, and session messages are rendered as plain text; the UI does not use `dangerouslySetInnerHTML` or a Markdown renderer.
- Approval/task/session ids stay in the JSON request body. The browser URL never contains them, and server logs record only the operation name and status, not ids or parameters.
- Workspace administration loads and atomically saves the v6 `config.json`, then calls `WorkspaceManager.applyConfig()` so **new operations** see the new registration, path, name, and permissions immediately. No restart is required for UI edits.
- External edits made by the CLI or by hand are not watched automatically; the workspace page shows “Reload config” when disk and memory differ.
- The workspace admin page displays the configured absolute path and accepts a new absolute path. This field is local to the token-protected UI; it is never added to MCP summaries, `/health`, logs, or Tunnel payloads.
- Removing a workspace registration never deletes files on disk. Removal and path changes are blocked while that workspace has active tasks or non-closed Bridge sessions. A task that is already running keeps its captured root/permissions until it finishes; the change applies to subsequent operations.

**Not a security boundary:** a same-user process can read the plaintext approval/task/session stores and can read `config.json`. The UI token also acts as a local setup/config-admin bearer secret for workspace registration/permissions plus Tunnel/Agent/Desktop setup (including replacing the tunnel runtime key); it protects against other browser origins and casual access, but it does not create multi-user authorization, audit, or OS isolation. The tunnel runtime key is write-only in the UI, but it is still a plaintext local secret in `config.json`.

**Do not expose the UI through the Tunnel.** `tunnel-client` is configured for `/mcp`; `/ui` and `/api` are local-only. There is no TLS or remote-access mode for the UI.

## 4. Local RPC API

All operations use one local endpoint:

```http
POST /api/rpc
Content-Type: application/json
X-Agent-Bridge-UI-Token: <token>

{ "op": "approvals.list", "params": { "status": "pending" } }
```

Success:

```json
{ "ok": true, "data": { "...": "..." } }
```

Failure:

```json
{ "ok": false, "error": { "code": "APPROVAL_EXPIRED", "message": "Approval request has expired." } }
```

| Operation | Parameters | Notes |
| --- | --- | --- |
| `ui.health` | — | Health snapshot + `apiVersion` |
| `workspaces.list` | — | Live availability, permissions, task counts (no absolute path) |
| `workspaces.presets` | — | readonly/review/write/coding permission matrices |
| `workspaces.adminList` | — | On-disk registrations, absolute path, `available`, `applied`, `reloadRequired` |
| `workspaces.get` | `workspaceId` | One on-disk registration (admin view) |
| `workspaces.create` | `path`, `id?`, `name?`, `permissions?` | Canonicalizes path, persists, applies live |
| `workspaces.update` | `workspaceId`, `name?`, `path?`, `permissions?` | Rename/path/permissions; path change requires idle workspace |
| `workspaces.delete` | `workspaceId` | Removes registration only; blocked by active tasks/sessions |
| `workspaces.reload` | - | Applies external config edits to the running process |
| `setup.status` | - | Redacted setup/config state; never returns the runtime key |
| `setup.apply` | `tunnel`, `workspace`, `agent`, `desktop` | Saves v6 config and reloads services in place; rejects active tasks |
| `agents.list` | - | Registered agent descriptors |
| `approvals.list` | `status?`, `limit?` | Default 100, max 500; returns `enabled`, `total`, `truncated` |
| `approvals.get` | `approvalId` | Single approval |
| `approvals.approve` | `approvalId` | One-shot state transition; blocked when approvals are disabled |
| `approvals.deny` | `approvalId` | Blocked when approvals are disabled |
| `tasks.list` | `workspaceId?`, `status?`, `taskType?`, `limit?`, `cursor?` | Omits task output |
| `tasks.get` | `taskId` | Snapshot including output |
| `tasks.logs` | `taskId`, `afterSeq?`, `limit?` | Ordered log entries, max 1000 |
| `tasks.result` | `taskId` | Terminal/current result |
| `sessions.list` | `workspaceId?` | `{ enabled: false }` when the Agent is disabled |
| `sessions.get` | `sessionId` | Session info + current task |
| `sessions.messages` | `sessionId`, `limit?`, `cursor?` | Bridge task summaries, not native transcript |

The API is intentionally small. Mutations are limited to approval approve/deny and workspace registration/permission administration. It is not a public API and can change with the UI.

### Error Mapping

| HTTP | Codes |
| --- | --- |
| 400 | `INVALID_ARGUMENT`, `INVALID_PATH`, `UI_INVALID_JSON`, `TASK_CURSOR_INVALID`, `INVALID_CURSOR` |
| 401 | `UI_UNAUTHORIZED` |
| 403 | `PERMISSION_DENIED` |
| 404 | `APPROVAL_NOT_FOUND`, `TASK_NOT_FOUND`, `SESSION_NOT_FOUND`, `WORKSPACE_NOT_FOUND` |
| 409 | `APPROVAL_EXPIRED`, `APPROVAL_DENIED`, `APPROVAL_ALREADY_USED`, `APPROVALS_DISABLED`, `SESSION_BUSY`, `SESSION_CLOSED`, `SESSION_RECOVERY_FAILED`, `AGENT_DISABLED`, `WORKSPACE_EXISTS`, `WORKSPACE_BUSY` |
| 413 | `UI_BODY_TOO_LARGE` |
| 415 | `UI_UNSUPPORTED_MEDIA_TYPE` |
| 500 | Store/corrupt/config/internal errors (`WORKSPACE_CONFIG_*`) |

## 5. Build and Development

The UI is a Vite + React application under `web/`:

```powershell
bun run build:web       # writes dist/web
bun run build:server    # writes dist/
bun run build           # both
bun run typecheck       # server + web
bun run dev             # server watch, no UI
bun run dev:ui          # server watch with --ui (serves dist/web)
bun run dev:web         # Vite build --watch into dist/web
```

`src/ui` contains the HTTP/token/static/RPC server code. `src/ui/contracts.ts` is shared by both sides and must remain free of Node imports.

`dist/web` is included in the npm package (`files: ["dist"]`). The server resolves it as `dist/web` next to the compiled `dist/ui` module, with a repository-relative fallback when running from `src` during development.

## 6. Verification Evidence

Verified locally on 2026-12-04 with a real Chromium browser:

- `/ui/` loaded with CSP, `X-Frame-Options: DENY`, and no console errors.
- A pending `fs.changeset` approval created through `ApprovalService` appeared with a live countdown and workspace metadata.
- **Approve once** opened a confirmation dialog, transitioned the record to `approved`, removed the nav badge, and showed the empty pending state.
- A direct `ApprovalService.consume()` then succeeded; a second consume returned `APPROVAL_ALREADY_USED`.
- A fresh tab without the token showed the reconnect screen; the token was removed from the visible URL after the first load.
- `GET /ui/`, `GET /ui`, static JS/CSS, `HEAD`, 404, and encoded traversal rejection were exercised.
- Missing/wrong token returned `401`; wrong Host/Origin returned `403`; `OPTIONS`/GET on `/api/rpc` returned `405`; `text/plain` returned `415`; oversized bodies returned `413`.
- Workspace administration was exercised over real local HTTP and the real browser: create from the `coding` preset, immediate `workspaces.list` visibility (no restart), edit `filesystem.write` to `deny` and see the live list change, duplicate-path `409`, invalid read-policy `400`, external config edit → `reloadRequired` → `workspaces.reload`, delete, and confirmation that the workspace directory still exists.
- The delete/path-change busy guard is covered by a unit test with an active task; permission-only updates are verified to apply while active work exists.
- v0.8.0 Setup/status/apply and in-process reload are covered by unit/integration tests (including the real CLI control channel and a temporary workspace); the Setup form itself still needs a manual browser smoke.
- `bun run typecheck`, `bun run lint`, `bun run test`, and `bun run build` pass.

Not verified in this slice:

- Frontend component tests (none added; browser testing is manual).
- Real task/session data in the browser beyond the empty-state screens.
- Real OpenCode agent execution, Tunnel exposure, macOS/Linux browser runtime.
- Approval audit/attribution, multi-user access, TLS, or tamper-evident approvals.

## 7. Limitations

- The UI is a local convenience view, not an approval audit system. It does not record who approved/denied beyond the existing local approval record; there is no audit log.
- The token lives in terminal output and browser `sessionStorage`; a same-user process or browser extension may read it.
- Polling is used instead of an event stream. Pages refresh on an interval and pause when hidden.
- Approval lists are capped at 500 records; the task list is capped at 100 records per request; logs at 1000 entries per request.
- No frontend test harness or screenshots are part of the repository; UI changes require a manual browser smoke test.
- Setup applies by rebuilding the service graph in place; active tasks block apply. Enabling/disabling Agent or Desktop changes the MCP tool list, and caching MCP clients may need to refresh.
- Server host/port, security, approvals, logging, and arbitrary command paths are not editable from Setup. Runtime keys and `config.json` remain plaintext local files.
- Workspace edits apply to subsequent operations. A task that is already running keeps its captured workspace root and permissions until it finishes; the UI does not claim live revocation of in-flight work.
- External `config.json` edits (CLI or hand edit) are not watched; use “Reload config” on the workspace page or restart.
- Only workspace registration/permissions are editable. Server, tunnel, Agent, approval, security, and logging configuration remain file/CLI-managed.
- Other pages remain read-only; they cannot cancel tasks, submit prompts, or close sessions.
