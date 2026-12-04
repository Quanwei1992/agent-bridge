import { type ReactElement, useCallback, useEffect, useState } from "react";
import type { UiApproval, UiApprovalStatus } from "../../../src/ui/contracts.ts";
import { rpc } from "../api/client.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { ErrorBanner } from "../components/ErrorBanner.tsx";
import { StatusBadge } from "../components/StatusBadge.tsx";
import { approvalStatusTone, formatCountdown, formatDate } from "../format.ts";
import { usePolling } from "../hooks/usePolling.ts";

type Filter = UiApprovalStatus | "all";

const FILTERS: ReadonlyArray<{ readonly value: Filter; readonly label: string }> = [
  { value: "pending", label: "Pending" },
  { value: "approved", label: "Approved" },
  { value: "denied", label: "Denied" },
  { value: "expired", label: "Expired" },
  { value: "used", label: "Used" },
  { value: "all", label: "All" },
];

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function riskLabel(operation: string): { label: string; tone: "ok" | "warn" | "bad" | "muted" } {
  if (operation.includes("delete") || operation.includes("changeset")) {
    return { label: "destructive", tone: "bad" };
  }
  if (operation.includes("build") || operation.includes("move")) {
    return { label: "high impact", tone: "warn" };
  }
  if (operation.includes("write") || operation.includes("patch")) {
    return { label: "write", tone: "warn" };
  }
  return { label: "review", tone: "muted" };
}

function ApprovalCard({
  approval,
  workspaceName,
  now,
  busy,
  onApprove,
  onDeny,
}: {
  readonly approval: UiApproval;
  readonly workspaceName: string;
  readonly now: number;
  readonly busy: boolean;
  readonly onApprove: () => void;
  readonly onDeny: () => void;
}): ReactElement {
  const risk = riskLabel(approval.operation);
  const pending = approval.status === "pending";

  const copy = (value: string): void => {
    if (navigator.clipboard !== undefined) {
      void navigator.clipboard.writeText(value);
    }
  };

  return (
    <article className={`approval-card ${pending ? "is-pending" : ""}`}>
      <header className="approval-head">
        <div>
          <div className="approval-title">
            <StatusBadge tone={risk.tone}>{risk.label}</StatusBadge>
            <span className="mono">{approval.operation}</span>
          </div>
          <p className="approval-summary">{approval.riskSummary}</p>
        </div>
        <StatusBadge tone={approvalStatusTone(approval.status)}>{approval.status}</StatusBadge>
      </header>

      <dl className="detail-grid compact">
        <dt>Workspace</dt>
        <dd>
          {workspaceName} <span className="muted mono">{approval.workspaceId}</span>
        </dd>
        <dt>Target</dt>
        <dd className="mono break-all">{approval.target}</dd>
        <dt>Requested</dt>
        <dd>
          {formatDate(approval.createdAt)}
          {approval.requestedBy !== undefined ? ` · ${approval.requestedBy}` : ""}
        </dd>
        <dt>Expires</dt>
        <dd>
          {formatDate(approval.expiresAt)}
          {pending && (
            <span
              className={`countdown ${formatCountdown(approval.expiresAt, now) === "expired" ? "expired" : ""}`}
            >
              {" "}
              · {formatCountdown(approval.expiresAt, now)}
            </span>
          )}
        </dd>
        {approval.taskId !== undefined && (
          <>
            <dt>Task</dt>
            <dd className="mono">{approval.taskId}</dd>
          </>
        )}
        {approval.resolvedAt !== undefined && (
          <>
            <dt>Resolved</dt>
            <dd>{formatDate(approval.resolvedAt)}</dd>
          </>
        )}
        {approval.usedAt !== undefined && (
          <>
            <dt>Used</dt>
            <dd>{formatDate(approval.usedAt)}</dd>
          </>
        )}
      </dl>

      <div className="hash-row">
        <span className="muted">paramsHash</span>
        <code className="hash">{approval.paramsHash}</code>
        <button
          type="button"
          className="button tiny ghost"
          onClick={() => copy(approval.paramsHash)}
        >
          Copy
        </button>
      </div>

      <footer className="approval-actions">
        <span className="muted mono">apr {approval.approvalId.slice(4, 12)}…</span>
        {pending && (
          <>
            <button type="button" className="button ghost" onClick={onDeny} disabled={busy}>
              Deny
            </button>
            <button type="button" className="button primary" onClick={onApprove} disabled={busy}>
              Approve once
            </button>
          </>
        )}
      </footer>
    </article>
  );
}

export function ApprovalsPage(): ReactElement {
  const [filter, setFilter] = useState<Filter>("pending");
  const [action, setAction] = useState<
    { readonly approval: UiApproval; readonly kind: "approve" | "deny" } | undefined
  >();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const now = useNow();

  const load = useCallback(
    () => rpc("approvals.list", filter === "all" ? { limit: 200 } : { status: filter, limit: 200 }),
    [filter],
  );
  const state = usePolling(load, 2_000);
  const loadWorkspaces = useCallback(() => rpc("workspaces.list"), []);
  const workspaces = usePolling(loadWorkspaces, 10_000);

  const workspaceNames = new Map(
    (workspaces.data?.workspaces ?? []).map((workspace) => [workspace.workspaceId, workspace.name]),
  );

  const perform = async (): Promise<void> => {
    if (action === undefined) return;
    setBusy(true);
    setNotice(undefined);
    try {
      if (action.kind === "approve") {
        await rpc("approvals.approve", { approvalId: action.approval.approvalId });
        setNotice(`Approved ${action.approval.operation}.`);
      } else {
        await rpc("approvals.deny", { approvalId: action.approval.approvalId });
        setNotice(`Denied ${action.approval.operation}.`);
      }
      setAction(undefined);
      state.refresh();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const data = state.data;
  if (data === undefined && state.error === undefined) return <p>Loading approvals…</p>;

  return (
    <div className="page-stack">
      {state.error !== undefined && <ErrorBanner message={state.error} />}
      {notice !== undefined && (
        <div className="banner" role="status">
          {notice}
        </div>
      )}
      {data !== undefined && !data.enabled && (
        <div className="banner banner-warn" role="status">
          Local approvals are disabled. Existing records stay visible, but approve/deny is
          unavailable.
        </div>
      )}

      <div className="toolbar">
        <div className="tabs" role="tablist" aria-label="Approval status">
          {FILTERS.map((item) => (
            <button
              key={item.value}
              type="button"
              role="tab"
              aria-selected={filter === item.value}
              className={`tab ${filter === item.value ? "active" : ""}`}
              onClick={() => setFilter(item.value)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div className="toolbar-meta">
          <span className="muted">
            {data?.total ?? 0} {filter === "all" ? "records" : filter}
          </span>
          <button type="button" className="button tiny ghost" onClick={state.refresh}>
            Refresh
          </button>
        </div>
      </div>

      {data?.truncated === true && (
        <p className="muted">Showing the first {data.approvals.length} records.</p>
      )}

      {data === undefined || data.approvals.length === 0 ? (
        <EmptyState
          title={filter === "pending" ? "No pending approvals" : "No matching approvals"}
          description={
            filter === "pending"
              ? "Approval requests appear here when a configured operation needs local consent."
              : "Try another status filter."
          }
        />
      ) : (
        <div className="approval-list">
          {data.approvals.map((approval) => (
            <ApprovalCard
              key={approval.approvalId}
              approval={approval}
              workspaceName={workspaceNames.get(approval.workspaceId) ?? approval.workspaceId}
              now={now}
              busy={busy}
              onApprove={() => setAction({ approval, kind: "approve" })}
              onDeny={() => setAction({ approval, kind: "deny" })}
            />
          ))}
        </div>
      )}

      {action !== undefined && (
        <ConfirmDialog
          title={action.kind === "approve" ? "Approve this request?" : "Deny this request?"}
          message={`${action.approval.operation} · ${action.approval.target}`}
          confirmLabel={action.kind === "approve" ? "Approve once" : "Deny"}
          busy={busy}
          danger={action.kind === "deny" || riskLabel(action.approval.operation).tone === "bad"}
          onConfirm={() => void perform()}
          onCancel={() => setAction(undefined)}
        />
      )}

      <p className="muted footnote">
        Approvals are local one-shot records. This UI has no audit log, attribution, or multi-user
        authorization; it only shows the existing local store.
      </p>
    </div>
  );
}
