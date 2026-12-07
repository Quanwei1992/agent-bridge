# OpenCode Agent Adapter (v0.8.1)

This document describes the OpenCode integration in Agent Bridge 0.8.1. The CLI Agent adapter remains implemented locally and verified with `opencode-cli 2.4.4` for earlier one-off plan/build CLI behavior; per-run mode, approval, task persistence, and session behavior are covered by unit and integration tests with a fake process. v0.5.0 added **partial Desktop Handoff** over the running OpenCode Desktop service. v0.6.0 added a local approvals/monitoring UI, and v0.7.0 adds an optional Windows tray supervisor; neither changes Agent execution. v0.8.1 fixes Desktop Handoff project identity resolution for OpenCode 2.4.x. Real OpenCode native `--session` resume, real Desktop UI handoff acceptance, and online Tunnel/ChatGPT are unverified.

## 1. Prerequisites

- An OpenCode CLI executable (on Windows, the desktop app usually has it at `%APPDATA%\ai.opencode.desktop\cli\<version>\opencode-cli.exe`).
- OpenCode has a working model provider configured; use `opencode models` to list the models available to the current account.
- A registered workspace with `permissions.agent.plan = "allow"` for plan tasks. Build tasks require `agent.build = "allow"` or `agent.build = "approval"`.
- `agents.opencode.enabled = true`.

Do not point `agents.opencode.command` at an npm-generated `.cmd` shim. Bridge launches processes with `shell: false`, and Windows cannot execute `.cmd` directly; point it at the real `.exe` or a Unix binary.

## 2. Configuration (v6)

```json
{
  "version": 5,
  "agents": {
    "opencode": {
      "enabled": true,
      "command": "C:/path/to/opencode-cli.exe",
      "model": "provider/model",
      "mode": "plan",
      "timeoutMs": 600000,
      "maxOutputBytes": 1048576,
      "maxConcurrent": 1
    }
  },
  "workspaces": [
    {
      "id": "demo",
      "path": "C:/path/to/project",
      "permissions": {
        "filesystem": {
          "read": "allow",
          "write": "deny",
          "copy": "deny",
          "move": "deny",
          "delete": "deny"
        },
        "git": { "read": "allow", "stage": "deny", "commit": "deny" },
        "agent": { "plan": "allow", "build": "deny" },
        "command": { "profiles": "deny", "arbitrary": "deny" },
        "artifact": { "read": "allow", "upload": "deny" }
      }
    }
  ]
}
```

Configuration is **v6**; v0.5.0 adds `agents.opencode.desktop` and the workspace `desktop` permission group, and v0.6.0/v0.7.0/v0.8.0 add no configuration fields. For field descriptions, see the `agents` section of [`configuration.md`](configuration.md). Recommended setup is via `agent-bridge setup` or `workspace add --preset review|coding`:

- `review` grants `agent.plan=allow`, `agent.build=deny`.
- `coding` grants `agent.plan=allow`, `agent.build=approval`.
- `workspace add --agent` grants `agent.plan=allow` only; it does not enable the adapter or change `mode`.

`agents.opencode.mode` is the **default** mode; `agent_run.mode` may select `plan` or `build` per task. A managed session fixes its mode at creation. The workspace policy for the selected mode is always checked.

## 3. Modes

| Mode | OpenCode arguments | Capabilities | Policy and risks |
| --- | --- | --- | --- |
| `plan` (default) | `--agent plan` | Read files, analyze, answer; does not write files or execute shell commands | Requires `agent.plan=allow` or `approval`. Still runs with the current user's permissions and may read files outside the workspace; not an OS sandbox |
| `build` | `--agent build` | Write files, execute shell commands, run tests | Requires `agent.build=allow` or `approval`. Non-interactive `run` auto-approves tools; equivalent to local code execution; enable only for trusted workspaces |

Bridge **does not pass `--auto`**. However, it has been verified on `opencode-cli 2.4.4` that non-interactive `run` in `build` still auto-approves `write` and `shell`. Therefore:

- `build` must not be treated as a mode that "requires human confirmation" for each OpenCode tool.
- `agent.build=approval` authorizes the Agent task, not each individual file/shell action.
- There is no OS sandbox; `plan` restricts OpenCode tools, not its read scope.

## 4. Per-Run Mode, Sessions, and Approval

`agent_run` accepts:

| Field | Meaning |
| --- | --- |
| `mode` | `plan` or `build`; defaults to `agents.opencode.mode` |
| `approvalId` | Local approval id when the selected mode's policy is `approval` |
| `idempotencyKey` | Optional safe retry key; the same request returns the existing task |

`agent_session_prompt` uses the session's fixed mode and workspace and accepts `approvalId` when required. A session allows one active task at a time.

Flow:

```text
agent_run(workspaceId, prompt, mode="build")
  ├─ agent.build=deny    → PERMISSION_DENIED
  ├─ agent.build=allow   → task is queued or started
  └─ agent.build=approval
       ├─ no approvalId   → APPROVAL_REQUIRED { approvalId, paramsHash }
       ├─ local approve   → agent-bridge approvals approve apr_<uuid>
       └─ retry with approvalId and the same prompt/mode
```

The approval is bound to `{ workspaceId, agentId, mode, prompt }`. Changing the prompt, workspace, Agent, or mode changes the hash and invalidates the approval. Consuming an approval is one-shot; denied, expired, used, or mismatched approvals fail with the corresponding `APPROVAL_*` error. A session's native id is not part of the approval hash.

Approvals are **local-only**: Bridge never exposes an approval MCP tool. The `agent-bridge approvals` CLI is the only approval interface. Records are plaintext under `<dataDir>/approvals`; they are not encrypted and a same-user process could read/tamper with them.

When `approvals.enabled=false`, an approval-required Agent task returns `APPROVAL_REQUIRED` because local approvals are unavailable.

## 5. Invocation

Bridge executes:

```text
opencode run --standalone --format json --agent <plan|build> <session-args> --title <title> [--model <model>] -- <prompt>
```

`<session-args>` is:

- one-off `agent_run` task: `--archived`;
- managed Bridge session: `--session <ses_...>` and **no** `--archived`.

Details:

- `--standalone`: each task uses a private OpenCode server, making it easier to terminate the whole process tree.
- `--format json`: emits `step_start`, `text`, `tool_use`, `error`, and `step_finish` line by line.
- Bridge only accumulates `text` and tool names; it does not return tool arguments/output, native session ids, or pids.
- `cwd` is the canonical workspace root; the child process has no shell, and the environment removes `AGENT_BRIDGE_*`, `CONTROL_PLANE_API_KEY`, the configured `authTokenEnv` variable name, and `NODE_OPTIONS`/`NODE_PATH`/`BUN_OPTIONS`.
- Timeout, cancellation, or output overflow terminates the process tree; Windows uses `taskkill /PID <pid> /T /F`, POSIX uses a process-group `SIGKILL`.
- The adapter uses `request.mode ?? config.mode`; managed sessions always pass the session's fixed mode.

### 5.1 Managed Session Mapping

- Public session id: `ags_<uuid>`. Internal native id: `ses_<uuid>`. Both are allocated by Bridge at session creation.
- The native id is persisted in `<dataDir>/sessions/<ags_uuid>.json` but never returned by summaries, info, messages, or task snapshots.
- Each `agent_session_prompt` submits a Bridge task with the session's workspace/agent/mode and the native id; the adapter adds `--session`.
- Messages (`agent_session_messages`) are **Bridge task summaries**, not the native transcript. There is no role/content/tool-call transcript endpoint.
- Closing requires an idle session; a busy session returns `SESSION_BUSY`.
- Restart reconciliation clears terminal/interrupted tasks and returns the session to `active` with `lastTaskStatus`; it does not auto-resume.

## 6. MCP Tools

Default tool surface: **27 tools**. With `agents.opencode.enabled=true`, six session tools are added, for **33**.

| Tool | Purpose |
| --- | --- |
| `agent_list` | Check whether the adapter is enabled and its default mode |
| `agent_run` | Submit a task with optional `mode`, `approvalId`, and `idempotencyKey`, returning `task_...` |
| `agent_task_status` | Poll status, partial/final output, mode, tool names, errors, and cancel flag |
| `agent_task_cancel` | Cancel a running/queued task |
| `task_list` / `task_logs` / `task_result` / `task_cancel` | Task history summaries, ordered logs, structured results, and cancellation |
| `agent_session_create` / `list` / `info` | Create/inspect Bridge sessions |
| `agent_session_prompt` | Submit a task using the session's fixed workspace/agent/mode |
| `agent_session_messages` | Read Bridge task summaries for a session (not the native transcript) |
| `agent_session_close` | Close an idle session |

For complete schemas, see [`mcp-tools.md`](mcp-tools.md).

## 7. Task Model

- Tasks are persisted under `<dataDir>/tasks/<taskId>/{meta.json,events.ndjson,result.json}`. Metadata/results are atomic; events are append-only and ordered.
- Prompt text is **not persisted**; it is kept in memory only for queued/running execution. Task output/logs/results are persisted and may contain model output or prompt fragments.
- Statuses: `queued`, `running`, `awaiting_approval`, `cancelling`, `succeeded`, `failed`, `cancelled`, `timed_out`, and `interrupted`. Agent approval is resolved synchronously before queueing, so the current Agent path does not leave tasks in `awaiting_approval`.
- The queue is FIFO, bounded by global `agents.opencode.maxConcurrent` (default 1, max 4). Submissions above the limit wait as `queued`; `AGENT_BUSY` is reserved for the in-memory `maxTasks` limit.
- At most 100 in-memory tasks; terminal records without an idempotency key are evicted after 1 hour. This **does not delete files**; there is no disk pruning.
- Snapshots include the selected `mode`, output text/truncation, tool names, cancel flag, timing, optional Bridge `sessionId`, and optional error. They never include the prompt, native OpenCode session id, absolute paths, or pids.
- `task_list` returns summaries without output; use `task_result` for output.
- `task_logs` is sequence-paginated (MCP limit 1–100, default 100); each event text is capped at 16 KiB. Logs can contain model output or prompt fragments.
- On restart, active tasks become `interrupted` with `TASK_INTERRUPTED`; no task is retried automatically. Because prompts are not stored, agent tasks return `TASK_NOT_RETRYABLE` if retry is attempted (there is no `task_retry` MCP tool).
- Bridge stores sessions, but it does not store the native OpenCode transcript. Session messages are Bridge task summaries.

## 8. Verification Record

Verification date: 2026-12-03. Environment: Windows, Node 22.19.0, `opencode-cli 2.4.4`, model `opencode-go/deepseek-v4.1-flash`.

| Item | Result |
| --- | --- |
| Real MCP `agent_run` (plan, earlier slice) | ✅ Completed in 8.5 seconds, correctly read `hello.txt` and returned its content |
| `toolsUsed` | ✅ `["read"]` |
| Absolute path leakage | ✅ Output contains no workspace root; shown as `<workspace>` |
| Bridge token entering the child process | ✅ Removed (fake process test asserts `token=unset`) |
| Fake provider error/timeout/cancellation/output limit/missing command | ✅ Unit tests pass |
| Direct CLI `build` behavior | ✅ Automatically created a file and executed a shell command (hence not used by default) |
| Full Bridge `build` task (earlier slice) | ✅ Completed in 9.3 seconds in a temporary workspace, created `build-ok.txt`, `toolsUsed=["write"]`; still not the default mode |
| Per-run `mode` argument | ✅ Unit tests cover plan/build argument selection |
| Build approval flow | ✅ Integration test with a fake process covers `APPROVAL_REQUIRED`, local approval, retry, and task success |
| Task persistence/recovery | ✅ Unit/integration tests cover store layout, restart reload, interrupted recovery, logs/results/cancel |
| Session create/prompt/messages/close | ✅ Integration tests with a fake process cover creation, prompt/task, messages, busy rejection, close, and restart persistence |
| Session native id privacy | ✅ Tests assert `ses_` never appears in summaries/info/messages |
| Native `--session` argument selection | ✅ Unit tests assert `--session` for managed tasks and `--archived` for one-off tasks |
| Real Desktop 2.4.4/2.4.5 discovery/probe | ✅ Real local probe: available, `queuedInput: supported`, composer draft/navigation confirmation unsupported |
| Real Desktop native create/queue/read API | ✅ Full local MCP E2E: 33 tools, native session created, `resume:false` queue item with `delivery:"queue"`, inbox count 1, no assistant messages after 3s, idempotent replay, prompt absent from metadata/logs, session deleted; no model inference |
| Real Desktop UI handoff / navigation confirmation | ❌ Not executed; source-verified deep link only |
| Real OpenCode native session resume | ❌ Unverified; no real resumable `--session` run was executed |
| Real OpenCode build task through the current approval flow | ❌ Not repeated; only the fake-process approval path is verified |
| Online Tunnel/ChatGPT | ❌ Unverified |

Do not describe the approval integration test as a real OpenCode build verification. Do not describe `--session` argument selection as verified native resume.

## 8.1 Desktop Handoff (Partial)

Desktop Handoff is separate from the CLI adapter. It discovers the running OpenCode Desktop background service through `%USERPROFILE%\.local\state\opencode\service.json` (or `XDG_STATE_HOME/opencode/service.json`), uses HTTP Basic auth, and never starts an isolated `opencode serve` instance.

Supported on Desktop 2.4.4/2.4.5:

- `POST /api/session` to create a native session with a title and an explicit `location.directory`; no model inference.
- `POST /api/session/{id}/prompt` with `resume:false` and `delivery:"queue"` to place content in the session inbox; no model inference.
- `GET /api/session/{id}`, `/message`, `/inbox` for bounded status/results.
- `GET /api/project` to resolve the authoritative project record for the created session.
- `GET /api/location?location[directory]=...` as a project hint only.
- `opencode://session/<id>` to request navigation.

### Project identity resolution

An OpenCode project id is **not** a stable property of a directory. For a Git repository, OpenCode 2.4.5 derives the id from the root commit; `git init` plus the first commit creates a new project record. The already-loaded `/api/location` cache can keep returning the old record for the exact directory string, while `POST /api/session` at the same directory and `/api/project` use the new one. This was observed live on 2.4.5: the location hint returned the pre-Git project id, every existing session and a newly created session used the root-commit project id, and both records shared the same canonical directory.

Bridge therefore treats project identity as dynamic:

1. Canonicalize the workspace root (Windows separators, drive-letter case, `\\?\` prefix, trailing separators, `realpath` when it exists).
2. Read the `/api/location` hint and `GET /api/project`, and pick the most specific project root that contains the workspace. A parent project root is accepted only when its record reports `vcs: "git"` (a workspace inside a Git repository or worktree); arbitrary parent folders are rejected. A Git worktree can report the **main working tree** as the project canonical while sharing the repository's root-commit project id; Bridge accepts that case only when the workspace's own root commit equals the project id (an internal read-only `git rev-list --max-parents=0 HEAD` check, requiring `git.read`).
3. Create the session with `location: { directory: <canonical workspace root> }`. Bridge never relies on the server's default directory or on the project currently visible in Desktop.
4. Re-read the session with `GET /api/session/{id}` and validate both the session directory (must equal the workspace root) and `session.projectID` (must resolve in the project list to the workspace root or its Git ancestor).
5. If the created project differs from the pre-creation hint but the authoritative mapping is valid, adopt the created session, queue the input once, and add a warning. Bridge does not create a second session.
6. If the directory or project is unrelated, block the queue write and return structured, path-free diagnostics (see below). The created native session id is preserved in the error details, and the deterministic session id makes a retry reuse the same session instead of creating another one.

Bridge does not call `/api/location/reload` or the debug location eviction endpoint automatically: they can dispose loaded locations and cancel pending permission/form requests. The stale hint is reported in `agent_desktop_status` as `projectHintId` plus `projectStale`/`projectAmbiguous`, but is not mutated.

Project identity diagnostics on `DESKTOP_WORKSPACE_MISMATCH` (and `NATIVE_SESSION_INVALID` for an existing session) include: `errorCode`, `workspaceId`, `expectedProjectId`, `actualProjectId`, `expectedDirectory`, `actualDirectory`, `nativeSessionId`, `projectResolutionSource`, `actualProjectResolutionSource`, `recoveryAttempted`, `recoveryResult`, `mismatch` (`project` or `directory`), and short directory fingerprints. Because MCP responses must not expose absolute host paths, `expectedDirectory`/`actualDirectory` are redacted to `<workspace>`, `<workspace>` plus a workspace-relative suffix, or `<external>`; the fingerprints allow exact comparison.

Not supported / not public:

- Writing an existing native session's composer draft. `drafts.sqlite` is internal and must not be modified.
- Confirming that Desktop actually displayed the session. `desktopOpened` remains false/unconfirmed.
- `opencode://new-session?prompt=...` is a **new draft tab**, not a native session; it is opt-in and puts content in a URL.

Default strategy is `native_queue`. The content is visible in Desktop's queue, can be sent/removed/reordered, but cannot be edited in place. The experimental `desktop_draft` strategy is disabled by default. Full compliance requires an upstream/plugin API.

## 9. Limitations and Troubleshooting

- `AGENT_COMMAND_NOT_FOUND`: `command` is not on PATH or the path is wrong; on Windows do not use a `.cmd` shim.
- `AGENT_DISABLED`: `agents.opencode.enabled=false`.
- `PERMISSION_DENIED`: the workspace does not allow the selected mode (`agent.plan` or `agent.build` is `deny`).
- `APPROVAL_REQUIRED`: the selected mode is `approval`; approve locally and retry with the same prompt/mode and `approvalId`.
- `APPROVAL_HASH_MISMATCH` / `APPROVAL_EXPIRED` / `APPROVAL_ALREADY_USED` / `APPROVAL_DENIED`: the approval no longer matches or is not usable; create/approve a new request.
- `AGENT_PROVIDER_ERROR`: the model/account/region is unavailable, or the provider returned an error; first verify by running `opencode run` in a terminal.
- `AGENT_BUSY`: the in-memory task limit has been reached; wait or let terminal tasks be evicted. Concurrency saturation queues work instead of returning this error.
- `AGENT_TIMEOUT`: the task exceeded `timeoutMs`; increase the timeout or reduce the task size.
- `AGENT_OUTPUT_LIMIT`: the final text exceeded `maxOutputBytes` or the raw event stream exceeded 32 MiB; make the Agent output shorter.
- `SESSION_BUSY`: the session already has an active task; wait or cancel it first.
- `SESSION_CLOSED` / `SESSION_RECOVERY_FAILED`: the session cannot be prompted; create a new session or recover state.
- `SESSION_NOT_FOUND`: the public `ags_` id is unknown/malformed.
- Tasks/sessions persist, but there is no disk pruning, task event stream, OS sandbox, or complete approval UI. v0.6.0 provides only a limited local approve/deny view; v0.7.0's tray only opens it; v0.8.0 adds local Setup and live reload but no OS sandbox or audit.
- `build` is local code execution; approval authorizes the task but does not change OpenCode's own auto-approval behavior.
- The prompt, files read by OpenCode, model output, task logs/results, and session metadata are sent to the configured model provider where applicable and pass through OpenAI when using the Tunnel.
