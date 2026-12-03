# OpenCode Agent Adapter

This document describes the OpenCode integration in the first Phase 2 slice. Implementation status: **implemented locally and verified with `opencode-cli 2.4.4` for `plan` tasks; online Tunnel/ChatGPT is unverified.**

## 1. Prerequisites

- An OpenCode CLI executable (on Windows, the desktop app usually has it at `%APPDATA%\ai.opencode.desktop\cli\<version>\opencode-cli.exe`).
- OpenCode has a working model provider configured; use `opencode models` to list the models available to the current account.
- A registered workspace with `permissions.agent.run = "allow"`.
- `agents.opencode.enabled = true`.

Do not point `agents.opencode.command` at an npm-generated `.cmd` shim. Bridge launches processes with `shell: false`, and Windows cannot execute `.cmd` directly; point it at the real `.exe` or a Unix binary.

## 2. Configuration

```json
{
  "version": 4,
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
        "filesystem": { "read": "allow", "write": "deny" },
        "git": { "read": "allow" },
        "agent": { "run": "allow" }
      }
    }
  ]
}
```

For field descriptions, see the `agents` section of [`configuration.md`](configuration.md). Recommended setup is via `agent-bridge setup` or `workspace add --preset review|coding`; `workspace add --agent` only sets `agent.run=allow` and does not enable the adapter or change `mode`.

## 3. Modes

| Mode | OpenCode arguments | Capabilities | Risks |
| --- | --- | --- | --- |
| `plan` (default) | `--agent plan` | Read files, analyze, answer; does not write files or execute shell commands | Still runs with the current user's permissions and may read files outside the workspace; not an OS sandbox |
| `build` | `--agent build` | Write files, execute shell commands, run tests | Non-interactive `run` auto-approves tools; equivalent to local code execution; enable only for trusted workspaces |

Bridge **does not pass `--auto`**. However, it has been verified on `opencode-cli 2.4.4` that non-interactive `run` in `build` still auto-approves `write` and `shell`. Therefore `build` must not be treated as a mode that "requires human confirmation".

## 4. Invocation

Bridge executes:

```text
opencode run --standalone --format json --agent <plan|build> --archived --title "agent-bridge task" [--model <model>] -- <prompt>
```

- `--standalone`: each task uses a private OpenCode server, making it easier to terminate the whole process tree.
- `--format json`: emits `step_start`, `text`, `tool_use`, `error`, and `step_finish` line by line.
- Bridge only accumulates `text` and tool names; it does not return tool arguments/output, session ids, or pids.
- `cwd` is the canonical workspace root; the child process has no shell, and the environment removes `AGENT_BRIDGE_*`, `CONTROL_PLANE_API_KEY`, the configured `authTokenEnv` variable name, and `NODE_OPTIONS`/`NODE_PATH`/`BUN_OPTIONS`.
- Timeout, cancellation, or output overflow terminates the process tree; Windows uses `taskkill /PID <pid> /T /F`, POSIX uses a process-group `SIGKILL`.

## 5. MCP Tools

| Tool | Purpose |
| --- | --- |
| `agent_list` | Check whether the adapter is enabled and its mode |
| `agent_run` | Submit a task, immediately returning `task_...` |
| `agent_task_status` | Poll status, partial/final output, tool names, and errors |
| `agent_task_cancel` | Cancel a running task |

For complete schemas, see [`mcp-tools.md`](mcp-tools.md).

## 6. Verification Record

Verification date: 2026-12-03. Environment: Windows, Node 22.19.0, `opencode-cli 2.4.4`, model `opencode-go/deepseek-v4.1-flash`.

| Item | Result |
| --- | --- |
| Real MCP `agent_run` (plan) | ✅ Completed in 8.5 seconds, correctly read `hello.txt` and returned its content |
| `toolsUsed` | ✅ `["read"]` |
| Absolute path leakage | ✅ Output contains no workspace root; shown as `<workspace>` |
| Bridge token entering the child process | ✅ Removed (fake process test asserts `token=unset`) |
| Fake provider error/timeout/cancellation/output limit/missing command | ✅ Unit tests pass |
| Direct CLI `build` behavior | ✅ Automatically created a file and executed a shell command (hence not used by default) |
| Full Bridge `build` task | ✅ Completed in 9.3 seconds in a temporary workspace, created `build-ok.txt`, `toolsUsed=["write"]`; still not the default mode |
| Online Tunnel/ChatGPT | ❌ Unverified |

## 7. Limitations and Troubleshooting

- `AGENT_COMMAND_NOT_FOUND`: `command` is not on PATH or the path is wrong; on Windows do not use a `.cmd` shim.
- `AGENT_DISABLED`: `agents.opencode.enabled=false`.
- `PERMISSION_DENIED`: the workspace does not have `agent.run=allow`.
- `AGENT_PROVIDER_ERROR`: the model/account/region is unavailable, or the provider returned an error; first verify by running `opencode run` in a terminal.
- `AGENT_BUSY`: `maxConcurrent` or the task limit has been reached; wait or increase concurrency (maximum 4).
- `AGENT_TIMEOUT`: the task exceeded `timeoutMs`; increase the timeout or reduce the task size.
- `AGENT_OUTPUT_LIMIT`: the final text exceeded `maxOutputBytes` or the raw event stream exceeded 32 MiB; make the Agent output shorter.
- Tasks exist only in memory and are lost on restart; at most 100 tasks, with completed tasks evicted after 1 hour.
- There is no per-operation approval; `build` is local code-execution permission, not a sandbox.
- The prompt, files read by OpenCode, and model output are sent to the configured model provider; when using Tunnel, they also pass through OpenAI.
