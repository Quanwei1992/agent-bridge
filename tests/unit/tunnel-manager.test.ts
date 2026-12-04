import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultConfig } from "../../src/config/schema.js";
import { TunnelManager } from "../../src/tunnel/manager.js";
import { TunnelSupervisor } from "../../src/tunnel/supervisor.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

const FAKE_TUNNEL = `
if (process.env.FAKE_TUNNEL_EXIT) process.exit(Number(process.env.FAKE_TUNNEL_EXIT));
setInterval(() => {}, 1000);
`;

async function fixture(): Promise<{ script: string }> {
  const root = await makeTempDirectory("agent-bridge-phase1-tunnel-manager-");
  tempDirectories.push(root);
  const script = join(root, "fake-tunnel.js");
  await writeFile(script, FAKE_TUNNEL, "utf8");
  return { script };
}

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

function config(overrides: Record<string, unknown> = {}) {
  return {
    ...createDefaultConfig().tunnel,
    enabled: true,
    tunnelId: "tunnel-test",
    runtimeKey: "runtime-secret",
    command: "tunnel-client",
    ...overrides,
  };
}

describe("TunnelManager", () => {
  it("starts, applies a new config and stops without exposing the key", async () => {
    const { script } = await fixture();
    const manager = new TunnelManager({
      config: config(),
      env: { ...process.env },
      createSupervisor: (tunnelConfig) =>
        new TunnelSupervisor({
          config: tunnelConfig,
          command: process.execPath,
          args: [script],
          env: { ...process.env },
        }),
    });

    await manager.start("http://127.0.0.1:8765/mcp");
    expect(manager.status().state).toBe("running");
    expect(JSON.stringify(manager.snapshot())).not.toContain("runtime-secret");

    await manager.apply(config({ tunnelId: "tunnel-next", runtimeKey: "runtime-next" }));
    expect(manager.status().state).toBe("running");
    expect(JSON.stringify(manager.snapshot())).not.toContain("runtime-next");

    await manager.apply(config({ enabled: false }));
    expect(manager.status().state).toBe("disabled");

    await manager.apply(config({ tunnelId: "tunnel-final", runtimeKey: "final-key" }));
    expect(manager.status().state).toBe("running");

    await manager.stop();
    expect(manager.status().state).toBe("stopped");
  });

  it("reports a missing runtime key as failed without throwing on apply", async () => {
    const { script } = await fixture();
    const manager = new TunnelManager({
      config: config({ enabled: false, runtimeKey: "" }),
      env: { ...process.env },
      createSupervisor: (tunnelConfig) =>
        new TunnelSupervisor({
          config: tunnelConfig,
          command: process.execPath,
          args: [script],
          env: { ...process.env },
        }),
    });

    await manager.start("http://127.0.0.1:8765/mcp");
    await manager.apply(config({ runtimeKey: "" }));
    expect(manager.status()).toMatchObject({ state: "failed" });
    expect(JSON.stringify(manager.snapshot())).not.toContain("tunnel-test");
  });

  it("rejects start when the runtime key is missing", async () => {
    const manager = new TunnelManager({
      config: config({ runtimeKey: "" }),
      env: { ...process.env },
    });
    await expect(manager.start("http://127.0.0.1:8765/mcp")).rejects.toMatchObject({
      code: "TUNNEL_CONFIG_MISSING",
    });
    expect(manager.status()).toMatchObject({ state: "failed" });
  });
});
