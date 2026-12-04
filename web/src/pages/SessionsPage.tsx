import { type ReactElement, useCallback, useState } from "react";
import { rpc } from "../api/client.ts";
import { Drawer } from "../components/Drawer.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { ErrorBanner } from "../components/ErrorBanner.tsx";
import { StatusBadge } from "../components/StatusBadge.tsx";
import { formatDate, formatTime, sessionStatusTone, taskStatusTone } from "../format.ts";
import { usePolling } from "../hooks/usePolling.ts";

function SessionDetail({
  sessionId,
  onClose,
}: {
  readonly sessionId: string;
  readonly onClose: () => void;
}): ReactElement {
  const load = useCallback(async () => {
    const [info, messages] = await Promise.all([
      rpc("sessions.get", { sessionId }),
      rpc("sessions.messages", { sessionId, limit: 100 }),
    ]);
    return { info, messages };
  }, [sessionId]);
  const state = usePolling(load, 3_000);

  return (
    <Drawer title="Session detail" subtitle={sessionId} onClose={onClose}>
      {state.error !== undefined && <ErrorBanner message={state.error} />}
      {state.data === undefined ? (
        state.error === undefined && <p>Loading session…</p>
      ) : state.data.info.enabled === false || state.data.info.session === undefined ? (
        <p className="muted">Session support is disabled because the agent is not enabled.</p>
      ) : (
        <div className="page-stack">
          <section>
            <div className="section-title">
              <h3>{state.data.info.session.title}</h3>
              <StatusBadge tone={sessionStatusTone(state.data.info.session.status)}>
                {state.data.info.session.status}
              </StatusBadge>
            </div>
            <dl className="detail-grid compact">
              <dt>Workspace</dt>
              <dd>{state.data.info.session.workspaceId}</dd>
              <dt>Agent</dt>
              <dd>{state.data.info.session.agentId}</dd>
              <dt>Mode</dt>
              <dd>{state.data.info.session.mode}</dd>
              <dt>Tasks</dt>
              <dd>{state.data.info.session.taskCount}</dd>
              <dt>Created</dt>
              <dd>{formatDate(state.data.info.session.createdAt)}</dd>
              <dt>Updated</dt>
              <dd>{formatDate(state.data.info.session.updatedAt)}</dd>
              {state.data.info.session.lastTaskStatus !== undefined && (
                <>
                  <dt>Last task</dt>
                  <dd>
                    <StatusBadge tone={taskStatusTone(state.data.info.session.lastTaskStatus)}>
                      {state.data.info.session.lastTaskStatus}
                    </StatusBadge>
                  </dd>
                </>
              )}
            </dl>
            {state.data.info.session.currentTask !== undefined && (
              <div className="current-task">
                <span className="muted">Current task</span>
                <span className="mono">{state.data.info.session.currentTask.taskId}</span>
                <StatusBadge tone={taskStatusTone(state.data.info.session.currentTask.status)}>
                  {state.data.info.session.currentTask.status}
                </StatusBadge>
              </div>
            )}
          </section>

          <section>
            <div className="section-title">
              <h3>Messages</h3>
              <span className="muted">{state.data.messages.messages.length}</span>
            </div>
            {state.data.messages.messages.length === 0 ? (
              <p className="muted">No Bridge task messages yet.</p>
            ) : (
              <ol className="message-list">
                {state.data.messages.messages.map((message) => (
                  <li key={message.taskId}>
                    <div className="log-meta">
                      <StatusBadge tone={taskStatusTone(message.status)}>
                        {message.status}
                      </StatusBadge>
                      <span className="mono">{message.taskId}</span>
                      <span className="muted">{formatTime(message.createdAt)}</span>
                    </div>
                    {message.toolsUsed.length > 0 && (
                      <div className="chip-row">
                        {message.toolsUsed.map((tool) => (
                          <span key={tool} className="chip">
                            {tool}
                          </span>
                        ))}
                      </div>
                    )}
                    {message.output.length > 0 && (
                      <pre className="output-block">{message.output}</pre>
                    )}
                    {message.error !== undefined && (
                      <p className="danger-text">
                        {message.error.code}: {message.error.message}
                      </p>
                    )}
                  </li>
                ))}
              </ol>
            )}
            {state.data.messages.nextCursor !== undefined && (
              <p className="muted">More messages are available in later pages.</p>
            )}
          </section>

          <p className="muted warning-text">
            Messages are Bridge task summaries, not the native agent transcript. They may contain
            sensitive model output.
          </p>
        </div>
      )}
    </Drawer>
  );
}

export function SessionsPage(): ReactElement {
  const [workspaceId, setWorkspaceId] = useState("");
  const [selected, setSelected] = useState<string>();

  const load = useCallback(
    () => rpc("sessions.list", workspaceId === "" ? {} : { workspaceId }),
    [workspaceId],
  );
  const state = usePolling(load, 3_000);
  const loadWorkspaces = useCallback(() => rpc("workspaces.list"), []);
  const workspaces = usePolling(loadWorkspaces, 15_000);

  if (state.data !== undefined && !state.data.enabled) {
    return (
      <EmptyState
        title="Sessions are disabled"
        description="Enable agents.opencode.enabled to create Bridge-managed sessions."
      />
    );
  }

  return (
    <div className="page-stack">
      {state.error !== undefined && <ErrorBanner message={state.error} />}

      <div className="toolbar">
        <div className="filters">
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
          <span className="muted">{state.data?.sessions.length ?? 0} sessions</span>
          <button type="button" className="button tiny ghost" onClick={state.refresh}>
            Refresh
          </button>
        </div>
      </div>

      {state.data === undefined ? (
        state.error === undefined && <p>Loading sessions…</p>
      ) : state.data.sessions.length === 0 ? (
        <EmptyState
          title="No sessions"
          description="Bridge sessions appear here when created through the agent_session tools."
        />
      ) : (
        <div className="table-wrap panel">
          <table>
            <thead>
              <tr>
                <th>Session</th>
                <th>Title</th>
                <th>Status</th>
                <th>Workspace</th>
                <th>Mode</th>
                <th>Current task</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {state.data.sessions.map((session) => (
                <tr key={session.sessionId}>
                  <td>
                    <button
                      type="button"
                      className="link-button mono"
                      onClick={() => setSelected(session.sessionId)}
                    >
                      {session.sessionId}
                    </button>
                  </td>
                  <td>{session.title}</td>
                  <td>
                    <StatusBadge tone={sessionStatusTone(session.status)}>
                      {session.status}
                    </StatusBadge>
                  </td>
                  <td>{session.workspaceId}</td>
                  <td>{session.mode}</td>
                  <td className="mono">{session.currentTaskId ?? "—"}</td>
                  <td className="muted">{formatDate(session.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="muted footnote">
        This page is read-only. Session prompt, close, and resume operations remain available only
        through their dedicated tools.
      </p>

      {selected !== undefined && (
        <SessionDetail sessionId={selected} onClose={() => setSelected(undefined)} />
      )}
    </div>
  );
}
