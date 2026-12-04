import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
import { FileTaskStore, type TaskStore } from "../../src/tasks/index.js";
import { workspacePermissions } from "../helpers/permissions.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];
const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out", "interrupted"]);

class MockAdapter implements AgentAdapter {
  readonly id = "mock";
  readonly name = "Mock";
  readonly mode: AgentMode = "plan";

  constructor(private readonly handler: (request: AgentRunRequest) => Promise<AgentRunResult>) {}

  run(request: AgentRunRequest): Promise<AgentRunResult> {
    return this.handler(request);
  }
}

interface TestPaths {
  readonly root: string;
  readonly workspaceRoot: string;
  readonly dataDir: string;
}

interface HarnessOptions {
  readonly paths: TestPaths;
  readonly handler: (request: AgentRunRequest) => Promise<AgentRunResult>;
  readonly maxConcurrent?: number;
  readonly maxOutputBytes?: number;
  readonly maxTasks?: number;
  readonly now?: () => number;
  readonly store?: TaskStore;
}

async function makePaths(): Promise<TestPaths> {
  const root = await makeTempDirectory("agent-bridge-phase1-task-persist-");
  tempDirectories.push(root);
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  return { root, workspaceRoot, dataDir: join(root, "data") };
}

function createHarness(options: HarnessOptions): {
  manager: TaskManager;
  adapter: MockAdapter;
} {
  const config = parseConfig({
    version: 6,
    workspaces: [
      {
        id: "test",
        path: options.paths.workspaceRoot,
        permissions: workspacePermissions({ agent: { plan: "allow", build: "allow" } }),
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
    enabled: true,
  });

  const store = options.store ?? new FileTaskStore({ dataDir: options.paths.dataDir });
  const manager = new TaskManager({
    workspaceManager,
    registry,
    maxConcurrent: options.maxConcurrent ?? 1,
    maxOutputBytes: options.maxOutputBytes ?? 1024,
    maxTasks: options.maxTasks ?? 100,
    store,
    ...(options.now === undefined ? {} : { now: options.now }),
  });

  return { manager, adapter };
}

async function waitForTerminal(
  manager: TaskManager,
  taskId: string,
  timeoutMs = 3_000,
): Promise<ReturnType<TaskManager["status"]>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snapshot = manager.status(taskId);
    if (TERMINAL_STATUSES.has(snapshot.status)) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("task did not finish in time");
}

function readAllTaskText(dataDir: string): string {
  const chunks: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(path);
      } else if (entry.isFile()) {
        chunks.push(readFileSync(path, "utf8"));
      }
    }
  };

  try {
    visit(join(dataDir, "tasks"));
  } catch {
    return "";
  }
  return chunks.join("\n");
}

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

describe("TaskManager persistence", () => {
  it("reloads terminal status, list, result and logs after restart", async () => {
    const paths = await makePaths();
    const first = createHarness({
      paths,
      handler: async (request) => {
        request.onEvent?.({ type: "text", text: "persisted " });
        request.onEvent?.({ type: "text", text: "answer" });
        request.onEvent?.({ type: "tool", name: "read" });
        return { text: "persisted answer", toolsUsed: ["read"], durationMs: 9 };
      },
    });
    await first.manager.initialize();

    const submitted = await first.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "persist-secret-prompt",
      idempotencyKey: "persist-key",
      sessionId: "ses_local",
      nativeSessionId: "native-secret-session",
      title: "private title",
    });
    const finished = await waitForTerminal(first.manager, submitted.taskId);
    expect(finished).toMatchObject({
      status: "succeeded",
      output: "persisted answer",
      toolsUsed: ["read"],
      sessionId: "ses_local",
    });
    expect(finished).not.toHaveProperty("taskType");

    const beforeRestartLogs = first.manager.logs(submitted.taskId);
    expect(beforeRestartLogs.some((entry) => entry.type === "tool")).toBe(true);
    await first.manager.shutdown();

    let secondCalls = 0;
    const second = createHarness({
      paths,
      handler: async () => {
        secondCalls += 1;
        throw new Error("must not run a replayed task");
      },
    });
    await second.manager.initialize();

    const reloaded = second.manager.status(submitted.taskId);
    expect(reloaded).toMatchObject({
      status: "succeeded",
      output: "persisted answer",
      toolsUsed: ["read"],
      sessionId: "ses_local",
    });
    expect(second.manager.list().map((task) => task.taskId)).toContain(submitted.taskId);
    expect(second.manager.result(submitted.taskId)).toMatchObject({
      status: "succeeded",
      output: "persisted answer",
      toolsUsed: ["read"],
      durationMs: 9,
    });
    const logs = second.manager.logs(submitted.taskId);
    expect(logs.map((entry) => entry.type)).toEqual([
      "lifecycle",
      "lifecycle",
      "text",
      "text",
      "tool",
      "lifecycle",
    ]);
    const firstLogPage = second.manager.logs(submitted.taskId, { afterSeq: 0, limit: 2 });
    expect(firstLogPage).toHaveLength(2);
    const laterLogs = second.manager.logs(submitted.taskId, {
      afterSeq: firstLogPage[1]?.sequence ?? 0,
    });
    expect(laterLogs[0]?.sequence).toBe((firstLogPage[1]?.sequence ?? 0) + 1);

    const replay = await second.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "persist-secret-prompt",
      idempotencyKey: "persist-key",
      sessionId: "ses_local",
    });
    expect(replay.taskId).toBe(submitted.taskId);
    expect(secondCalls).toBe(0);

    await expect(
      second.manager.submit({
        workspaceId: "test",
        agentId: "mock",
        prompt: "different prompt",
        idempotencyKey: "persist-key",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    const persisted = readAllTaskText(paths.dataDir);
    expect(persisted).toContain("persisted answer");
    expect(persisted).not.toContain("persist-secret-prompt");
    expect(persisted).not.toContain(paths.workspaceRoot);
    expect(persisted).not.toContain("native-secret-session");
    expect(persisted).not.toContain("private title");
    expect(persisted).not.toContain('"pid"');
    expect(persisted).not.toContain('"prompt"');
  });

  it("marks an active task interrupted after a crash without retrying it", async () => {
    const paths = await makePaths();
    const first = createHarness({
      paths,
      handler: () => new Promise<AgentRunResult>(() => undefined),
    });
    await first.manager.initialize();

    const submitted = await first.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "crash-secret",
    });
    expect(submitted.status).toBe("running");

    let retryCalls = 0;
    const second = createHarness({
      paths,
      handler: async () => {
        retryCalls += 1;
        return { text: "must not run", toolsUsed: [], durationMs: 1 };
      },
    });
    await second.manager.initialize();

    const recovered = second.manager.status(submitted.taskId);
    expect(recovered).toMatchObject({
      status: "interrupted",
      error: { code: "TASK_INTERRUPTED" },
    });
    expect(second.manager.list().map((task) => task.taskId)).toContain(submitted.taskId);
    expect(second.manager.result(submitted.taskId)).toMatchObject({
      status: "interrupted",
      output: "",
    });
    expect(second.manager.logs(submitted.taskId).at(-1)).toMatchObject({
      type: "lifecycle",
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(retryCalls).toBe(0);
    expect(second.manager.status(submitted.taskId).status).toBe("interrupted");

    const persisted = readAllTaskText(paths.dataDir);
    expect(persisted).toContain("interrupted");
    expect(persisted).not.toContain("crash-secret");
  });

  it("runs queued tasks in FIFO order and respects maxConcurrent", async () => {
    const paths = await makePaths();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prompts: string[] = [];

    const harness = createHarness({
      paths,
      maxConcurrent: 1,
      handler: async (request) => {
        prompts.push(request.prompt);
        if (request.prompt === "first") await gate;
        return { text: `done:${request.prompt}`, toolsUsed: [], durationMs: 1 };
      },
    });
    await harness.manager.initialize();

    const first = await harness.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "first",
      idempotencyKey: "fifo-key",
    });
    const replay = await harness.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "first",
      idempotencyKey: "fifo-key",
    });
    const second = await harness.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "second",
    });
    const third = await harness.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "third",
    });

    expect(replay.taskId).toBe(first.taskId);
    expect(first.status).toBe("running");
    expect(second.status).toBe("queued");
    expect(third.status).toBe("queued");
    expect(prompts).toEqual(["first"]);

    release?.();
    expect((await waitForTerminal(harness.manager, first.taskId)).status).toBe("succeeded");
    expect((await waitForTerminal(harness.manager, second.taskId)).status).toBe("succeeded");
    expect((await waitForTerminal(harness.manager, third.taskId)).status).toBe("succeeded");
    expect(prompts).toEqual(["first", "second", "third"]);

    await expect(
      harness.manager.submit({
        workspaceId: "test",
        agentId: "mock",
        prompt: "different",
        idempotencyKey: "fifo-key",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("paginates tasks newest first with an opaque cursor", async () => {
    const paths = await makePaths();
    let clock = Date.now();
    const now = (): number => {
      clock += 1_000;
      return clock;
    };

    const harness = createHarness({
      paths,
      now,
      handler: async () => ({ text: "ok", toolsUsed: [], durationMs: 1 }),
    });
    await harness.manager.initialize();

    const first = await harness.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "one",
    });
    const second = await harness.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "two",
    });
    const third = await harness.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "three",
    });
    await waitForTerminal(harness.manager, first.taskId);
    await waitForTerminal(harness.manager, second.taskId);
    await waitForTerminal(harness.manager, third.taskId);

    const pageOne = harness.manager.listPage({ limit: 2 });
    expect(pageOne.tasks.map((task) => task.taskId)).toEqual([third.taskId, second.taskId]);
    expect(pageOne.nextCursor).toBeTypeOf("string");

    const pageTwo = harness.manager.listPage({
      limit: 2,
      ...(pageOne.nextCursor === undefined ? {} : { cursor: pageOne.nextCursor }),
    });
    expect(pageTwo.tasks.map((task) => task.taskId)).toEqual([first.taskId]);
    expect(pageTwo.nextCursor).toBeUndefined();

    expect(harness.manager.listPage({ status: "succeeded" }).tasks).toHaveLength(3);
    expect(harness.manager.listPage({ workspaceId: "other" }).tasks).toHaveLength(0);
  });

  it("cancels a queued task without starting it", async () => {
    const paths = await makePaths();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prompts: string[] = [];

    const harness = createHarness({
      paths,
      handler: async (request) => {
        prompts.push(request.prompt);
        await gate;
        return { text: "done", toolsUsed: [], durationMs: 1 };
      },
    });
    await harness.manager.initialize();

    const first = await harness.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "first",
    });
    const second = await harness.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "second",
    });
    expect(second.status).toBe("queued");

    const cancelled = harness.manager.cancel(second.taskId);
    expect(cancelled).toMatchObject({ status: "cancelled", cancelRequested: true });

    release?.();
    await waitForTerminal(harness.manager, first.taskId);
    expect(prompts).toEqual(["first"]);
    expect(harness.manager.status(second.taskId).status).toBe("cancelled");

    const store = new FileTaskStore({ dataDir: paths.dataDir });
    expect(store.read(second.taskId)?.status).toBe("cancelled");
  });

  it("cancels a running task and persists the terminal state", async () => {
    const paths = await makePaths();
    const harness = createHarness({
      paths,
      handler: async (request) =>
        new Promise((_, reject) => {
          request.signal.addEventListener(
            "abort",
            () => reject(new BridgeError("cancelled", { code: "AGENT_CANCELLED" })),
            { once: true },
          );
        }),
    });
    await harness.manager.initialize();

    const submitted = await harness.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "long task",
    });
    const requested = harness.manager.cancel(submitted.taskId);
    expect(requested).toMatchObject({ status: "cancelling", cancelRequested: true });

    const finished = await waitForTerminal(harness.manager, submitted.taskId);
    expect(finished.status).toBe("cancelled");

    const reloaded = createHarness({
      paths,
      handler: async () => ({ text: "unused", toolsUsed: [], durationMs: 1 }),
    });
    await reloaded.manager.initialize();
    expect(reloaded.manager.status(submitted.taskId).status).toBe("cancelled");
  });

  it("keeps executing when store writes fail", async () => {
    const paths = await makePaths();
    let writeAttempts = 0;
    const failingStore: TaskStore = {
      initialize: () => undefined,
      recover: () => [],
      create: () => {
        writeAttempts += 1;
        throw new Error("disk full");
      },
      update: () => {
        writeAttempts += 1;
        throw new Error("disk full");
      },
      read: () => undefined,
      list: () => [],
      appendEvent: () => {
        writeAttempts += 1;
        throw new Error("disk full");
      },
      readEvents: () => [],
      lastSequence: () => 0,
      writeResult: () => {
        writeAttempts += 1;
        throw new Error("disk full");
      },
      readResult: () => undefined,
    };

    const harness = createHarness({
      paths,
      store: failingStore,
      handler: async () => ({ text: "still works", toolsUsed: [], durationMs: 2 }),
    });
    await harness.manager.initialize();

    const submitted = await harness.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "store failure",
    });
    const finished = await waitForTerminal(harness.manager, submitted.taskId);

    expect(finished).toMatchObject({ status: "succeeded", output: "still works" });
    expect(harness.manager.logs(submitted.taskId).length).toBeGreaterThan(0);
    expect(writeAttempts).toBeGreaterThan(0);
  });

  it("enforces maxTasks and cancels queued and running work on shutdown", async () => {
    const paths = await makePaths();

    const harness = createHarness({
      paths,
      maxTasks: 2,
      handler: async (request) =>
        new Promise((_resolve, reject) => {
          request.signal.addEventListener(
            "abort",
            () => reject(new BridgeError("cancelled", { code: "AGENT_CANCELLED" })),
            { once: true },
          );
        }),
    });
    await harness.manager.initialize();

    const first = await harness.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "first",
    });
    const second = await harness.manager.submit({
      workspaceId: "test",
      agentId: "mock",
      prompt: "second",
    });
    expect(second.status).toBe("queued");

    await expect(
      harness.manager.submit({ workspaceId: "test", agentId: "mock", prompt: "third" }),
    ).rejects.toMatchObject({ code: "AGENT_BUSY" });

    await harness.manager.shutdown();
    expect(harness.manager.status(first.taskId).status).toBe("cancelled");
    expect(harness.manager.status(second.taskId).status).toBe("cancelled");

    const store = new FileTaskStore({ dataDir: paths.dataDir });
    expect(store.read(first.taskId)?.status).toBe("cancelled");
    expect(store.read(second.taskId)?.status).toBe("cancelled");

    const reloaded = createHarness({
      paths,
      handler: async () => ({ text: "unused", toolsUsed: [], durationMs: 1 }),
    });
    await reloaded.manager.initialize();
    expect(reloaded.manager.status(first.taskId).status).toBe("cancelled");
    expect(reloaded.manager.status(second.taskId).status).toBe("cancelled");
  });
});
