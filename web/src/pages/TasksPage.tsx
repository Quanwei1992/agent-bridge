import { type ReactElement, useCallback, useState } from "react";
import type { UiTaskStatus } from "../../../src/ui/contracts.ts";
import { rpc } from "../api/client.ts";
import { Drawer } from "../components/Drawer.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { ErrorBanner } from "../components/ErrorBanner.tsx";
import { StatusBadge } from "../components/StatusBadge.tsx";
import { formatDate, formatDuration, formatTime, taskStatusTone } from "../format.ts";
import { usePolling } from "../hooks/usePolling.ts";

const STATUS_FILTERS: ReadonlyArray<{ readonly value: UiTaskStatus | ""; readonly label: string }> =
  [
    { value: "", label: "All statuses" },
    { value: "queued", label: "Queued" },
    { value: "running", label: "Running" },
    { value: "awaiting_approval", label: "Awaiting approval" },
    { value: "cancelling", label: "Cancelling" },
    { value: "succeeded", label: "Succeeded" },
    { value: "failed", label: "Failed" },
    { value: "cancelled", label: "Cancelled" },
    { value: "timed_out", label: "Timed out" },
    { value: "interrupted", label: "Interrupted" },
  ];

function TaskDetail({
  taskId,
  onClose,
}: {
  readonly taskId: string;
  readonly onClose: () => void;
}): ReactElement {
  const load = useCallback(async () => {
    const [detail, logs, result] = await Promise.all([
      rpc("tasks.get", { taskId }),
      rpc("tasks.logs", { taskId, limit: 500 }),
      rpc("tasks.result", { taskId }),
    ]);
    return { detail, logs, result };
  }, [taskId]);
  const state = usePolling(load, 2_000);

  return (
    <Drawer title="Task detail" subtitle={taskId} onClose={onClose}>
      {state.error !== undefined && <ErrorBanner message={state.error} />}
      {state.data === undefined ? (
        state.error === undefined && <p>Loading task…</p>
      ) : (
        <div className="page-stack">
          <section>
            <div className="section-title">
              <h3>Summary</h3>
              <StatusBadge tone={taskStatusTone(state.data.detail.status)}>
                {state.data.detail.status}
              </StatusBadge>
            </div>
            <dl className="detail-grid compact">
              <dt>Workspace</dt>
              <dd>{state.data.detail.workspaceId}</dd>
              <dt>Agent</dt>
              <dd>{state.data.detail.agentId}</dd>
              <dt>Mode</dt>
              <dd>{state.data.detail.mode ?? "—"}</dd>
              <dt>Type</dt>
              <dd>{state.data.detail.taskType ?? "agent"}</dd>
              <dt>Created</dt>
              <dd>{formatDate(state.data.detail.createdAt)}</dd>
              <dt>Started</dt>
              <dd>{formatDate(state.data.detail.startedAt)}</dd>
              <dt>Finished</dt>
              <dd>{formatDate(state.data.detail.finishedAt)}</dd>
              <dt>Duration</dt>
              <dd>{formatDuration(state.data.detail.durationMs)}</dd>
              {state.data.detail.sessionId !== undefined && (
                <>
                  <dt>Session</dt>
                  <dd className="mono">{state.data.detail.sessionId}</dd>
                </>
              )}
              {state.data.detail.error !== undefined && (
                <>
                  <dt>Error</dt>
                  <dd className="danger-text">
                    {state.data.detail.error.code}: {state.data.detail.error.message}
                  </dd>
                </>
              )}
            </dl>
          </section>

          <section>
            <h3>Output</h3>
            {state.data.detail.output.length === 0 ? (
              <p className="muted">No output yet.</p>
            ) : (
              <pre className="output-block">{state.data.detail.output}</pre>
            )}
            {state.data.detail.outputTruncated && (
              <p className="muted">Output was truncated by the configured limit.</p>
            )}
          </section>

          <section>
            <div className="section-title">
              <h3>Logs</h3>
              <span className="muted">{state.data.logs.entries.length} entries</span>
            </div>
            {state.data.logs.entries.length === 0 ? (
              <p className="muted">No log entries.</p>
            ) : (
              <ol className="log-list">
                {state.data.logs.entries.map((entry) => (
                  <li key={entry.sequence}>
                    <div className="log-meta">
                      <span className="mono">#{entry.sequence}</span>
                      <span className={`log-type log-${entry.type}`}>{entry.type}</span>
                      <span className="muted">{formatTime(entry.timestamp)}</span>
                      {entry.tool !== undefined && <span className="mono">{entry.tool}</span>}
                    </div>
                    {entry.text !== undefined && <pre className="log-text">{entry.text}</pre>}
                  </li>
                ))}
              </ol>
            )}
            {state.data.logs.nextCursor !== undefined && (
              <p className="muted">
                More log entries are available; refresh narrows the latest page.
              </p>
            )}
          </section>

          <section>
            <h3>Result</h3>
            <p className="muted">
              {state.data.result.status}
              {state.data.result.exitCode !== undefined
                ? ` · exit ${state.data.result.exitCode}`
                : ""}
              {state.data.result.durationMs !== undefined
                ? ` · ${formatDuration(state.data.result.durationMs)}`
                : ""}
            </p>
            {state.data.result.output.length > 0 && (
              <pre className="output-block">{state.data.result.output}</pre>
            )}
          </section>

          <p className="muted warning-text">
            Task output and logs may contain model output, file content, or prompt fragments. They
            are stored as plaintext local files.
          </p>
        </div>
      )}
    </Drawer>
  );
}

export function TasksPage(): ReactElement {
  const [status, setStatus] = useState<UiTaskStatus | "">("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [selected, setSelected] = useState<string>();

  const load = useCallback(
    () =>
      rpc("tasks.list", {
        limit: 100,
        ...(status === "" ? {} : { status }),
        ...(workspaceId === "" ? {} : { workspaceId }),
      }),
    [status, workspaceId],
  );
  const state = usePolling(load, 3_000);
  const loadWorkspaces = useCallback(() => rpc("workspaces.list"), []);
  const workspaces = usePolling(loadWorkspaces, 15_000);

  return (
    <div className="page-stack">
      {state.error !== undefined && <ErrorBanner message={state.error} />}

      <div className="toolbar">
        <div className="filters">
          <label>
            Status
            <select
              value={status}
              onChange={(event) => setStatus(event.target.value as UiTaskStatus | "")}
            >
              {STATUS_FILTERS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Workspace
            <select value={workspaceId} onChange={(event) => setWorkspaceId(event.target.value)}>
              <option value="">All workspaces</option>
              {(workspaces.data?.workspaces ?? []).map((workspace) => (
                <option key={workspace.workspaceId} value={workspace.workspaceId}>
                  {workspace.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="toolbar-meta">
          <span className="muted">{state.data?.tasks.length ?? 0} tasks</span>
          <button type="button" className="button tiny ghost" onClick={state.refresh}>
            Refresh
          </button>
        </div>
      </div>

      {state.data === undefined ? (
        state.error === undefined && <p>Loading tasks…</p>
      ) : state.data.tasks.length === 0 ? (
        <EmptyState
          title="No tasks"
          description="Agent and command tasks appear here after they are submitted through MCP."
        />
      ) : (
        <div className="table-wrap panel">
          <table>
            <thead>
              <tr>
                <th>Task</th>
                <th>Status</th>
                <th>Workspace</th>
                <th>Mode</th>
                <th>Duration</th>
                <th>Created</th>
                <th>Error</th>
              </tr>
            </thead>
            <tbody>
              {state.data.tasks.map((task) => (
                <tr key={task.taskId}>
                  <td>
                    <button
                      type="button"
                      className="link-button mono"
                      onClick={() => setSelected(task.taskId)}
                    >
                      {task.taskId}
                    </button>
                  </td>
                  <td>
                    <StatusBadge tone={taskStatusTone(task.status)}>{task.status}</StatusBadge>
                  </td>
                  <td>{task.workspaceId}</td>
                  <td>{task.mode ?? "—"}</td>
                  <td>{formatDuration(task.durationMs)}</td>
                  <td className="muted">{formatDate(task.createdAt)}</td>
                  <td className="danger-text">
                    {task.error === undefined ? "—" : task.error.code}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {workspaces.error !== undefined && <ErrorBanner message={workspaces.error} />}

      <p className="muted footnote">
        This page is read-only. Task cancellation remains available through MCP tools. Logs and
        output may contain sensitive model text.
      </p>

      {selected !== undefined && (
        <TaskDetail taskId={selected} onClose={() => setSelected(undefined)} />
      )}
    </div>
  );
}
