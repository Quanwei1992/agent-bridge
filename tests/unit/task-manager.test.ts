import { afterEach, describe, expect, it } from "vitest";
import { AgentRegistry } from "../../src/agents/registry.js";
import { TaskManager } from "../../src/agents/task-manager.js";
import type {
  AgentAdapter,
  AgentMode,
  AgentRunRequest,
  AgentRunResult,
} from "../../src/agents/types.js";
import { parseConfig } from "../../src/config/schema.js";
import { WorkspaceManager } from "../../src/core/workspace/index.js";
import { BridgeError } from "../../src/shared/errors.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

class MockAdapter implements AgentAdapter {
  readonly id = "mock";
  readonly name = "Mock";
  readonly mode: AgentMode = "plan";

  constructor(private readonly handler: (request: AgentRunRequest) => Promise<AgentRunResult>) {}

  run(request: AgentRunRequest): Promise<AgentRunResult> {
    return this.handler(request);
  }
}

async function setup(options: {
  agentRun?: "allow" | "deny";
  handler: (request: AgentRunRequest) => Promise<AgentRunResult>;
  maxConcurrent?: number;
  maxOutputBytes?: number;
  enabled?: boolean;
}): Promise<{ root: string; manager: TaskManager; adapter: MockAdapter }> {
  const root = await makeTempDirectory("agent-bridge-phase1-task-");
  tempDirectories.push(root);

  const config = parseConfig({
    version: 4,
    workspaces: [
      {
        id: "test",
        path: root,
        permissions: {
          filesystem: { read: "allow", write: "deny" },
          git: { read: "allow" },
          agent: { run: options.agentRun ?? "allow" },
        },
      },
    ],
  });

  const workspaceManager = new WorkspaceManager(config);
  const registry = new AgentRegistry();
  const adapter = new MockAdapter(options.handler);
  registry.register(adapter, {
    id: adapter.id,
    name: adapter.name,
    mode: adapter.mode,
    enabled: options.enabled ?? true,
  });

  const manager = new TaskManager({
    workspaceManager,
    registry,
    maxConcurrent: options.maxConcurrent ?? 1,
    maxOutputBytes: options.maxOutputBytes ?? 1024,
  });

  return { root, manager, adapter };
}

async function waitForTerminal(
  manager: TaskManager,
  taskId: string,
  timeoutMs = 2_000,
): Promise<ReturnType<TaskManager["status"]>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snapshot = manager.status(taskId);
    if (snapshot.status !== "running") return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("task did not finish in time");
}

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

describe("TaskManager", () => {
  it("runs a task, records tools and never exposes the prompt", async () => {
    const { manager } = await setup({
      handler: async (request) => {
        request.onEvent?.({ type: "tool", name: "read" });
        return { text: "final answer", toolsUsed: ["read"], durationMs: 5 };
      },
    });

    const submitted = await manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "super-secret-prompt",
    });
    expect(submitted.status).toBe("running");

    const finished = await waitForTerminal(manager, submitted.taskId);
    expect(finished).toMatchObject({
      status: "succeeded",
      output: "final answer",
      toolsUsed: ["read"],
    });
    expect(JSON.stringify(finished)).not.toContain("super-secret-prompt");
    expect(JSON.stringify(finished)).not.toContain("root");
  });

  it("denies agent.run by workspace permission", async () => {
    const { manager } = await setup({
      agentRun: "deny",
      handler: async () => ({ text: "no", toolsUsed: [], durationMs: 1 }),
    });

    await expect(
      manager.submit({ workspaceId: "test", agentId: "mock", prompt: "hello" }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("rejects a disabled agent", async () => {
    const { manager } = await setup({
      enabled: false,
      handler: async () => ({ text: "no", toolsUsed: [], durationMs: 1 }),
    });

    await expect(
      manager.submit({ workspaceId: "test", agentId: "mock", prompt: "hello" }),
    ).rejects.toMatchObject({ code: "AGENT_DISABLED" });
  });

  it("rejects a second task while the concurrency slot is busy", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const { manager } = await setup({
      handler: async () => {
        await gate;
        return { text: "done", toolsUsed: [], durationMs: 1 };
      },
    });

    const first = await manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "first",
    });

    await expect(
      manager.submit({ workspaceId: "test", agentId: "mock", prompt: "second" }),
    ).rejects.toMatchObject({ code: "AGENT_BUSY" });

    release?.();
    await waitForTerminal(manager, first.taskId);
  });

  it("cancels a running task", async () => {
    const { manager } = await setup({
      handler: async (request) =>
        new Promise((_, reject) => {
          request.signal.addEventListener(
            "abort",
            () => reject(new BridgeError("cancelled", { code: "AGENT_CANCELLED" })),
            { once: true },
          );
        }),
    });

    const submitted = await manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "long task",
    });
    const cancelled = manager.cancel(submitted.taskId);
    expect(cancelled.cancelRequested).toBe(true);

    const finished = await waitForTerminal(manager, submitted.taskId);
    expect(finished.status).toBe("cancelled");
  });

  it("records adapter failures without leaking paths", async () => {
    const { manager } = await setup({
      handler: async () => {
        throw new BridgeError("failed in C:\\Users\\tester\\secret", {
          code: "AGENT_PROVIDER_ERROR",
        });
      },
    });

    const submitted = await manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "fail",
    });
    const finished = await waitForTerminal(manager, submitted.taskId);

    expect(finished).toMatchObject({
      status: "failed",
      error: { code: "AGENT_PROVIDER_ERROR" },
    });
    expect(JSON.stringify(finished)).not.toContain("C:\\Users\\tester\\secret");
  });

  it("caps stored output", async () => {
    const { manager } = await setup({
      maxOutputBytes: 16,
      handler: async () => ({ text: "x".repeat(100), toolsUsed: [], durationMs: 1 }),
    });

    const submitted = await manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "big",
    });
    const finished = await waitForTerminal(manager, submitted.taskId);

    expect(finished.outputTruncated).toBe(true);
    expect(Buffer.byteLength(finished.output, "utf8")).toBeLessThanOrEqual(16);
  });

  it("rejects unknown task ids and shuts down running work", async () => {
    const { manager } = await setup({
      handler: async (request) =>
        new Promise((_, reject) => {
          request.signal.addEventListener(
            "abort",
            () => reject(new BridgeError("cancelled", { code: "AGENT_CANCELLED" })),
            { once: true },
          );
        }),
    });

    expect(() => manager.status("task_00000000-0000-0000-0000-000000000000")).toThrow(BridgeError);

    const submitted = await manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "long task",
    });
    await manager.shutdown();
    expect(manager.status(submitted.taskId).status).toBe("cancelled");

    await expect(
      manager.submit({ workspaceId: "test", agentId: "mock", prompt: "late" }),
    ).rejects.toMatchObject({ code: "AGENT_SHUTDOWN" });
  });
});
