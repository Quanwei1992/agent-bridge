import { type ReactElement, useCallback, useEffect, useState } from "react";
import { hasUiToken, rpc } from "./api/client.ts";
import { usePolling } from "./hooks/usePolling.ts";
import { ApprovalsPage } from "./pages/ApprovalsPage.tsx";
import { OverviewPage } from "./pages/OverviewPage.tsx";
import { SessionsPage } from "./pages/SessionsPage.tsx";
import { SetupPage } from "./pages/SetupPage.tsx";
import { TasksPage } from "./pages/TasksPage.tsx";
import { WorkspacesPage } from "./pages/WorkspacesPage.tsx";

type Tab = "overview" | "approvals" | "tasks" | "sessions" | "workspaces" | "setup";

const TABS: ReadonlyArray<{ readonly id: Tab; readonly label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "approvals", label: "Approvals" },
  { id: "tasks", label: "Tasks" },
  { id: "sessions", label: "Sessions" },
  { id: "workspaces", label: "Workspaces" },
  { id: "setup", label: "Setup" },
];

const TITLES: Record<Tab, string> = {
  overview: "Overview",
  approvals: "Approvals",
  tasks: "Tasks",
  sessions: "Sessions",
  workspaces: "Workspaces",
  setup: "Setup",
};

function TokenGate(): ReactElement {
  return (
    <div className="token-gate">
      <div className="token-card">
        <p className="eyebrow">Agent Bridge</p>
        <h1>Reopen the local UI URL</h1>
        <p>
          This page needs the one-time token printed by <code>agent-bridge start</code>. The token
          is in the URL fragment and is never stored on disk.
        </p>
        <p className="muted">
          Start the service (the UI is on by default), then open the printed{" "}
          <code>/ui/#token=…</code> URL in this browser.
        </p>
      </div>
    </div>
  );
}

export function App(): ReactElement {
  const [tab, setTab] = useState<Tab>("overview");
  const [tokenPresent, setTokenPresent] = useState(hasUiToken());

  useEffect(() => {
    const onUnauthorized = (): void => setTokenPresent(false);
    window.addEventListener("agent-bridge:unauthorized", onUnauthorized);
    return () => window.removeEventListener("agent-bridge:unauthorized", onUnauthorized);
  }, []);

  useEffect(() => {
    if (!tokenPresent) return;
    let cancelled = false;
    void rpc("setup.status")
      .then((status) => {
        if (!cancelled && !status.configured) setTab("setup");
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [tokenPresent]);

  const loadApprovals = useCallback(
    () => rpc("approvals.list", { status: "pending", limit: 500 }),
    [],
  );
  const approvals = usePolling(loadApprovals, 2_500);
  const pendingCount = approvals.data?.total ?? 0;

  if (!tokenPresent) return <TokenGate />;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">AB</span>
          <div>
            <strong>Agent Bridge</strong>
            <span className="muted">Local UI</span>
          </div>
        </div>

        <nav className="nav" aria-label="Sections">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nav-item ${tab === item.id ? "active" : ""}`}
              onClick={() => setTab(item.id)}
              aria-current={tab === item.id ? "page" : undefined}
            >
              <span>{item.label}</span>
              {item.id === "approvals" && pendingCount > 0 && (
                <span className="nav-count" title={`${pendingCount} pending approvals`}>
                  {pendingCount}
                </span>
              )}
            </button>
          ))}
        </nav>

        <div className="sidebar-footer">
          <span className="dot" />
          <span>Loopback only</span>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div>
            <p className="eyebrow">Agent Bridge</p>
            <h1>{TITLES[tab]}</h1>
          </div>
          {approvals.error !== undefined && (
            <span className="topbar-note" role="status">
              {approvals.error}
            </span>
          )}
        </header>

        {tab === "overview" && <OverviewPage />}
        {tab === "approvals" && <ApprovalsPage />}
        {tab === "tasks" && <TasksPage />}
        {tab === "sessions" && <SessionsPage />}
        {tab === "workspaces" && <WorkspacesPage />}
        {tab === "setup" && <SetupPage />}
      </main>
    </div>
  );
}
