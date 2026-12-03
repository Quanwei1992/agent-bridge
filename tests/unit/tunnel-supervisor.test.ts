import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultConfig } from "../../src/config/schema.js";
import { TunnelSupervisor } from "../../src/tunnel/supervisor.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

const FAKE_TUNNEL = `
const fs = require("node:fs");
const output = process.env.FAKE_TUNNEL_OUTPUT;
if (output) {
  fs.writeFileSync(output, JSON.stringify({
    tunnelId: process.env.CONTROL_PLANE_TUNNEL_ID,
    runtimeKey: process.env.CONTROL_PLANE_API_KEY,
    mcpServerUrl: process.env.MCP_SERVER_URL,
    extraHeaders: process.env.MCP_EXTRA_HEADERS,
    discoveryHeaders: process.env.MCP_DISCOVERY_EXTRA_HEADERS,
    controlPlaneProxy: process.env.CONTROL_PLANE_HTTP_PROXY,
    tunnelClientProxy: process.env.TUNNEL_CLIENT_HTTP_PROXY,
    mcpProxy: process.env.MCP_HTTP_PROXY,
    noProxy: process.env.NO_PROXY,
    noProxyLower: process.env.no_proxy
  }));
}
const healthUrlIndex = process.argv.indexOf("--health.url-file");
if (healthUrlIndex >= 0 && process.argv[healthUrlIndex + 1]) {
  fs.writeFileSync(process.argv[healthUrlIndex + 1], process.env.FAKE_TUNNEL_HEALTH_URL || "http://127.0.0.1:54321");
}
if (process.env.FAKE_TUNNEL_EXIT) process.exit(Number(process.env.FAKE_TUNNEL_EXIT));
setInterval(() => {}, 1000);
`;

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(path: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await readFile(path, "utf8");
      return;
    } catch {
      await sleep(20);
    }
  }
  throw new Error("file was not written in time");
}

async function fixture(): Promise<{ script: string; output: string }> {
  const root = await makeTempDirectory("agent-bridge-phase1-tunnel-");
  tempDirectories.push(root);
  const script = join(root, "fake-tunnel.js");
  await writeFile(script, FAKE_TUNNEL, "utf8");
  return { script, output: join(root, "env.json") };
}

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

describe("TunnelSupervisor", () => {
  it("starts tunnel-client with the configured environment", async () => {
    const { script, output } = await fixture();
    const config = {
      ...createDefaultConfig().tunnel,
      enabled: true,
      tunnelId: "tunnel-test",
      runtimeKey: "runtime-test",
      command: process.execPath,
    };
    const supervisor = new TunnelSupervisor({
      config,
      command: process.execPath,
      args: [script],
      env: {
        ...process.env,
        FAKE_TUNNEL_OUTPUT: output,
        AGENT_BRIDGE_HTTP_TOKEN: "local-token",
      },
      authTokenEnv: "AGENT_BRIDGE_HTTP_TOKEN",
    });

    await supervisor.start("http://127.0.0.1:8765/mcp");
    await waitForFile(output);

    const env = JSON.parse(await readFile(output, "utf8")) as Record<string, string | undefined>;
    expect(env.tunnelId).toBe("tunnel-test");
    expect(env.runtimeKey).toBe("runtime-test");
    expect(env.mcpServerUrl).toBe("http://127.0.0.1:8765/mcp");
    expect(env.extraHeaders).toBe("X-Agent-Bridge-Token: env:AGENT_BRIDGE_HTTP_TOKEN");
    expect(env.discoveryHeaders).toBe("X-Agent-Bridge-Token: env:AGENT_BRIDGE_HTTP_TOKEN");
    expect(supervisor.status().state).toBe("running");
    expect(supervisor.status().pid).toBeTypeOf("number");

    await supervisor.stop();
    expect(supervisor.status().state).toBe("stopped");
    expect(JSON.stringify(supervisor.status())).not.toContain("runtime-test");
  });

  it("proxies only the control plane and keeps loopback MCP off the proxy", async () => {
    const { script, output } = await fixture();
    const config = {
      ...createDefaultConfig().tunnel,
      enabled: true,
      tunnelId: "tunnel-test",
      runtimeKey: "runtime-test",
      command: process.execPath,
      proxy: "http://proxy.example:3128",
    };
    const supervisor = new TunnelSupervisor({
      config,
      command: process.execPath,
      args: [script],
      env: {
        ...process.env,
        FAKE_TUNNEL_OUTPUT: output,
        TUNNEL_CLIENT_HTTP_PROXY: "http://inherited.example:3128",
        MCP_HTTP_PROXY: "http://inherited.example:3128",
        NO_PROXY: "internal.example",
      },
    });

    await supervisor.start("http://127.0.0.1:8765/mcp");
    await waitForFile(output);

    const env = JSON.parse(await readFile(output, "utf8")) as Record<string, string | undefined>;
    expect(env.controlPlaneProxy).toBe("http://proxy.example:3128");
    expect(env.tunnelClientProxy).toBeUndefined();
    expect(env.mcpProxy).toBeUndefined();
    expect(env.noProxy).toContain("127.0.0.1");
    expect(env.noProxy).toContain("localhost");
    expect(env.noProxy).toContain("::1");
    expect(env.noProxy).toContain("internal.example");
    expect(env.noProxyLower).toBe(env.noProxy);

    await supervisor.stop();
  });

  it("exposes the tunnel UI URL written by tunnel-client", async () => {
    const { script } = await fixture();
    const healthUrlFile = join(dirname(script), "tunnel-health.url");
    const config = {
      ...createDefaultConfig().tunnel,
      enabled: true,
      tunnelId: "tunnel-test",
      runtimeKey: "runtime-test",
      command: process.execPath,
    };
    const supervisor = new TunnelSupervisor({
      config,
      command: process.execPath,
      args: [script],
      healthUrlFile,
      env: { ...process.env, FAKE_TUNNEL_HEALTH_URL: "http://127.0.0.1:54321/" },
    });

    await supervisor.start("http://127.0.0.1:8765/mcp");
    expect(supervisor.status().uiUrl).toBe("http://127.0.0.1:54321/ui");

    await supervisor.stop();
    expect(supervisor.status().uiUrl).toBeUndefined();
    await expect(readFile(healthUrlFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports a missing tunnel-client", async () => {
    const config = {
      ...createDefaultConfig().tunnel,
      enabled: true,
      tunnelId: "tunnel-test",
      runtimeKey: "runtime-test",
      command: "__agent_bridge_missing_tunnel__",
    };
    const supervisor = new TunnelSupervisor({ config });

    await expect(supervisor.start("http://127.0.0.1:8765/mcp")).rejects.toMatchObject({
      code: "TUNNEL_CLIENT_NOT_FOUND",
    });
  });

  it("marks an unexpected exit as failed", async () => {
    const { script } = await fixture();
    const config = {
      ...createDefaultConfig().tunnel,
      enabled: true,
      tunnelId: "tunnel-test",
      runtimeKey: "runtime-test",
      command: process.execPath,
    };
    const supervisor = new TunnelSupervisor({
      config,
      command: process.execPath,
      args: [script],
      env: { ...process.env, FAKE_TUNNEL_EXIT: "7" },
    });

    await supervisor.start("http://127.0.0.1:8765/mcp");
    const deadline = Date.now() + 3_000;
    while (supervisor.status().state !== "failed" && Date.now() < deadline) await sleep(20);

    expect(supervisor.status().state).toBe("failed");
    expect(supervisor.status().detail).toContain("code 7");
  });

  it("does not start when disabled", async () => {
    const supervisor = new TunnelSupervisor({
      config: { ...createDefaultConfig().tunnel, enabled: false },
    });
    await supervisor.start("http://127.0.0.1:8765/mcp");
    expect(supervisor.status().state).toBe("disabled");
  });
});
