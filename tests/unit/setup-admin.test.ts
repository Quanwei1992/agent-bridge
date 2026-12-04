import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TaskManager } from "../../src/agents/task-manager.js";
import { saveConfig } from "../../src/config/index.js";
import { type BridgeConfig, createDefaultConfig } from "../../src/config/schema.js";
import { ConfigStore } from "../../src/services/config/config-store.js";
import { SetupAdminService, type SetupApplyInput } from "../../src/services/setup/setup-admin.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

async function fixture(
  overrides: Partial<BridgeConfig> = {},
  tasks: Array<{ status: string }> = [],
  runtimeKey = "existing-secret",
): Promise<{
  home: string;
  workspace: string;
  store: ConfigStore;
  service: SetupAdminService;
  applied: BridgeConfig[];
}> {
  const home = await makeTempDirectory("agent-bridge-phase1-setup-admin-");
  tempDirectories.push(home);
  const workspace = join(home, "workspace");
  await mkdir(workspace, { recursive: true });

  const base = createDefaultConfig();
  const config: BridgeConfig = {
    ...base,
    tunnel: {
      ...base.tunnel,
      command: process.execPath,
      runtimeKey,
    },
    ...overrides,
  };
  saveConfig(config, { env: { AGENT_BRIDGE_HOME: home } });

  const store = new ConfigStore({ dataDir: home });
  const applied: BridgeConfig[] = [];
  const taskManager = { list: () => tasks } as unknown as TaskManager;
  const service = new SetupAdminService({
    configStore: store,
    taskManager,
    env: { ...process.env, PATH: "", Path: "" },
    applyConfig: async (next) => {
      applied.push(next);
    },
  });
  return { home, workspace, store, service, applied };
}

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

describe("SetupAdminService", () => {
  it("never returns the runtime key", async () => {
    const { service } = await fixture();
    const status = await service.status();
    expect(status.tunnel.runtimeKeyConfigured).toBe(true);
    expect(JSON.stringify(status)).not.toContain("existing-secret");
  });

  it("enables the tunnel and registers a workspace", async () => {
    const { service, store, workspace, applied } = await fixture();
    const input: SetupApplyInput = {
      tunnel: {
        enabled: true,
        tunnelId: "tunnel-next",
        runtimeKey: "new-secret",
        proxy: "",
      },
      workspace: { path: workspace, preset: "review" },
    };
    await service.apply(input);
    const next = store.read();
    expect(next.tunnel).toMatchObject({
      enabled: true,
      tunnelId: "tunnel-next",
      runtimeKey: "new-secret",
    });
    expect(next.workspaces).toHaveLength(1);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.tunnel.runtimeKey).toBe("new-secret");
  });

  it("preserves the runtime key when the field is blank", async () => {
    const { service, store, workspace } = await fixture();
    await service.apply({
      tunnel: { enabled: true, tunnelId: "tunnel-next", runtimeKey: "" },
      workspace: { path: workspace, preset: "readonly" },
    });
    expect(store.read().tunnel.runtimeKey).toBe("existing-secret");
  });

  it("rejects incomplete tunnel setup", async () => {
    const { service } = await fixture({}, [], "");
    await expect(
      service.apply({ tunnel: { enabled: true, tunnelId: "tunnel-only" } }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("rejects applying while a task is active", async () => {
    const { service, store } = await fixture({}, [{ status: "running" }]);
    await expect(service.apply({ tunnel: { enabled: false } })).rejects.toMatchObject({
      code: "BRIDGE_BUSY",
    });
    expect(store.read().tunnel.enabled).toBe(false);
  });

  it("requires an explicit build-mode acknowledgement", async () => {
    const { service } = await fixture();
    await expect(
      service.apply({
        agent: { enabled: true, mode: "build" },
      }),
    ).rejects.toMatchObject({ code: "SETUP_BUILD_ACK_REQUIRED" });
  });

  it("requires an explicit draft-link acknowledgement", async () => {
    const { service } = await fixture();
    await expect(
      service.apply({
        desktop: { enabled: true, allowComposerDraftLink: true },
      }),
    ).rejects.toMatchObject({ code: "SETUP_DRAFT_LINK_ACK_REQUIRED" });
  });
});
