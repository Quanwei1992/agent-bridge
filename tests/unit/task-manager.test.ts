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
import { workspacePermissions } from "../helpers/permissions.js";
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
    version: 5,
    workspaces: [
      {
        id: "test",
        path: root,
        permissions: workspacePermissions({
          agent: { plan: options.agentRun ?? "allow" },
        }),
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

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out", "interrupted"]);

async function waitForTerminal(
  manager: TaskManager,
  taskId: string,
  timeoutMs = 2_000,
): Promise<ReturnType<TaskManager["status"]>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snapshot = manager.status(taskId);
    if (TERMINAL_STATUSES.has(snapshot.status)) return snapshot;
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

  it("queues a second task and runs it after the first one finishes", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prompts: string[] = [];

    const { manager } = await setup({
      handler: async (request) => {
        prompts.push(request.prompt);
        if (prompts.length === 1) await gate;
        return { text: `done:${request.prompt}`, toolsUsed: [], durationMs: 1 };
      },
    });

    const first = await manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "first",
    });
    expect(first.status).toBe("running");

    const second = await manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "second",
    });
    expect(second.status).toBe("queued");
    expect(second.queuedAt).toBeTypeOf("string");
    const startedBy = Date.now() + 1_000;
    while (prompts.length === 0 && Date.now() < startedBy) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(prompts).toEqual(["first"]);

    release?.();
    expect((await waitForTerminal(manager, first.taskId)).status).toBe("succeeded");
    expect((await waitForTerminal(manager, second.taskId)).status).toBe("succeeded");
    expect(prompts).toEqual(["first", "second"]);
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
    expect(cancelled.status).toBe("cancelling");

    const finished = await waitForTerminal(manager, submitted.taskId);
    expect(finished.status).toBe("cancelled");
  });

  it("cancels a queued task without running it", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prompts: string[] = [];

    const { manager } = await setup({
      handler: async (request) => {
        prompts.push(request.prompt);
        await gate;
        return { text: "done", toolsUsed: [], durationMs: 1 };
      },
    });

    const first = await manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "first",
    });
    const second = await manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "second",
    });
    expect(second.status).toBe("queued");

    const cancelled = manager.cancel(second.taskId);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.cancelRequested).toBe(true);

    release?.();
    await waitForTerminal(manager, first.taskId);
    expect(manager.status(second.taskId).status).toBe("cancelled");
    expect(prompts).toEqual(["first"]);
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

  it("replays an idempotent request and rejects a conflicting one", async () => {
    let calls = 0;
    const { manager } = await setup({
      handler: async () => {
        calls += 1;
        return { text: "done", toolsUsed: [], durationMs: 1 };
      },
    });

    const first = await manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "same request",
      idempotencyKey: "retry-1",
    });
    await waitForTerminal(manager, first.taskId);

    const replay = await manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "same request",
      idempotencyKey: "retry-1",
    });
    expect(replay.taskId).toBe(first.taskId);
    expect(replay.status).toBe("succeeded");
    expect(calls).toBe(1);

    await expect(
      manager.submit({
        workspaceId: "test",
        agentId: "mock",
        prompt: "different request",
        idempotencyKey: "retry-1",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("exposes bounded logs and a result without the prompt", async () => {
    const { manager } = await setup({
      handler: async (request) => {
        request.onEvent?.({ type: "text", text: "hello " });
        request.onEvent?.({ type: "text", text: "world" });
        request.onEvent?.({ type: "tool", name: "read" });
        return { text: "hello world", toolsUsed: ["read"], durationMs: 7 };
      },
    });

    const submitted = await manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "private-log-prompt",
    });
    const finished = await waitForTerminal(manager, submitted.taskId);
    expect(finished.status).toBe("succeeded");

    const logs = manager.logs(submitted.taskId);
    expect(logs.map((entry) => entry.type)).toEqual([
      "lifecycle",
      "lifecycle",
      "text",
      "text",
      "tool",
      "lifecycle",
    ]);
    expect(JSON.stringify(logs)).not.toContain("private-log-prompt");

    const afterFirst = manager.logs(submitted.taskId, {
      afterSeq: logs[0]?.sequence ?? 0,
      limit: 2,
    });
    expect(afterFirst).toHaveLength(2);
    expect(afterFirst[0]?.sequence).toBe((logs[0]?.sequence ?? 0) + 1);

    const result = manager.result(submitted.taskId);
    expect(result).toMatchObject({
      status: "succeeded",
      output: "hello world",
      toolsUsed: ["read"],
      durationMs: 7,
    });
    expect(JSON.stringify(result)).not.toContain("private-log-prompt");
    await expect(manager.retry(submitted.taskId)).rejects.toMatchObject({
      code: "TASK_NOT_RETRYABLE",
    });
  });

  it("maps agent timeouts to timed_out", async () => {
    const { manager } = await setup({
      handler: async () => {
        throw new BridgeError("timed out", { code: "AGENT_TIMEOUT" });
      },
    });

    const submitted = await manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "timeout",
    });
    const finished = await waitForTerminal(manager, submitted.taskId);
    expect(finished).toMatchObject({
      status: "timed_out",
      error: { code: "AGENT_TIMEOUT" },
    });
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
