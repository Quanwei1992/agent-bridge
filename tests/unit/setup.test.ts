import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applySetup, runSetup, type TunnelInstaller } from "../../src/cli/commands/setup.js";
import { createDefaultConfig } from "../../src/config/schema.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

const fakeInstaller: TunnelInstaller = async () => ({
  path: process.execPath,
  version: "v0.0.22",
  sha256: "fake",
  downloaded: true,
});

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

async function fixture(): Promise<{ home: string; workspace: string }> {
  const home = await makeTempDirectory("agent-bridge-phase1-setup-");
  tempDirectories.push(home);
  const workspace = join(home, "workspace");
  await mkdir(workspace, { recursive: true });
  return { home, workspace };
}

describe("applySetup", () => {
  it("sets tunnel, workspace and agent fields", async () => {
    const { workspace } = await fixture();
    const config = createDefaultConfig();
    const next = applySetup(config, {
      tunnel: {
        enabled: true,
        tunnelId: "tunnel-1",
        runtimeKey: "runtime-secret",
        command: "C:\\Tools\\tunnel-client.exe",
      },
      workspace: { path: workspace, preset: "coding" },
      agent: {
        enabled: true,
        command: "C:\\Tools\\opencode.exe",
        model: "provider/model",
        mode: "plan",
      },
    });

    expect(next.version).toBe(6);
    expect(next.tunnel).toMatchObject({
      enabled: true,
      tunnelId: "tunnel-1",
      runtimeKey: "runtime-secret",
      command: "C:\\Tools\\tunnel-client.exe",
    });
    expect(next.agents.opencode.enabled).toBe(true);
    expect(next.workspaces[0]?.permissions.agent).toEqual({
      plan: "allow",
      build: "approval",
    });
  });

  it("updates an existing workspace instead of duplicating it", async () => {
    const { workspace } = await fixture();
    const config = createDefaultConfig();
    const first = applySetup(config, {
      workspace: { path: workspace, preset: "readonly" },
    });
    const second = applySetup(first, {
      workspace: { path: workspace, preset: "coding" },
    });

    expect(second.workspaces).toHaveLength(1);
    expect(second.workspaces[0]?.permissions.filesystem.write).toBe("allow");
  });
});

describe("runSetup non-interactive", () => {
  it("writes a complete local tunnel/workspace configuration", async () => {
    const { home, workspace } = await fixture();
    const env = { AGENT_BRIDGE_HOME: home };

    const config = await runSetup(
      {
        yes: true,
        tunnelId: "tunnel-local",
        runtimeKey: "runtime-local",
        workspace,
        preset: "coding",
        enableAgent: true,
        agentCommand: process.execPath,
        agentModel: "provider/model",
        mode: "plan",
      },
      env,
      fakeInstaller,
    );

    expect(config.version).toBe(6);
    expect(config.tunnel).toMatchObject({
      enabled: true,
      tunnelId: "tunnel-local",
      runtimeKey: "runtime-local",
      command: process.execPath,
    });
    expect(config.workspaces[0]?.permissions.agent).toEqual({
      plan: "allow",
      build: "approval",
    });
    expect(config.agents.opencode.enabled).toBe(true);
  });

  it("supports local-only setup", async () => {
    const { home, workspace } = await fixture();
    const config = await runSetup(
      {
        yes: true,
        local: true,
        workspace,
        preset: "readonly",
      },
      { AGENT_BRIDGE_HOME: home },
      fakeInstaller,
    );

    expect(config.tunnel.enabled).toBe(false);
    expect(config.tunnel.runtimeKey).toBe("");
    expect(config.workspaces[0]?.permissions.filesystem.write).toBe("deny");
  });

  it("refuses incomplete tunnel setup", async () => {
    const { home } = await fixture();
    await expect(
      runSetup({ yes: true, tunnelId: "tunnel-only" }, { AGENT_BRIDGE_HOME: home }, fakeInstaller),
    ).rejects.toMatchObject({ code: "CONFIG_ERROR" });
  });

  it("refuses build mode without --allow-build", async () => {
    const { home, workspace } = await fixture();
    await expect(
      runSetup(
        {
          yes: true,
          local: true,
          workspace,
          enableAgent: true,
          agentCommand: process.execPath,
          mode: "build",
        },
        { AGENT_BRIDGE_HOME: home },
        fakeInstaller,
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("reloads the written config", async () => {
    const { home, workspace } = await fixture();
    await runSetup(
      {
        yes: true,
        local: true,
        workspace,
        preset: "review",
      },
      { AGENT_BRIDGE_HOME: home },
      fakeInstaller,
    );

    const { loadConfigFile } = await import("../../src/config/index.js");
    const loaded = loadConfigFile({ env: { AGENT_BRIDGE_HOME: home } });
    expect(loaded.version).toBe(6);
    expect(loaded.workspaces).toHaveLength(1);
    expect(loaded.workspaces[0]?.permissions.agent).toEqual({
      plan: "allow",
      build: "deny",
    });
  });
});
