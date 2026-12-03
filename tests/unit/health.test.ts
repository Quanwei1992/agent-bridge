import { describe, expect, it } from "vitest";
import { createDefaultConfig } from "../../src/config/schema.js";
import { HealthService } from "../../src/core/health.js";
import { APP_NAME, VERSION } from "../../src/shared/version.js";

function configWithTunnel(enabled: boolean): ReturnType<typeof createDefaultConfig> {
  const config = createDefaultConfig();
  return {
    ...config,
    tunnel: { ...config.tunnel, enabled, tunnelId: "tunnel-test-id" },
  };
}

describe("HealthService", () => {
  it("produces the documented snapshot shape", () => {
    const service = new HealthService({
      config: createDefaultConfig(),
      startedAt: 1_000,
      now: () => 13_500,
    });

    const snapshot = service.snapshot();

    expect(snapshot).toMatchObject({
      status: "ok",
      name: APP_NAME,
      version: VERSION,
      uptimeSeconds: 12,
      transport: "streamable-http",
      protocol: { modern: "2026-07-28", legacy: "stateless" },
      tunnel: { enabled: false, state: "disabled" },
      capabilities: ["bridge.health", "workspace", "filesystem", "git.read"],
    });
    expect(snapshot.runtime.node).toBe(process.versions.node);
    expect(snapshot.runtime.platform).toBe(process.platform);
    expect(snapshot.runtime.arch).toBe(process.arch);
  });

  it("never reports an uptime below zero", () => {
    const service = new HealthService({
      config: createDefaultConfig(),
      startedAt: 5_000,
      now: () => 1_000,
    });
    expect(service.snapshot().uptimeSeconds).toBe(0);
  });

  it("marks an enabled Phase 0 tunnel as unavailable, never connected", () => {
    const service = new HealthService({
      config: configWithTunnel(true),
      startedAt: 0,
      now: () => 1_000,
    });

    const tunnel = service.snapshot().tunnel;
    expect(tunnel.enabled).toBe(true);
    expect(tunnel.state).toBe("unavailable");
    expect(tunnel.detail).toBeTruthy();
    expect(JSON.stringify(tunnel)).not.toContain("connected");
  });

  it("reports the managed tunnel status", () => {
    const service = new HealthService({
      config: configWithTunnel(true),
      tunnelStatus: () => ({ state: "running", detail: "pid 123" }),
    });

    expect(service.snapshot().tunnel).toEqual({
      enabled: true,
      state: "running",
      detail: "pid 123",
    });
  });

  it("advertises Agent capabilities when OpenCode is enabled", () => {
    const config = createDefaultConfig();
    const enabled = {
      ...config,
      agents: {
        opencode: { ...config.agents.opencode, enabled: true },
      },
    };
    const snapshot = new HealthService({ config: enabled }).snapshot();
    expect(snapshot.capabilities).toEqual([
      "bridge.health",
      "workspace",
      "filesystem",
      "git.read",
      "agent.opencode",
      "agent.tasks",
    ]);
  });

  it("honors a custom version", () => {
    const service = new HealthService({
      config: createDefaultConfig(),
      version: "9.9.9-test",
    });
    expect(service.snapshot().version).toBe("9.9.9-test");
  });

  it("exposes no env names, proxy, tunnel ids or secrets", () => {
    const config = createDefaultConfig();
    const sensitiveConfig = {
      ...config,
      server: { ...config.server, authTokenEnv: "MY_SUPER_SECRET_TOKEN_ENV" },
      tunnel: {
        ...config.tunnel,
        enabled: true,
        tunnelId: "tunnel-secret-id",
        runtimeKey: "super-secret-runtime-key",
        proxy: "http://internal-proxy.test:3128",
      },
    };

    const serialized = JSON.stringify(new HealthService({ config: sensitiveConfig }).snapshot());

    for (const forbidden of [
      "MY_SUPER_SECRET_TOKEN_ENV",
      "super-secret-runtime-key",
      "tunnel-secret-id",
      "internal-proxy.test",
      "authTokenEnv",
      "runtimeKey",
      "proxy",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});
