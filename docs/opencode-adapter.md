# OpenCode Agent Adapter (v0.3.0)

This document describes the OpenCode integration in Agent Bridge 0.3.0. Implementation status: **implemented locally and verified with `opencode-cli 2.4.4` for earlier plan/build CLI behavior; the v0.3.0 per-run mode/approval flow is covered by unit and integration tests with a fake process. Online Tunnel/ChatGPT is unverified. There is no Bridge Session persistence.**

## 1. Prerequisites

- An OpenCode CLI executable (on Windows, the desktop app usually has it at `%APPDATA%\ai.opencode.desktop\cli\<version>\opencode-cli.exe`).
- OpenCode has a working model provider configured; use `opencode models` to list the models available to the current account.
- A registered workspace with `permissions.agent.plan = "allow"` for plan tasks. Build tasks require `agent.build = "allow"` or `agent.build = "approval"`.
- `agents.opencode.enabled = true`.

Do not point `agents.opencode.command` at an npm-generated `.cmd` shim. Bridge launches processes with `shell: false`, and Windows cannot execute `.cmd` directly; point it at the real `.exe` or a Unix binary.

## 2. Configuration (v5)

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

For field descriptions, see the `agents` section of [`configuration.md`](configuration.md). Recommended setup is via `agent-bridge setup` or `workspace add --preset review|coding`:

- `review` grants `agent.plan=allow`, `agent.build=deny`.
- `coding` grants `agent.plan=allow`, `agent.build=approval`.
- `workspace add --agent` grants `agent.plan=allow` only; it does not enable the adapter or change `mode`.

`agents.opencode.mode` is the **default** mode; `agent_run.mode` may select `plan` or `build` per task. The workspace policy for the selected mode is always checked.

## 3. Modes

| Mode | OpenCode arguments | Capabilities | Policy and risks |
| --- | --- | --- | --- |
| `plan` (default) | `--agent plan` | Read files, analyze, answer; does not write files or execute shell commands | Requires `agent.plan=allow` or `approval`. Still runs with the current user's permissions and may read files outside the workspace; not an OS sandbox |
| `build` | `--agent build` | Write files, execute shell commands, run tests | Requires `agent.build=allow` or `approval`. Non-interactive `run` auto-approves tools; equivalent to local code execution; enable only for trusted workspaces |

Bridge **does not pass `--auto`**. However, it has been verified on `opencode-cli 2.4.4` that non-interactive `run` in `build` still auto-approves `write` and `shell`. Therefore:

- `build` must not be treated as a mode that "requires human confirmation" for each OpenCode tool.
- `agent.build=approval` authorizes the Agent task, not each individual file/shell action.
- There is no OS sandbox; `plan` restricts OpenCode tools, not its read scope.

## 4. Per-Run Mode and Approval

`agent_run` accepts:

| Field | Meaning |
| --- | --- |
| `mode` | `plan` or `build`; defaults to `agents.opencode.mode` |
| `approvalId` | Local approval id when the selected mode's policy is `approval` |

Flow:

```text
agent_run(workspaceId, prompt, mode="build")
  ├─ agent.build=deny    → PERMISSION_DENIED
  ├─ agent.build=allow   → task starts
  └─ agent.build=approval
       ├─ no approvalId   → APPROVAL_REQUIRED { approvalId, paramsHash }
       ├─ local approve   → agent-bridge approvals approve apr_<uuid>
       └─ retry with approvalId and the same prompt/mode
```

The approval is bound to `{ workspaceId, agentId, mode, prompt }`. Changing the prompt, workspace, Agent, or mode changes the hash and invalidates the approval. Consuming an approval is one-shot; denied, expired, used, or mismatched approvals fail with the corresponding `APPROVAL_*` error.

Approvals are **local-only**: Bridge never exposes an approval MCP tool. The `agent-bridge approvals` CLI is the only approval interface. Records are plaintext under `<dataDir>/approvals`; they are not encrypted and a same-user process could read/tamper with them.

When `approvals.enabled=false`, an approval-required Agent task returns `APPROVAL_REQUIRED` because local approvals are unavailable.

## 5. Invocation

Bridge executes:

```text
opencode run --standalone --format json --agent <plan|build> --archived --title "agent-bridge task" [--model <model>] -- <prompt>
```

- `--standalone`: each task uses a private OpenCode server, making it easier to terminate the whole process tree.
- `--format json`: emits `step_start`, `text`, `tool_use`, `error`, and `step_finish` line by line.
- Bridge only accumulates `text` and tool names; it does not return tool arguments/output, session ids, or pids.
- `cwd` is the canonical workspace root; the child process has no shell, and the environment removes `AGENT_BRIDGE_*`, `CONTROL_PLANE_API_KEY`, the configured `authTokenEnv` variable name, and `NODE_OPTIONS`/`NODE_PATH`/`BUN_OPTIONS`.
- Timeout, cancellation, or output overflow terminates the process tree; Windows uses `taskkill /PID <pid> /T /F`, POSIX uses a process-group `SIGKILL`.
- The adapter uses `request.mode ?? config.mode`, so the per-task mode is passed to `--agent`.

## 6. MCP Tools

| Tool | Purpose |
| --- | --- |
| `agent_list` | Check whether the adapter is enabled and its default mode |
| `agent_run` | Submit a task with optional `mode` and `approvalId`, immediately returning `task_...` |
| `agent_task_status` | Poll status, partial/final output, selected mode, tool names, and errors |
| `agent_task_cancel` | Cancel a running task |

For complete schemas, see [`mcp-tools.md`](mcp-tools.md).

## 7. Task Model

- `TaskManager` is in memory only. Tasks are `task_<uuid>` bearer tokens; restarts lose history.
- Status: `running → succeeded | failed | cancelled`.
- At most 100 tasks; completed tasks are evicted after 1 hour.
- Concurrency is bounded by `agents.opencode.maxConcurrent` (default 1, max 4); there is no queue, so the next submission returns `AGENT_BUSY`.
- Snapshots include the selected `mode`, output text/truncation, tool names, cancel flag, timing, and optional error. They never include the prompt, absolute paths, OpenCode session ids, or pids.
- Bridge does **not** persist or manage OpenCode sessions. Each task is a standalone run; a Session API, session history, event stream, and task persistence remain unimplemented (Phase 2+).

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
| v0.3.0 per-run `mode` argument | ✅ Unit tests cover plan/build argument selection |
| v0.3.0 build approval flow | ✅ Integration test with a fake process covers `APPROVAL_REQUIRED`, local approval, retry, and task success |
| Real OpenCode build task through the v0.3.0 approval flow | ❌ Not repeated; only the fake-process approval path is verified |
| Online Tunnel/ChatGPT | ❌ Unverified |

Do not describe the approval integration test as a real OpenCode build verification.

## 9. Limitations and Troubleshooting

- `AGENT_COMMAND_NOT_FOUND`: `command` is not on PATH or the path is wrong; on Windows do not use a `.cmd` shim.
- `AGENT_DISABLED`: `agents.opencode.enabled=false`.
- `PERMISSION_DENIED`: the workspace does not allow the selected mode (`agent.plan` or `agent.build` is `deny`).
- `APPROVAL_REQUIRED`: the selected mode is `approval`; approve locally and retry with the same prompt/mode and `approvalId`.
- `APPROVAL_HASH_MISMATCH` / `APPROVAL_EXPIRED` / `APPROVAL_ALREADY_USED` / `APPROVAL_DENIED`: the approval no longer matches or is not usable; create/approve a new request.
- `AGENT_PROVIDER_ERROR`: the model/account/region is unavailable, or the provider returned an error; first verify by running `opencode run` in a terminal.
- `AGENT_BUSY`: `maxConcurrent` or the task limit has been reached; wait or increase concurrency (maximum 4).
- `AGENT_TIMEOUT`: the task exceeded `timeoutMs`; increase the timeout or reduce the task size.
- `AGENT_OUTPUT_LIMIT`: the final text exceeded `maxOutputBytes` or the raw event stream exceeded 32 MiB; make the Agent output shorter.
- Tasks exist only in memory and are lost on restart; at most 100 tasks, with completed tasks evicted after 1 hour.
- There is no Session persistence, task event stream, approval UI, or OS sandbox.
- `build` is local code execution; approval authorizes the task but does not change OpenCode's own auto-approval behavior.
- The prompt, files read by OpenCode, and model output are sent to the configured model provider; when using Tunnel, they also pass through OpenAI.
