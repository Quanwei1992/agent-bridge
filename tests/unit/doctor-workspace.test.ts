import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentCheck, tunnelKeyCheck, workspaceCheck } from "../../src/cli/commands/doctor.js";
import { createDefaultConfig, parseConfig } from "../../src/config/schema.js";

const tempDirectories: string[] = [];

function makeTempRoot(): string {
  const directory = mkdtempSync(join(tmpdir(), "agent-bridge-doctor-"));
  tempDirectories.push(directory);
  return directory;
}

afterEach(() => {
  while (tempDirectories.length > 0) {
    const directory = tempDirectories.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("doctor workspace check", () => {
  it("reports INFO when no workspaces are registered", () => {
    expect(workspaceCheck(createDefaultConfig())).toMatchObject({
      status: "INFO",
      name: "workspaces",
    });
  });

  it("reports PASS with the workspace count when all are available", () => {
    const parent = makeTempRoot();
    const first = join(parent, "first");
    const second = join(parent, "second");
    mkdirSync(first);
    mkdirSync(second);

    const config = parseConfig({
      version: 4,
      workspaces: [
        { id: "first", path: first },
        { id: "second", path: second },
      ],
    });

    const check = workspaceCheck(config);
    expect(check.status).toBe("PASS");
    expect(check.detail).toContain("2 workspace(s)");
    expect(check.detail).toContain("first");
    expect(check.detail).toContain("second");
  });

  it("reports INFO when the OpenCode adapter is disabled", async () => {
    await expect(agentCheck(createDefaultConfig())).resolves.toMatchObject({
      status: "INFO",
      name: "agents",
    });
  });

  it("probes an enabled OpenCode command", async () => {
    const config = createDefaultConfig();
    const enabled = parseConfig({
      ...config,
      agents: {
        opencode: {
          ...config.agents.opencode,
          enabled: true,
          command: process.execPath,
          mode: "plan",
        },
      },
    });

    const check = await agentCheck(enabled);
    expect(check.status).toBe("PASS");
    expect(check.detail).toContain("mode=plan");
  });

  it("warns for build mode and fails for a missing command", async () => {
    const config = createDefaultConfig();
    const build = parseConfig({
      ...config,
      agents: {
        opencode: {
          ...config.agents.opencode,
          enabled: true,
          command: process.execPath,
          mode: "build",
        },
      },
    });
    expect((await agentCheck(build)).status).toBe("WARN");

    const missing = parseConfig({
      ...config,
      agents: {
        opencode: {
          ...config.agents.opencode,
          enabled: true,
          command: "__agent_bridge_missing_command__",
        },
      },
    });
    expect((await agentCheck(missing)).status).toBe("FAIL");
  });

  it("checks local tunnel key configuration without printing the key", () => {
    const config = createDefaultConfig();
    expect(tunnelKeyCheck(config)).toMatchObject({ status: "INFO", name: "tunnel-key" });

    const enabled = parseConfig({
      ...config,
      tunnel: {
        ...config.tunnel,
        enabled: true,
        tunnelId: "tunnel-test",
        runtimeKey: "super-secret-runtime-key",
      },
    });
    const check = tunnelKeyCheck(enabled);
    expect(check.status).toBe("PASS");
    expect(check.detail).not.toContain("super-secret-runtime-key");

    const missing = parseConfig({
      ...config,
      tunnel: { ...config.tunnel, enabled: true, tunnelId: "tunnel-test" },
    });
    expect(tunnelKeyCheck(missing).status).toBe("FAIL");
  });

  it("reports WARN for missing or non-directory workspaces", () => {
    const parent = makeTempRoot();
    const file = join(parent, "file.txt");
    writeFileSync(file, "content", "utf8");

    const config = parseConfig({
      version: 4,
      workspaces: [
        { id: "missing", path: join(parent, "missing") },
        { id: "file", path: file },
      ],
    });

    const check = workspaceCheck(config);
    expect(check.status).toBe("WARN");
    expect(check.detail).toContain("0/2 available");
    expect(check.detail).toContain("missing (path does not exist)");
    expect(check.detail).toContain("file (path is not a directory)");
  });
});
