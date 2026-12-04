import { type ReactElement, useCallback } from "react";
import { rpc } from "../api/client.ts";
import { EmptyState } from "../components/EmptyState.tsx";
import { ErrorBanner } from "../components/ErrorBanner.tsx";
import { StatusBadge } from "../components/StatusBadge.tsx";
import { formatDate, taskStatusTone } from "../format.ts";
import { usePolling } from "../hooks/usePolling.ts";

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

export function OverviewPage(): ReactElement {
  const load = useCallback(async () => {
    const [health, workspaces, tasks, approvals, sessions] = await Promise.all([
      rpc("ui.health"),
      rpc("workspaces.list"),
      rpc("tasks.list", { limit: 100 }),
      rpc("approvals.list", { status: "pending", limit: 500 }),
      rpc("sessions.list", {}),
    ]);
    return { health, workspaces, tasks, approvals, sessions };
  }, []);

  const state = usePolling(load, 5_000);
  const data = state.data;

  if (data === undefined) {
    return state.error !== undefined ? <ErrorBanner message={state.error} /> : <p>Loading…</p>;
  }

  const health = data.health.health;
  const workspaces = data.workspaces.workspaces;
  const available = workspaces.filter((workspace) => workspace.available).length;
  const running = data.tasks.tasks.filter((task) => task.status === "running").length;
  const queued = data.tasks.tasks.filter((task) => task.status === "queued").length;
  const activeSessions = data.sessions.sessions.filter(
    (session) => session.status === "active" || session.status === "running",
  ).length;

  return (
    <div className="page-stack">
      {state.error !== undefined && <ErrorBanner message={state.error} />}

      <section className="stat-grid">
        <article className="stat-card">
          <span className="stat-label">Pending approvals</span>
          <strong className={data.approvals.total > 0 ? "stat-warn" : ""}>
            {data.approvals.total}
          </strong>
          <span className="muted">
            {data.approvals.enabled ? "one-shot local requests" : "approvals disabled"}
          </span>
        </article>
        <article className="stat-card">
          <span className="stat-label">Tasks</span>
          <strong>{running + queued}</strong>
          <span className="muted">
            {running} running · {queued} queued
          </span>
        </article>
        <article className="stat-card">
          <span className="stat-label">Workspaces</span>
          <strong>
            {available}/{workspaces.length}
          </strong>
          <span className="muted">available</span>
        </article>
        <article className="stat-card">
          <span className="stat-label">Sessions</span>
          <strong>{activeSessions}</strong>
          <span className="muted">{data.sessions.enabled ? "active" : "agent disabled"}</span>
        </article>
      </section>

      <section className="panel">
        <div className="panel-header">
          <h2>Service</h2>
          <StatusBadge tone={health.status === "ok" ? "ok" : "bad"}>{health.status}</StatusBadge>
        </div>
        <dl className="detail-grid">
          <dt>Version</dt>
          <dd>{health.version}</dd>
          <dt>Uptime</dt>
          <dd>{formatUptime(health.uptimeSeconds)}</dd>
          <dt>Transport</dt>
          <dd>{health.transport}</dd>
          <dt>Tunnel</dt>
          <dd>
            <StatusBadge
              tone={
                health.tunnel.state === "running"
                  ? "ok"
                  : health.tunnel.state === "disabled"
                    ? "muted"
                    : "warn"
              }
            >
              {health.tunnel.state}
            </StatusBadge>
            {health.tunnel.detail !== undefined && (
              <span className="muted"> {health.tunnel.detail}</span>
            )}
          </dd>
          <dt>Runtime</dt>
          <dd>
            Node {health.runtime.node}
            {health.runtime.bun !== undefined ? ` · Bun ${health.runtime.bun}` : ""} ·{" "}
            {health.runtime.platform}/{health.runtime.arch}
          </dd>
          {health.desktopHandoff !== undefined && (
            <>
              <dt>Desktop handoff</dt>
              <dd>
                <StatusBadge tone={health.desktopHandoff.serverConnected === true ? "ok" : "muted"}>
                  {health.desktopHandoff.available === true ? "available" : "unavailable"}
                </StatusBadge>
                {health.desktopHandoff.errorCode !== undefined && (
                  <span className="muted"> {health.desktopHandoff.errorCode}</span>
                )}
              </dd>
            </>
          )}
        </dl>
        <div className="chip-row">
          {health.capabilities.map((capability) => (
            <span key={capability} className="chip">
              {capability}
            </span>
          ))}
        </div>
      </section>

      <section className="panel">
        <div className="panel-header">
          <h2>Workspaces</h2>
          <span className="muted">{workspaces.length} registered</span>
        </div>
        {workspaces.length === 0 ? (
          <EmptyState
            title="No workspaces"
            description="Register a workspace with agent-bridge workspace add."
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>ID</th>
                  <th>Root</th>
                  <th>Availability</th>
                  <th>Tasks</th>
                  <th>Checked</th>
                </tr>
              </thead>
              <tbody>
                {workspaces.map((workspace) => (
                  <tr key={workspace.workspaceId}>
                    <td>{workspace.name}</td>
                    <td className="mono">{workspace.workspaceId}</td>
                    <td className="mono">{workspace.rootLabel}</td>
                    <td>
                      <StatusBadge tone={workspace.available ? "ok" : "bad"}>
                        {workspace.available ? "available" : "unavailable"}
                      </StatusBadge>
                      {workspace.unavailableReason !== undefined && (
                        <span className="muted"> {workspace.unavailableReason}</span>
                      )}
                    </td>
                    <td>
                      {workspace.taskSummary === undefined
                        ? "—"
                        : `${workspace.taskSummary.running} running / ${workspace.taskSummary.total}`}
                    </td>
                    <td className="muted">{formatDate(workspace.checkedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel">
        <div className="panel-header">
          <h2>Recent tasks</h2>
          <span className="muted">{data.tasks.tasks.length} shown</span>
        </div>
        {data.tasks.tasks.length === 0 ? (
          <EmptyState title="No tasks yet" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Task</th>
                  <th>Status</th>
                  <th>Workspace</th>
                  <th>Mode</th>
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                {data.tasks.tasks.slice(0, 8).map((task) => (
                  <tr key={task.taskId}>
                    <td className="mono">{task.taskId}</td>
                    <td>
                      <StatusBadge tone={taskStatusTone(task.status)}>{task.status}</StatusBadge>
                    </td>
                    <td>{task.workspaceId}</td>
                    <td>{task.mode ?? "—"}</td>
                    <td className="muted">{formatDate(task.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
