import { type ReactElement, useCallback, useEffect, useState } from "react";
import type {
  UiAgentMode,
  UiSetupApplyParams,
  UiSetupStatus,
  UiWorkspacePreset,
} from "../../../src/ui/contracts.ts";
import { rpc } from "../api/client.ts";
import { ErrorBanner } from "../components/ErrorBanner.tsx";
import { errorMessage } from "../format.ts";

const PRESETS: readonly UiWorkspacePreset[] = ["readonly", "review", "write", "coding"];

function sourceLabel(source: string): string {
  if (source === "bundled") return "bundled with Agent Bridge";
  if (source === "installed") return "installed under %APPDATA%\\agent-bridge\\bin";
  if (source === "configured") return "configured path";
  if (source === "path") return "PATH";
  return "missing";
}

export function SetupPage(): ReactElement {
  const [status, setStatus] = useState<UiSetupStatus | undefined>(undefined);
  const [tunnelState, setTunnelState] = useState<string | undefined>(undefined);
  const [tunnelDetail, setTunnelDetail] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [tunnelEnabled, setTunnelEnabled] = useState(false);
  const [tunnelId, setTunnelId] = useState("");
  const [runtimeKey, setRuntimeKey] = useState("");
  const [proxy, setProxy] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  const [workspaceName, setWorkspaceName] = useState("");
  const [preset, setPreset] = useState<UiWorkspacePreset>("review");
  const [agentEnabled, setAgentEnabled] = useState(false);
  const [agentMode, setAgentMode] = useState<UiAgentMode>("plan");
  const [agentModel, setAgentModel] = useState("");
  const [ackBuild, setAckBuild] = useState(false);
  const [desktopEnabled, setDesktopEnabled] = useState(false);
  const [allowDraftLink, setAllowDraftLink] = useState(false);
  const [ackDraftLink, setAckDraftLink] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [next, health] = await Promise.all([rpc("setup.status"), rpc("ui.health")]);
      setStatus(next);
      setTunnelState(health.health.tunnel.state);
      setTunnelDetail(health.health.tunnel.detail);
      setTunnelEnabled(next.tunnel.enabled);
      setTunnelId(next.tunnel.tunnelId);
      setProxy(next.tunnel.proxy);
      setAgentEnabled(next.agent.enabled);
      setAgentMode(next.agent.mode);
      setAgentModel(next.agent.model);
      setDesktopEnabled(next.desktop.enabled);
      setAllowDraftLink(next.desktop.allowComposerDraftLink);
      setError(undefined);
    } catch (loadError) {
      setError(errorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const apply = useCallback(async () => {
    setSaving(true);
    setError(undefined);
    setNotice(undefined);
    const params: UiSetupApplyParams = {
      tunnel: {
        enabled: tunnelEnabled,
        ...(tunnelId.trim().length === 0 ? {} : { tunnelId: tunnelId.trim() }),
        ...(runtimeKey.length === 0 ? {} : { runtimeKey }),
        proxy,
      },
      ...(status !== undefined && status.workspaceCount === 0 && workspacePath.trim().length > 0
        ? {
            workspace: {
              path: workspacePath.trim(),
              ...(workspaceName.trim().length === 0 ? {} : { name: workspaceName.trim() }),
              preset,
            },
          }
        : {}),
      agent: {
        enabled: agentEnabled,
        mode: agentMode,
        ...(agentModel.trim().length === 0 ? {} : { model: agentModel.trim() }),
        acknowledgeBuildMode: ackBuild,
      },
      desktop: {
        enabled: desktopEnabled,
        allowComposerDraftLink: allowDraftLink,
        acknowledgeComposerDraftLink: ackDraftLink,
      },
    };

    try {
      await rpc("setup.apply", params);
      setRuntimeKey("");
      setNotice(
        "Settings saved. Workspace changes are active immediately; Tunnel/Agent/Desktop changes are applied live. Check the tunnel/health status below and refresh your MCP client if its tool list changed.",
      );
      await load();
    } catch (applyError) {
      setError(errorMessage(applyError));
    } finally {
      setSaving(false);
    }
  }, [
    ackBuild,
    ackDraftLink,
    agentEnabled,
    agentMode,
    agentModel,
    allowDraftLink,
    desktopEnabled,
    load,
    preset,
    proxy,
    runtimeKey,
    status,
    tunnelEnabled,
    tunnelId,
    workspaceName,
    workspacePath,
  ]);

  if (loading && status === undefined) {
    return <p className="muted">Loading setup status…</p>;
  }

  return (
    <div className="page-stack">
      {error !== undefined && <ErrorBanner message={error} />}
      {notice !== undefined && <div className="banner banner-ok">{notice}</div>}
      {tunnelState === "failed" && (
        <div className="banner banner-warn">
          Tunnel-client is not running. Check the tunnel ID, runtime key, proxy and tunnel-client
          availability, then save again.
        </div>
      )}
      {status !== undefined && !status.configured && (
        <div className="banner banner-warn">
          Agent Bridge is running with local-only defaults. Configure a tunnel and at least one
          workspace to use it from ChatGPT.
        </div>
      )}

      <section className="panel">
        <div className="panel-header">
          <h2>Secure MCP Tunnel</h2>
          <p className="muted">
            The tunnel runtime key is stored in the local plaintext config and is never shown again.
            Leave it blank to keep the existing key.
          </p>
        </div>
        <div className="form-grid">
          <label className="span-2">
            <input
              type="checkbox"
              checked={tunnelEnabled}
              onChange={(event) => setTunnelEnabled(event.target.checked)}
            />{" "}
            Use Secure MCP Tunnel
          </label>
          <label>
            Tunnel ID
            <input
              value={tunnelId}
              onChange={(event) => setTunnelId(event.target.value)}
              placeholder="tunnel_..."
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label>
            Runtime key
            <input
              type="password"
              value={runtimeKey}
              onChange={(event) => setRuntimeKey(event.target.value)}
              placeholder={
                status?.tunnel.runtimeKeyConfigured
                  ? "Configured — leave blank to keep"
                  : "Required when the tunnel is enabled"
              }
              autoComplete="new-password"
              spellCheck={false}
            />
          </label>
          <label className="span-2">
            Proxy (optional)
            <input
              value={proxy}
              onChange={(event) => setProxy(event.target.value)}
              placeholder="http://proxy.example:3128"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <div className="span-2 muted">
            tunnel-client:{" "}
            {status === undefined
              ? "unknown"
              : `${status.tunnel.client.available ? (status.tunnel.client.version ?? "available") : "not available"} (${sourceLabel(status.tunnel.client.source)})`}
            {status !== undefined && !status.tunnel.client.available && (
              <span className="danger-text">
                {" "}
                Reinstall Agent Bridge or install the official tunnel-client.
              </span>
            )}
          </div>
          <div className="span-2 muted">
            Runtime state: {tunnelState ?? "unknown"}
            {tunnelDetail === undefined ? "" : ` (${tunnelDetail})`}
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-header">
          <h2>Workspace</h2>
          <p className="muted">
            Register an existing local directory. The path is canonicalized and the preset controls
            file, Git, Agent and Desktop permissions.
          </p>
        </div>
        {status !== undefined && status.workspaceCount > 0 ? (
          <p className="muted">
            {status.workspaceCount} workspace(s) are already registered. Manage them on the
            Workspaces page.
          </p>
        ) : (
          <div className="form-grid">
            <label className="span-2">
              Absolute path
              <input
                value={workspacePath}
                onChange={(event) => setWorkspacePath(event.target.value)}
                placeholder="C:\projects\my-app"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label>
              Name (optional)
              <input
                value={workspaceName}
                onChange={(event) => setWorkspaceName(event.target.value)}
                placeholder="my-app"
                autoComplete="off"
              />
            </label>
            <label>
              Preset
              <select
                value={preset}
                onChange={(event) => setPreset(event.target.value as UiWorkspacePreset)}
              >
                {PRESETS.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
      </section>

      <section className="panel">
        <div className="panel-header">
          <h2>OpenCode Agent</h2>
          <p className="muted">
            Optional. Agent changes apply immediately, but existing MCP clients may need to refresh
            their tool list.
          </p>
        </div>
        <div className="form-grid">
          <label className="span-2">
            <input
              type="checkbox"
              checked={agentEnabled}
              disabled={status !== undefined && !status.agent.available && !status.agent.enabled}
              onChange={(event) => setAgentEnabled(event.target.checked)}
            />{" "}
            Enable OpenCode Agent
          </label>
          <div className="span-2 muted">
            {status?.agent.available
              ? `Detected: ${status.agent.command ?? "OpenCode CLI"}`
              : "OpenCode CLI was not detected. Install OpenCode and reload this page."}
          </div>
          <label>
            Default mode
            <select
              value={agentMode}
              onChange={(event) => setAgentMode(event.target.value as UiAgentMode)}
            >
              <option value="plan">plan</option>
              <option value="build">build</option>
            </select>
          </label>
          <label>
            Model (optional)
            <input
              value={agentModel}
              onChange={(event) => setAgentModel(event.target.value)}
              placeholder="provider/model"
              autoComplete="off"
            />
          </label>
          {agentEnabled && agentMode === "build" && (
            <label className="span-2 warning-text">
              <input
                type="checkbox"
                checked={ackBuild}
                onChange={(event) => setAckBuild(event.target.checked)}
              />{" "}
              I understand build mode auto-approves file and shell tools and is not a sandbox.
            </label>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panel-header">
          <h2>OpenCode Desktop Handoff</h2>
          <p className="muted">
            Optional. Requires OpenCode Desktop. Workspace desktop permissions still control each
            operation.
          </p>
        </div>
        <div className="form-grid">
          <label className="span-2">
            <input
              type="checkbox"
              checked={desktopEnabled}
              onChange={(event) => setDesktopEnabled(event.target.checked)}
            />{" "}
            Enable Desktop Handoff
          </label>
          <div className="span-2 muted">
            {status?.desktop.available
              ? `Detected: ${status.desktop.command ?? "OpenCode Desktop"}`
              : "OpenCode Desktop executable was not detected; service discovery may still work."}
          </div>
          <label className="span-2 warning-text">
            <input
              type="checkbox"
              checked={allowDraftLink}
              onChange={(event) => setAllowDraftLink(event.target.checked)}
            />{" "}
            Allow composer draft links (new draft tab only; prompt content enters a URL)
          </label>
          {desktopEnabled && allowDraftLink && (
            <label className="span-2 warning-text">
              <input
                type="checkbox"
                checked={ackDraftLink}
                onChange={(event) => setAckDraftLink(event.target.checked)}
              />{" "}
              I understand draft links are experimental and may leave prompt content in
              logs/history.
            </label>
          )}
        </div>
      </section>

      <div className="toolbar">
        <button
          className="button primary"
          type="button"
          disabled={saving || status === undefined}
          onClick={() => void apply()}
        >
          {saving ? "Applying…" : "Save and apply"}
        </button>
        <span className="muted">
          Applying while tasks are queued or running is rejected. Restarting is not required.
        </span>
      </div>
    </div>
  );
}
