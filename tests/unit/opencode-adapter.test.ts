import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OpenCodeAdapter } from "../../src/agents/opencode/opencode-adapter.js";
import {
  createDefaultOpenCodeAgentConfig,
  type OpenCodeAgentConfig,
} from "../../src/config/schema.js";
import type { BridgeError } from "../../src/shared/errors.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

const FAKE_RUN = String.raw`
const args = process.argv.slice(2);
const prompt = args[args.length - 1] ?? "";
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  if (prompt.includes("HUGE")) {
    emit({ type: "text", part: { type: "text", text: "x".repeat(200000) } });
    return;
  }
  if (prompt.includes("ERROR")) {
    emit({
      type: "error",
      error: { type: "provider.auth", message: "fake provider error at " + process.cwd() }
    });
    return;
  }
  if (prompt.includes("SLEEP")) {
    await delay(60000);
    return;
  }

  emit({ type: "step_start", part: { type: "step-start" } });
  emit({ type: "tool_use", part: { tool: "read" } });
  emit({ type: "tool_use", part: { tool: "read" } });
  emit({ type: "tool_use", part: { tool: "shell" } });
  emit({
    type: "text",
    part: {
      type: "text",
      text:
        "cwd=" + process.cwd() +
        " token=" + (process.env.AGENT_BRIDGE_HTTP_TOKEN ?? "unset") +
        " custom=" + (process.env.MY_BRIDGE_SECRET ?? "unset") +
        " args=" + args.join("|")
    }
  });
  emit({ type: "step_finish", part: { reason: "stop" } });
})();
`;

async function fixture(
  overrides: Partial<OpenCodeAgentConfig> = {},
): Promise<{ root: string; config: OpenCodeAgentConfig }> {
  const root = await makeTempDirectory("agent-bridge-phase1-agent-");
  tempDirectories.push(root);
  await writeFile(join(root, "run"), FAKE_RUN, "utf8");

  const config: OpenCodeAgentConfig = {
    ...createDefaultOpenCodeAgentConfig(),
    enabled: true,
    command: process.execPath,
    ...overrides,
  };
  return { root, config };
}

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

describe("OpenCodeAdapter", () => {
  it("streams JSON text, deduplicates tools and redacts the workspace root", async () => {
    const { root, config } = await fixture();
    const previousToken = process.env.AGENT_BRIDGE_HTTP_TOKEN;
    const previousCustom = process.env.MY_BRIDGE_SECRET;
    process.env.AGENT_BRIDGE_HTTP_TOKEN = "bridge-secret-value";
    process.env.MY_BRIDGE_SECRET = "custom-secret-value";

    try {
      const adapter = new OpenCodeAdapter({
        config,
        sensitiveEnvNames: ["MY_BRIDGE_SECRET"],
      });
      const events: string[] = [];
      const result = await adapter.run({
        workspaceId: "test",
        workspaceRoot: root,
        prompt: "inspect",
        signal: new AbortController().signal,
        onEvent: (event) => events.push(event.type),
      });

      expect(result.text).toContain("<workspace>");
      expect(result.text).not.toContain(root);
      expect(result.text).toContain("token=unset");
      expect(result.text).toContain("custom=unset");
      expect(result.text).not.toContain("bridge-secret-value");
      expect(result.text).not.toContain("custom-secret-value");
      expect(result.text).toContain("--standalone");
      expect(result.text).toContain("--format|json");
      expect(result.text).toContain("--agent|plan");
      expect(result.text).toContain("--archived");
      expect(result.text).not.toContain("--auto");
      expect(result.toolsUsed).toEqual(["read", "shell"]);
      expect(events).toContain("text");
      expect(events).toContain("tool");
    } finally {
      if (previousToken === undefined) delete process.env.AGENT_BRIDGE_HTTP_TOKEN;
      else process.env.AGENT_BRIDGE_HTTP_TOKEN = previousToken;
      if (previousCustom === undefined) delete process.env.MY_BRIDGE_SECRET;
      else process.env.MY_BRIDGE_SECRET = previousCustom;
    }
  });

  it("uses --session and skips --archived for a managed session", async () => {
    const { root, config } = await fixture();
    const adapter = new OpenCodeAdapter({ config });
    const result = await adapter.run({
      workspaceId: "test",
      workspaceRoot: root,
      prompt: "inspect",
      nativeSessionId: "ses_test",
      title: "Managed session",
      signal: new AbortController().signal,
    });

    expect(result.text).toContain("--session|ses_test");
    expect(result.text).toContain("--title|Managed session");
    expect(result.text).not.toContain("--archived");
  });

  it("uses build mode only when explicitly configured", async () => {
    const { root, config } = await fixture({ mode: "build" });
    const adapter = new OpenCodeAdapter({ config });
    const result = await adapter.run({
      workspaceId: "test",
      workspaceRoot: root,
      prompt: "inspect",
      signal: new AbortController().signal,
    });

    expect(result.text).toContain("--agent|build");
    expect(result.text).not.toContain("--auto");
  });

  it("maps provider errors to AGENT_PROVIDER_ERROR without paths", async () => {
    const { root, config } = await fixture();
    const adapter = new OpenCodeAdapter({ config });

    await expect(
      adapter.run({
        workspaceId: "test",
        workspaceRoot: root,
        prompt: "ERROR now",
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "AGENT_PROVIDER_ERROR" });

    try {
      await adapter.run({
        workspaceId: "test",
        workspaceRoot: root,
        prompt: "ERROR now",
        signal: new AbortController().signal,
      });
    } catch (error) {
      const bridgeError = error as BridgeError;
      expect(bridgeError.message).not.toContain(root);
      expect(bridgeError.message).toContain("provider.auth");
    }
  });

  it("enforces the final text output limit", async () => {
    const { root, config } = await fixture({ maxOutputBytes: 1024 });
    const adapter = new OpenCodeAdapter({ config });

    await expect(
      adapter.run({
        workspaceId: "test",
        workspaceRoot: root,
        prompt: "HUGE output",
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "AGENT_OUTPUT_LIMIT" });
  });

  it("times out a long-running agent process", async () => {
    const { root, config } = await fixture({ timeoutMs: 300 });
    const adapter = new OpenCodeAdapter({ config });

    await expect(
      adapter.run({
        workspaceId: "test",
        workspaceRoot: root,
        prompt: "SLEEP now",
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "AGENT_TIMEOUT" });
  });

  it("cancels a running agent process", async () => {
    const { root, config } = await fixture();
    const adapter = new OpenCodeAdapter({ config });
    const controller = new AbortController();

    setTimeout(() => controller.abort(), 100);

    await expect(
      adapter.run({
        workspaceId: "test",
        workspaceRoot: root,
        prompt: "SLEEP now",
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "AGENT_CANCELLED" });
  });

  it("reports a missing command without a filesystem path", async () => {
    const { root, config } = await fixture({ command: "__agent_bridge_missing_command__" });
    const adapter = new OpenCodeAdapter({ config });

    await expect(
      adapter.run({
        workspaceId: "test",
        workspaceRoot: root,
        prompt: "inspect",
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "AGENT_COMMAND_NOT_FOUND" });
  });
});
