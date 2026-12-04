import { type ReactElement, useCallback, useState } from "react";
import type {
  UiPermissionPolicy,
  UiWorkspaceAdmin,
  UiWorkspacePermissions,
  UiWorkspacePreset,
  UiWorkspacePresetInfo,
} from "../../../src/ui/contracts.ts";
import { rpc } from "../api/client.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { Drawer } from "../components/Drawer.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { ErrorBanner } from "../components/ErrorBanner.tsx";
import { StatusBadge } from "../components/StatusBadge.tsx";
import { errorMessage } from "../format.ts";
import { usePolling } from "../hooks/usePolling.ts";

const WORKSPACE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const WRITE_POLICIES: readonly UiPermissionPolicy[] = ["allow", "approval", "deny"];
const READ_POLICIES: readonly UiPermissionPolicy[] = ["allow", "deny"];
const PRESET_ORDER: readonly UiWorkspacePreset[] = ["readonly", "review", "write", "coding"];

type PermissionGroup = keyof UiWorkspacePermissions;

interface PermissionAction {
  readonly key: string;
  readonly label: string;
  readonly value: UiPermissionPolicy;
  readonly options: readonly UiPermissionPolicy[];
  readonly onChange: (value: UiPermissionPolicy) => void;
}

function clonePermissions(permissions: UiWorkspacePermissions): UiWorkspacePermissions {
  return JSON.parse(JSON.stringify(permissions)) as UiWorkspacePermissions;
}

function setPermission(
  permissions: UiWorkspacePermissions,
  group: PermissionGroup,
  action: string,
  value: UiPermissionPolicy,
): UiWorkspacePermissions {
  const current = permissions[group] as unknown as Record<string, string>;
  return {
    ...permissions,
    [group]: { ...current, [action]: value },
  } as UiWorkspacePermissions;
}

function permissionEntries(permissions: UiWorkspacePermissions): Array<[string, string]> {
  const result: Array<[string, string]> = [];
  for (const group of Object.keys(permissions) as PermissionGroup[]) {
    const values = permissions[group] as unknown as Record<string, string>;
    for (const [action, policy] of Object.entries(values)) {
      if (policy !== "deny") result.push([`${group}.${action}`, policy]);
    }
  }
  return result;
}

function PermissionSelect({
  ariaLabel,
  value,
  options,
  disabled,
  onChange,
}: {
  readonly ariaLabel: string;
  readonly value: string;
  readonly options: readonly UiPermissionPolicy[];
  readonly disabled?: boolean;
  readonly onChange: (value: UiPermissionPolicy) => void;
}): ReactElement {
  return (
    <select
      aria-label={ariaLabel}
      className="policy-select"
      value={value}
      disabled={disabled === true}
      onChange={(event) => onChange(event.target.value as UiPermissionPolicy)}
    >
      {options.map((option) => (
        <option key={option} value={option}>
          {option}
        </option>
      ))}
    </select>
  );
}

function PermissionRow({
  label,
  actions,
}: {
  readonly label: string;
  readonly actions: readonly PermissionAction[];
}): ReactElement {
  return (
    <tr>
      <th scope="row">{label}</th>
      {actions.map((action) => (
        <td key={action.key}>
          <span className="permission-label">{action.label}</span>
          <PermissionSelect
            ariaLabel={`${label}.${action.label}`}
            value={action.value}
            options={action.options}
            disabled={action.options.length === 1}
            onChange={action.onChange}
          />
        </td>
      ))}
    </tr>
  );
}

function PermissionEditor({
  permissions,
  onChange,
}: {
  readonly permissions: UiWorkspacePermissions;
  readonly onChange: (permissions: UiWorkspacePermissions) => void;
}): ReactElement {
  const actions = (
    group: PermissionGroup,
    specs: ReadonlyArray<{
      key: string;
      label: string;
      policies: readonly UiPermissionPolicy[];
    }>,
  ): PermissionAction[] =>
    specs.map((spec) => ({
      key: spec.key,
      label: spec.label,
      value: ((permissions[group] as unknown as Record<string, string>)[spec.key] ??
        "deny") as UiPermissionPolicy,
      options: spec.policies,
      onChange: (value) => onChange(setPermission(permissions, group, spec.key, value)),
    }));

  return (
    <div className="table-wrap permission-editor">
      <table>
        <thead>
          <tr>
            <th>Group</th>
            <th>Permissions</th>
          </tr>
        </thead>
        <tbody>
          <PermissionRow
            label="filesystem"
            actions={actions("filesystem", [
              { key: "read", label: "read", policies: READ_POLICIES },
              { key: "write", label: "write", policies: WRITE_POLICIES },
              { key: "copy", label: "copy", policies: WRITE_POLICIES },
              { key: "move", label: "move", policies: WRITE_POLICIES },
              { key: "delete", label: "delete", policies: WRITE_POLICIES },
            ])}
          />
          <PermissionRow
            label="git"
            actions={actions("git", [
              { key: "read", label: "read", policies: READ_POLICIES },
              { key: "stage", label: "stage", policies: WRITE_POLICIES },
              { key: "commit", label: "commit", policies: WRITE_POLICIES },
            ])}
          />
          <PermissionRow
            label="agent"
            actions={actions("agent", [
              { key: "plan", label: "plan", policies: WRITE_POLICIES },
              { key: "build", label: "build", policies: WRITE_POLICIES },
            ])}
          />
          <PermissionRow
            label="command"
            actions={actions("command", [
              { key: "profiles", label: "profiles", policies: WRITE_POLICIES },
              { key: "arbitrary", label: "arbitrary", policies: ["deny"] },
            ])}
          />
          <PermissionRow
            label="artifact"
            actions={actions("artifact", [
              { key: "read", label: "read", policies: READ_POLICIES },
              { key: "upload", label: "upload", policies: WRITE_POLICIES },
            ])}
          />
          <PermissionRow
            label="desktop"
            actions={actions("desktop", [
              { key: "create", label: "create", policies: WRITE_POLICIES },
              { key: "draft", label: "draft", policies: WRITE_POLICIES },
              { key: "open", label: "open", policies: WRITE_POLICIES },
              { key: "read", label: "read", policies: READ_POLICIES },
            ])}
          />
        </tbody>
      </table>
    </div>
  );
}

function WorkspaceForm({
  mode,
  workspace,
  presets,
  onClose,
  onSaved,
}: {
  readonly mode: "create" | "edit";
  readonly workspace?: UiWorkspaceAdmin;
  readonly presets: readonly UiWorkspacePresetInfo[];
  readonly onClose: () => void;
  readonly onSaved: () => void;
}): ReactElement {
  const readonlyPreset = presets.find((preset) => preset.name === "readonly") ?? presets[0];
  const [id, setId] = useState(workspace?.workspaceId ?? "");
  const [path, setPath] = useState(workspace?.path ?? "");
  const [name, setName] = useState(workspace?.name ?? "");
  const [preset, setPreset] = useState<UiWorkspacePreset | "custom">(
    mode === "create" ? "readonly" : "custom",
  );
  const [permissions, setPermissions] = useState<UiWorkspacePermissions>(() =>
    clonePermissions(
      workspace?.permissions ??
        readonlyPreset?.permissions ?? {
          filesystem: { read: "allow", write: "deny", copy: "deny", move: "deny", delete: "deny" },
          git: { read: "allow", stage: "deny", commit: "deny" },
          agent: { plan: "deny", build: "deny" },
          command: { profiles: "deny", arbitrary: "deny" },
          artifact: { read: "allow", upload: "deny" },
          desktop: { create: "deny", draft: "deny", open: "deny", read: "deny" },
        },
    ),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const applyPreset = (value: UiWorkspacePreset | "custom"): void => {
    setPreset(value);
    if (value === "custom") return;
    const selected = presets.find((item) => item.name === value);
    if (selected !== undefined) setPermissions(clonePermissions(selected.permissions));
  };

  const save = async (): Promise<void> => {
    setError(undefined);
    if (path.trim().length === 0) {
      setError("Workspace path is required.");
      return;
    }
    if (mode === "create" && !WORKSPACE_ID_PATTERN.test(id.trim())) {
      setError("Workspace id must match ^[a-z0-9][a-z0-9_-]{0,63}$.");
      return;
    }
    const editing = workspace;
    if (mode === "edit" && editing === undefined) {
      setError("Workspace is missing.");
      return;
    }

    setBusy(true);
    try {
      if (mode === "create") {
        await rpc("workspaces.create", {
          path: path.trim(),
          ...(id.trim() === "" ? {} : { id: id.trim() }),
          ...(name.trim() === "" ? {} : { name: name.trim() }),
          permissions,
        });
      } else if (editing !== undefined) {
        await rpc("workspaces.update", {
          workspaceId: editing.workspaceId,
          ...(path.trim() === editing.path ? {} : { path: path.trim() }),
          name: name.trim() === "" ? null : name.trim(),
          permissions,
        });
      }
      onSaved();
      onClose();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Drawer
      title={mode === "create" ? "Add workspace" : `Edit ${workspace?.workspaceId ?? "workspace"}`}
      subtitle="Changes are written to config.json and applied immediately to new operations."
      onClose={onClose}
    >
      <div className="page-stack">
        {error !== undefined && <ErrorBanner message={error} />}

        <section className="form-grid">
          <label>
            Workspace ID
            <input
              value={id}
              onChange={(event) => setId(event.target.value)}
              placeholder="my-project"
              disabled={mode === "edit"}
              autoComplete="off"
            />
          </label>
          <label>
            Display name
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Optional"
              autoComplete="off"
            />
          </label>
          <label className="span-2">
            Absolute directory path
            <input
              value={path}
              onChange={(event) => setPath(event.target.value)}
              placeholder="C:\projects\my-app"
              autoComplete="off"
            />
          </label>
          <label>
            Start from preset
            <select
              value={preset}
              onChange={(event) => applyPreset(event.target.value as UiWorkspacePreset | "custom")}
            >
              <option value="custom">custom</option>
              {PRESET_ORDER.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </label>
        </section>

        <section>
          <div className="section-title">
            <h3>Permissions</h3>
            <span className="muted">
              Reads allow/deny; writes and Agent actions allow/approval/deny.
            </span>
          </div>
          <PermissionEditor
            permissions={permissions}
            onChange={(next) => {
              setPermissions(next);
              setPreset("custom");
            }}
          />
        </section>

        <div className="modal-actions">
          <button type="button" className="button ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="button primary"
            onClick={() => void save()}
            disabled={busy}
          >
            {busy ? "Saving…" : mode === "create" ? "Add workspace" : "Save changes"}
          </button>
        </div>

        <p className="muted footnote">
          Removing a registration never deletes files. Path changes and deletion are blocked while
          the workspace has active tasks or non-closed sessions.
        </p>
      </div>
    </Drawer>
  );
}

function WorkspaceCard({
  workspace,
  onEdit,
  onDelete,
}: {
  readonly workspace: UiWorkspaceAdmin;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}): ReactElement {
  const activePermissions = permissionEntries(workspace.permissions).filter(
    ([, policy]) => policy === "allow" || policy === "approval",
  );

  return (
    <article className="panel workspace-card">
      <header className="panel-header">
        <div>
          <h2>{workspace.name ?? workspace.workspaceId}</h2>
          <p className="muted mono">
            {workspace.workspaceId} · {workspace.path}
          </p>
        </div>
        <div className="card-badges">
          <StatusBadge tone={workspace.available ? "ok" : "bad"}>
            {workspace.available ? "available" : "unavailable"}
          </StatusBadge>
          <StatusBadge tone={workspace.applied ? "ok" : "warn"}>
            {workspace.applied ? "live" : "reload needed"}
          </StatusBadge>
        </div>
      </header>

      <div className="chip-row">
        {activePermissions.length === 0 ? (
          <span className="muted">No elevated permissions</span>
        ) : (
          activePermissions.map(([name, policy]) => (
            <span key={name} className="chip">
              {name}: {policy}
            </span>
          ))
        )}
      </div>

      <footer className="workspace-actions">
        <button type="button" className="button tiny ghost" onClick={onEdit}>
          Edit
        </button>
        <button type="button" className="button tiny danger" onClick={onDelete}>
          Remove
        </button>
      </footer>
    </article>
  );
}

export function WorkspacesPage(): ReactElement {
  const loadAdmin = useCallback(() => rpc("workspaces.adminList"), []);
  const loadPresets = useCallback(() => rpc("workspaces.presets"), []);
  const admin = usePolling(loadAdmin, 5_000);
  const presets = usePolling(loadPresets, 60_000);
  const [form, setForm] = useState<{ mode: "create" | "edit"; workspace?: UiWorkspaceAdmin }>();
  const [deleteTarget, setDeleteTarget] = useState<UiWorkspaceAdmin>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [actionError, setActionError] = useState<string>();

  const reload = async (): Promise<void> => {
    setBusy(true);
    setActionError(undefined);
    try {
      await rpc("workspaces.reload");
      setNotice("Configuration reloaded from disk.");
      admin.refresh();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (deleteTarget === undefined) return;
    setBusy(true);
    setActionError(undefined);
    try {
      await rpc("workspaces.delete", { workspaceId: deleteTarget.workspaceId });
      setNotice(`Removed registration for ${deleteTarget.workspaceId}. Files were not changed.`);
      setDeleteTarget(undefined);
      admin.refresh();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const data = admin.data;
  const workspaces = data?.workspaces ?? [];
  const canAdd = presets.data !== undefined;

  return (
    <div className="page-stack">
      {admin.error !== undefined && <ErrorBanner message={admin.error} />}
      {actionError !== undefined && <ErrorBanner message={actionError} />}
      {notice !== undefined && (
        <div className="banner" role="status">
          {notice}
        </div>
      )}
      {data?.reloadRequired === true && (
        <div className="banner banner-warn" role="status">
          <span>config.json differs from the running snapshot.</span>
          <button
            type="button"
            className="button tiny ghost"
            onClick={() => void reload()}
            disabled={busy}
          >
            Reload config
          </button>
        </div>
      )}

      <div className="toolbar">
        <span className="muted">
          {workspaces.length} registered workspace{workspaces.length === 1 ? "" : "s"}
        </span>
        <div className="toolbar-meta">
          <button type="button" className="button tiny ghost" onClick={admin.refresh}>
            Refresh
          </button>
          <button
            type="button"
            className="button primary tiny"
            onClick={() => setForm({ mode: "create" })}
            disabled={!canAdd}
            title={canAdd ? undefined : "Loading workspace presets"}
          >
            Add workspace
          </button>
        </div>
      </div>

      {data === undefined ? (
        admin.error === undefined && <p>Loading workspaces…</p>
      ) : workspaces.length === 0 ? (
        <EmptyState
          title="No workspaces"
          description="Add an existing directory to expose it to MCP tools and the Agent."
        />
      ) : (
        <div className="workspace-grid">
          {workspaces.map((workspace) => (
            <WorkspaceCard
              key={workspace.workspaceId}
              workspace={workspace}
              onEdit={() => setForm({ mode: "edit", workspace })}
              onDelete={() => setDeleteTarget(workspace)}
            />
          ))}
        </div>
      )}

      <p className="muted footnote">
        Workspace registration and permissions are saved to config.json. The running process applies
        them immediately to new operations; an already-running task keeps its existing workspace
        root/permissions until it finishes. Removal never deletes files, and is blocked while active
        tasks or non-closed sessions exist. External edits can be applied with “Reload config”.
      </p>

      {form !== undefined && (
        <WorkspaceForm
          mode={form.mode}
          {...(form.workspace === undefined ? {} : { workspace: form.workspace })}
          presets={presets.data?.presets ?? []}
          onClose={() => setForm(undefined)}
          onSaved={() => {
            setNotice(
              form.mode === "create"
                ? "Workspace added and applied to new operations."
                : "Workspace updated and applied to new operations.",
            );
            admin.refresh();
          }}
        />
      )}

      {deleteTarget !== undefined && (
        <ConfirmDialog
          title={`Remove ${deleteTarget.workspaceId}?`}
          message="This removes the registration from config.json. Files on disk are not deleted. Active tasks and non-closed sessions block removal."
          confirmLabel="Remove registration"
          busy={busy}
          danger
          onConfirm={() => void remove()}
          onCancel={() => setDeleteTarget(undefined)}
        />
      )}
    </div>
  );
}
