import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfigFile, saveConfig } from "../../src/config/index.js";
import type { BridgeConfig } from "../../src/config/schema.js";
import { createDefaultConfig, parseConfig } from "../../src/config/schema.js";
import type { UiWorkspacePermissions } from "../../src/ui/contracts.js";

type MutablePermissions = {
  -readonly [Group in keyof UiWorkspacePermissions]: {
    -readonly [Action in keyof UiWorkspacePermissions[Group]]: UiWorkspacePermissions[Group][Action];
  };
};

import { createBridgeServices } from "../../src/mcp/services.js";
import { type RunningBridgeServer, startBridgeServer } from "../../src/mcp/transport.js";
import { createLogger, createSilentLogger } from "../../src/shared/logger.js";
import { UI_TOKEN_HEADER } from "../../src/ui/contracts.js";
import { type HttpResponse, httpRequest } from "../helpers/http.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const silentLogger = createSilentLogger();
const tempDirectories: string[] = [];

let config: BridgeConfig;
let dataDir: string;
let uiDir: string;
let running: RunningBridgeServer;
let base: string;
let token: string;

function rpc(
  body: unknown,
  headers: Record<string, string> = {},
  target = base,
  tokenValue = token,
): Promise<HttpResponse> {
  return httpRequest(`${target}/api/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      [UI_TOKEN_HEADER]: tokenValue,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function parseBody(response: HttpResponse): Record<string, unknown> {
  return JSON.parse(response.body) as Record<string, unknown>;
}

beforeAll(async () => {
  const parent = await makeTempDirectory("agent-bridge-phase1-ui-http-");
  tempDirectories.push(parent);
  dataDir = join(parent, "data");
  uiDir = join(parent, "web");
  await mkdir(join(uiDir, "assets"), { recursive: true });
  await writeFile(
    join(uiDir, "index.html"),
    '<!doctype html><html><head><title>Agent Bridge Test UI</title></head><body><script src="/ui/assets/app.js"></script></body></html>',
    "utf8",
  );
  await writeFile(join(uiDir, "assets", "app.js"), 'console.log("ui");\n', "utf8");

  config = { ...createDefaultConfig(), server: { ...createDefaultConfig().server, port: 0 } };
  saveConfig(
    { ...config, server: { ...config.server, port: 8765 } },
    { env: { AGENT_BRIDGE_HOME: dataDir } },
  );
  const services = createBridgeServices(config, silentLogger, undefined, { dataDir });
  running = await startBridgeServer({
    config,
    env: {},
    logger: silentLogger,
    services,
    ui: { enabled: true, assetDir: uiDir },
  });
  base = running.urls.base;
  if (running.uiToken === undefined) throw new Error("expected a UI token");
  token = running.uiToken;
}, 60_000);

afterAll(async () => {
  if (running !== undefined) await running.close().catch(() => undefined);
  await cleanupTempDirectories(tempDirectories);
}, 60_000);

describe("Local Web UI HTTP", () => {
  it("serves the built shell and assets with browser hardening", async () => {
    const index = await httpRequest(`${base}/ui/`);
    expect(index.status).toBe(200);
    expect(index.body).toContain("Agent Bridge Test UI");
    expect(index.headers["content-type"]).toContain("text/html");
    expect(index.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(index.headers["x-frame-options"]).toBe("DENY");
    expect(index.headers["cache-control"]).toContain("no-store");

    const withoutSlash = await httpRequest(`${base}/ui`);
    expect(withoutSlash.status).toBe(200);

    const asset = await httpRequest(`${base}/ui/assets/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers["content-type"]).toContain("text/javascript");
    expect(asset.body).toContain("ui");

    const head = await httpRequest(`${base}/ui/`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body).toBe("");

    const missing = await httpRequest(`${base}/ui/assets/missing.js`);
    expect(missing.status).toBe(404);

    const traversal = await httpRequest(`${base}/ui/..%2findex.html`);
    expect(traversal.status).toBe(400);
  });

  it("requires the per-start UI token and loopback Host/Origin", async () => {
    const missing = await httpRequest(`${base}/api/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op: "ui.health" }),
    });
    expect(missing.status).toBe(401);
    expect(parseBody(missing)).toMatchObject({ ok: false });

    const wrong = await rpc({ op: "ui.health" }, {}, base, "wrong-token");
    expect(wrong.status).toBe(401);

    const valid = await rpc({ op: "ui.health" });
    expect(valid.status).toBe(200);
    expect(parseBody(valid)).toMatchObject({ ok: true });

    const health = await httpRequest(`${base}/health`);
    expect(health.status).toBe(200);
    expect(health.body).not.toContain(token);

    const wrongOrigin = await rpc({ op: "ui.health" }, { Origin: "https://evil.example" });
    expect(wrongOrigin.status).toBe(403);

    const wrongHost = await rpc({ op: "ui.health" }, { Host: "evil.example" });
    expect(wrongHost.status).toBe(403);

    const options = await httpRequest(`${base}/api/rpc`, { method: "OPTIONS" });
    expect(options.status).toBe(405);
    expect(options.headers["access-control-allow-origin"]).toBeUndefined();

    const get = await httpRequest(`${base}/api/rpc`);
    expect(get.status).toBe(405);

    const text = await httpRequest(`${base}/api/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        [UI_TOKEN_HEADER]: token,
      },
      body: JSON.stringify({ op: "ui.health" }),
    });
    expect(text.status).toBe(415);

    const tooLarge = await rpc({ op: "ui.health", params: { padding: "x".repeat(70_000) } });
    expect(tooLarge.status).toBe(413);
  });

  it("lists, approves and denies local approval records without exposing absolute paths", async () => {
    const services = createBridgeServices(config, silentLogger, undefined, { dataDir });
    const created = await services.approvalService.createRequest({
      workspaceId: "ui",
      operation: "fs.delete",
      target: "tmp/file.txt",
      paramsHash: "a".repeat(64),
      riskSummary: "Delete tmp/file.txt",
    });

    const list = await rpc({ op: "approvals.list", params: { status: "pending" } });
    expect(list.status).toBe(200);
    const listBody = parseBody(list);
    expect(listBody.ok).toBe(true);
    const listData = listBody.data as {
      enabled: boolean;
      total: number;
      approvals: Array<{ approvalId: string; status: string; target: string }>;
    };
    expect(listData.enabled).toBe(true);
    expect(listData.total).toBeGreaterThanOrEqual(1);
    expect(
      listData.approvals.find((entry) => entry.approvalId === created.approvalId),
    ).toMatchObject({ status: "pending", target: "tmp/file.txt" });
    expect(list.body).not.toMatch(/[A-Za-z]:\\/);

    const detail = await rpc({ op: "approvals.get", params: { approvalId: created.approvalId } });
    expect(detail.status).toBe(200);

    const approved = await rpc({
      op: "approvals.approve",
      params: { approvalId: created.approvalId },
    });
    expect(approved.status).toBe(200);
    expect((parseBody(approved).data as { status: string }).status).toBe("approved");

    await services.approvalService.consume(created.approvalId, "a".repeat(64));
    const used = await rpc({
      op: "approvals.approve",
      params: { approvalId: created.approvalId },
    });
    expect(used.status).toBe(409);
    expect(parseBody(used)).toMatchObject({
      ok: false,
      error: { code: "APPROVAL_ALREADY_USED" },
    });

    const second = await services.approvalService.createRequest({
      workspaceId: "ui",
      operation: "fs.write",
      target: "tmp/other.txt",
      paramsHash: "b".repeat(64),
      riskSummary: "Write tmp/other.txt",
    });
    const denied = await rpc({
      op: "approvals.deny",
      params: { approvalId: second.approvalId },
    });
    expect(denied.status).toBe(200);
    expect((parseBody(denied).data as { status: string }).status).toBe("denied");
  });

  it("returns safe workspace/task/session data and validates RPC input", async () => {
    const workspaces = await rpc({ op: "workspaces.list" });
    expect(workspaces.status).toBe(200);
    expect((parseBody(workspaces).data as { workspaces: unknown[] }).workspaces).toEqual([]);

    const tasks = await rpc({ op: "tasks.list", params: { limit: 10 } });
    expect(tasks.status).toBe(200);
    expect((parseBody(tasks).data as { tasks: unknown[] }).tasks).toEqual([]);

    const sessions = await rpc({ op: "sessions.list" });
    expect(sessions.status).toBe(200);
    expect(parseBody(sessions).data).toMatchObject({ enabled: false, sessions: [] });

    const unknownOp = await rpc({ op: "filesystem.read" });
    expect(unknownOp.status).toBe(400);

    const unknownParam = await rpc({ op: "ui.health", params: { extra: true } });
    expect(unknownParam.status).toBe(400);

    const invalidId = await rpc({ op: "approvals.get", params: { approvalId: "../../etc" } });
    expect(invalidId.status).toBe(400);

    const missingApproval = await rpc({
      op: "approvals.get",
      params: { approvalId: "apr_00000000-0000-4000-8000-000000000000" },
    });
    expect(missingApproval.status).toBe(404);

    const unknownApi = await httpRequest(`${base}/api/other`);
    expect(unknownApi.status).toBe(404);
  });

  it("creates, updates, reloads and removes workspaces with live permissions", async () => {
    const workspaceA = await makeTempDirectory("agent-bridge-phase1-ui-workspace-");
    const workspaceB = await makeTempDirectory("agent-bridge-phase1-ui-workspace-");
    tempDirectories.push(workspaceA, workspaceB);

    const presetsResponse = await rpc({ op: "workspaces.presets" });
    expect(presetsResponse.status).toBe(200);
    const presets = (
      parseBody(presetsResponse).data as {
        presets: Array<{ name: string; permissions: UiWorkspacePermissions }>;
      }
    ).presets;
    const readonly = presets.find((preset) => preset.name === "readonly")?.permissions;
    if (readonly === undefined) throw new Error("expected readonly preset");
    const custom = structuredClone(readonly) as MutablePermissions;
    custom.filesystem.write = "approval";

    const created = await rpc({
      op: "workspaces.create",
      params: { path: workspaceA, id: "ui-ws", name: "UI Workspace", permissions: custom },
    });
    expect(created.status).toBe(200);
    const createdData = parseBody(created).data as {
      workspace: {
        workspaceId: string;
        path: string;
        applied: boolean;
        available: boolean;
        permissions: UiWorkspacePermissions;
      };
    };
    expect(createdData.workspace).toMatchObject({
      workspaceId: "ui-ws",
      path: workspaceA,
      applied: true,
      available: true,
    });
    expect(createdData.workspace.permissions.filesystem.write).toBe("approval");

    const liveList = await rpc({ op: "workspaces.list" });
    const liveWorkspace = (
      parseBody(liveList).data as {
        workspaces: Array<{
          workspaceId: string;
          name: string;
          permissions: UiWorkspacePermissions;
        }>;
      }
    ).workspaces.find((workspace) => workspace.workspaceId === "ui-ws");
    expect(liveWorkspace).toMatchObject({ name: "UI Workspace" });
    expect(liveWorkspace?.permissions.filesystem.write).toBe("approval");
    expect(liveList.body).not.toContain(workspaceA);

    const fetched = await rpc({ op: "workspaces.get", params: { workspaceId: "ui-ws" } });
    expect(fetched.status).toBe(200);
    expect(parseBody(fetched).data).toMatchObject({ path: workspaceA, applied: true });

    const updatedPermissions = structuredClone(custom) as MutablePermissions;
    updatedPermissions.filesystem.write = "allow";
    const updated = await rpc({
      op: "workspaces.update",
      params: {
        workspaceId: "ui-ws",
        name: "Renamed UI Workspace",
        permissions: updatedPermissions,
      },
    });
    expect(updated.status).toBe(200);
    const updatedData = parseBody(updated).data as {
      workspace: { name?: string; applied: boolean; permissions: UiWorkspacePermissions };
    };
    expect(updatedData.workspace).toMatchObject({ name: "Renamed UI Workspace", applied: true });
    expect(updatedData.workspace.permissions.filesystem.write).toBe("allow");

    const duplicate = await rpc({
      op: "workspaces.create",
      params: { path: workspaceA, id: "ui-ws-2" },
    });
    expect(duplicate.status).toBe(409);
    expect(parseBody(duplicate)).toMatchObject({ ok: false, error: { code: "WORKSPACE_EXISTS" } });

    const invalidPermissions = JSON.parse(JSON.stringify(readonly)) as {
      filesystem: Record<string, string>;
    };
    invalidPermissions.filesystem.read = "approval";
    const invalid = await rpc({
      op: "workspaces.create",
      params: { path: workspaceB, id: "ui-invalid", permissions: invalidPermissions },
    });
    expect(invalid.status).toBe(400);
    expect(parseBody(invalid)).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" } });

    const disk = loadConfigFile({ env: { AGENT_BRIDGE_HOME: dataDir } });
    const external = parseConfig({
      ...disk,
      workspaces: [
        ...disk.workspaces,
        { id: "external-ws", path: workspaceB, permissions: readonly },
      ],
    });
    saveConfig(external, { env: { AGENT_BRIDGE_HOME: dataDir } });

    const beforeReload = await rpc({ op: "workspaces.adminList" });
    expect(parseBody(beforeReload).data).toMatchObject({ reloadRequired: true });

    const reloaded = await rpc({ op: "workspaces.reload" });
    expect(reloaded.status).toBe(200);
    const reloadedData = parseBody(reloaded).data as {
      workspaces: Array<{ workspaceId: string; applied: boolean }>;
      reloadRequired: boolean;
    };
    expect(reloadedData.reloadRequired).toBe(false);
    expect(
      reloadedData.workspaces.find((workspace) => workspace.workspaceId === "external-ws"),
    ).toMatchObject({ applied: true });

    const removed = await rpc({ op: "workspaces.delete", params: { workspaceId: "ui-ws" } });
    expect(removed.status).toBe(200);
    expect(parseBody(removed).data).toMatchObject({ removed: true });

    const afterDelete = await rpc({ op: "workspaces.list" });
    const afterDeleteData = parseBody(afterDelete).data as {
      workspaces: Array<{ workspaceId: string }>;
    };
    expect(afterDeleteData.workspaces.some((workspace) => workspace.workspaceId === "ui-ws")).toBe(
      false,
    );
    expect(existsSync(workspaceA)).toBe(true);

    const finalDisk = loadConfigFile({ env: { AGENT_BRIDGE_HOME: dataDir } });
    expect(finalDisk.workspaces.some((workspace) => workspace.id === "ui-ws")).toBe(false);
    expect(finalDisk.workspaces.some((workspace) => workspace.id === "external-ws")).toBe(true);
  });

  it("fails fast when --ui is requested without built assets", async () => {
    const services = createBridgeServices(config, silentLogger, undefined, {
      dataDir: join(dataDir, "missing-assets"),
    });
    await expect(
      startBridgeServer({
        config,
        env: {},
        logger: silentLogger,
        services,
        ui: { enabled: true, assetDir: join(uiDir, "missing") },
      }),
    ).rejects.toThrow(/Web UI assets were not found/);
  });

  it("keeps the UI surface unavailable when --ui is not enabled", async () => {
    const plainServices = createBridgeServices(config, silentLogger, undefined, {
      dataDir: join(dataDir, "plain"),
    });
    const plain = await startBridgeServer({
      config,
      env: {},
      logger: silentLogger,
      services: plainServices,
    });
    try {
      const ui = await httpRequest(`${plain.urls.base}/ui/`);
      expect(ui.status).toBe(404);
      const api = await httpRequest(`${plain.urls.base}/api/rpc`, { method: "POST" });
      expect(api.status).toBe(404);
    } finally {
      await plain.close();
    }
  });

  it("does not log the UI token, approval id, or RPC parameters", async () => {
    const logs: string[] = [];
    const capturedLogger = createLogger({
      level: "debug",
      sink: {
        write: (chunk) => {
          logs.push(chunk);
          return true;
        },
      },
    });
    const capturedServices = createBridgeServices(config, capturedLogger, undefined, {
      dataDir: join(dataDir, "logging"),
    });
    const captured = await startBridgeServer({
      config,
      env: {},
      logger: capturedLogger,
      services: capturedServices,
      ui: { enabled: true, assetDir: uiDir },
    });

    try {
      if (captured.uiToken === undefined) throw new Error("expected a UI token");
      const missingId = "apr_00000000-0000-4000-8000-000000000000";
      const response = await rpc(
        { op: "approvals.get", params: { approvalId: missingId } },
        {},
        captured.urls.base,
        captured.uiToken,
      );
      expect(response.status).toBe(404);

      const joined = logs.join("");
      expect(joined).not.toContain(captured.uiToken);
      expect(joined).not.toContain(missingId);
      expect(joined).not.toContain("0000-4000-8000");
    } finally {
      await captured.close();
    }
  });

  it("rejects approve/deny when local approvals are disabled", async () => {
    const disabledConfig: BridgeConfig = {
      ...config,
      approvals: { ...config.approvals, enabled: false },
    };
    const disabledServices = createBridgeServices(disabledConfig, silentLogger, undefined, {
      dataDir: join(dataDir, "disabled"),
    });
    const disabled = await startBridgeServer({
      config: disabledConfig,
      env: {},
      logger: silentLogger,
      services: disabledServices,
      ui: { enabled: true, assetDir: uiDir },
    });

    try {
      if (disabled.uiToken === undefined) throw new Error("expected a UI token");
      const disabledBase = disabled.urls.base;
      const list = await rpc({ op: "approvals.list" }, {}, disabledBase, disabled.uiToken);
      expect(list.status).toBe(200);
      expect((parseBody(list).data as { enabled: boolean }).enabled).toBe(false);

      const created = await disabledServices.approvalService.createRequest({
        workspaceId: "ui",
        operation: "fs.write",
        target: "tmp/disabled.txt",
        paramsHash: "c".repeat(64),
        riskSummary: "Write tmp/disabled.txt",
      });
      const denied = await rpc(
        { op: "approvals.approve", params: { approvalId: created.approvalId } },
        {},
        disabledBase,
        disabled.uiToken,
      );
      expect(denied.status).toBe(409);
      expect(parseBody(denied)).toMatchObject({
        ok: false,
        error: { code: "APPROVALS_DISABLED" },
      });
    } finally {
      await disabled.close();
    }
  });
});
