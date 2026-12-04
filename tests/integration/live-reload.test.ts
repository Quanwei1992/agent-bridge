import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { saveConfig } from "../../src/config/index.js";
import type { BridgeConfig } from "../../src/config/schema.js";
import { createDefaultConfig } from "../../src/config/schema.js";
import { createBridgeServices } from "../../src/mcp/services.js";
import { type RunningBridgeServer, startBridgeServer } from "../../src/mcp/transport.js";
import { createSilentLogger } from "../../src/shared/logger.js";
import { UI_TOKEN_HEADER } from "../../src/ui/contracts.js";
import { httpRequest } from "../helpers/http.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const silentLogger = createSilentLogger();
const tempDirectories: string[] = [];

let running: RunningBridgeServer;
let config: BridgeConfig;
let base: string;
let token: string;
let dataDir: string;
let workspaceDir: string;

beforeAll(async () => {
  const root = await makeTempDirectory("agent-bridge-phase1-live-reload-");
  tempDirectories.push(root);
  dataDir = join(root, "data");
  workspaceDir = join(root, "workspace");
  await mkdir(workspaceDir, { recursive: true });
  const uiDir = join(root, "web");
  await mkdir(join(uiDir, "assets"), { recursive: true });
  await writeFile(
    join(uiDir, "index.html"),
    "<!doctype html><html><head><title>Reload UI</title></head><body></body></html>",
    "utf8",
  );

  config = {
    ...createDefaultConfig(),
    server: { ...createDefaultConfig().server, port: 0 },
    agents: {
      ...createDefaultConfig().agents,
      opencode: {
        ...createDefaultConfig().agents.opencode,
        enabled: false,
        desktop: {
          ...createDefaultConfig().agents.opencode.desktop,
          enabled: false,
        },
      },
    },
  };

  const createServices = (next: BridgeConfig) =>
    createBridgeServices(next, silentLogger, undefined, {
      dataDir,
      applyConfig: async (nextConfig) => {
        await running.reload(nextConfig);
      },
    });
  saveConfig(
    { ...config, server: { ...config.server, port: 8765 } },
    { env: { AGENT_BRIDGE_HOME: dataDir } },
  );
  running = await startBridgeServer({
    config,
    env: {},
    logger: silentLogger,
    services: createServices(config),
    createServices,
    ui: { enabled: true, assetDir: uiDir },
  });
  base = running.urls.base;
  if (running.uiToken === undefined) throw new Error("expected UI token");
  token = running.uiToken;
}, 60_000);

afterAll(async () => {
  if (running !== undefined) await running.close().catch(() => undefined);
  await cleanupTempDirectories(tempDirectories);
}, 60_000);

describe("live service reload", () => {
  it("keeps the listener/token and updates health capabilities", async () => {
    const before = await httpRequest(`${base}/health`);
    expect(before.status).toBe(200);
    expect(before.body).not.toContain("agent.sessions");

    const next: BridgeConfig = {
      ...config,
      agents: {
        ...config.agents,
        opencode: {
          ...config.agents.opencode,
          enabled: true,
          desktop: { ...config.agents.opencode.desktop, enabled: true },
        },
      },
    };
    saveConfig(
      { ...next, server: { ...next.server, port: 8765 } },
      { env: { AGENT_BRIDGE_HOME: dataDir } },
    );
    await running.reload(next);

    const after = await httpRequest(`${base}/health`);
    expect(after.status).toBe(200);
    expect(after.body).toContain("agent.opencode");
    expect(after.body).toContain("agent.sessions");
    expect(after.body).toContain("desktop.handoff");
    expect(running.uiToken).toBe(token);

    const ui = await httpRequest(`${base}/api/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [UI_TOKEN_HEADER]: token,
      },
      body: JSON.stringify({ op: "setup.status" }),
    });
    expect(ui.status).toBe(200);
    expect(ui.body).toContain('"ok":true');
  });

  it("applies setup changes through the live reload path", async () => {
    const apply = await httpRequest(`${base}/api/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [UI_TOKEN_HEADER]: token,
      },
      body: JSON.stringify({
        op: "setup.apply",
        params: {
          tunnel: { enabled: false, proxy: "" },
          workspace: { path: workspaceDir, preset: "review" },
          agent: { enabled: false },
          desktop: { enabled: false },
        },
      }),
    });
    expect(apply.status).toBe(200);
    expect(apply.body).toContain('"applied":true');

    const list = await httpRequest(`${base}/api/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [UI_TOKEN_HEADER]: token,
      },
      body: JSON.stringify({ op: "workspaces.list" }),
    });
    expect(list.status).toBe(200);
    expect(list.body).toContain("workspace");
    expect(running.uiToken).toBe(token);
  });
});
