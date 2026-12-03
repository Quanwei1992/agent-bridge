import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRegistry } from "../../src/agents/registry.js";
import type { AgentAdapter, AgentMode, AgentRunResult } from "../../src/agents/types.js";
import { parseConfig } from "../../src/config/schema.js";
import { WorkspaceManager } from "../../src/core/workspace/index.js";
import { SessionService } from "../../src/sessions/service.js";
import type {
  SessionMode,
  SessionTaskManager,
  SessionTaskSnapshot,
  SessionTaskStatus,
  SessionTaskSubmitInput,
} from "../../src/sessions/types.js";
import { BridgeError } from "../../src/shared/errors.js";
import { createLogger, type Logger } from "../../src/shared/logger.js";
import { workspacePermissions } from "../helpers/permissions.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];
const START = "2026-01-01T00:00:00.000Z";

class MockAdapter implements AgentAdapter {
  readonly id = "mock";
  readonly name = "Mock Agent";
  readonly mode: AgentMode;

  constructor(mode: AgentMode = "plan") {
    this.mode = mode;
  }

  async run(): Promise<AgentRunResult> {
    return { text: "", toolsUsed: [], durationMs: 0 };
  }
}

function cloneTask(task: SessionTaskSnapshot): SessionTaskSnapshot {
  return {
    ...task,
    ...(task.toolsUsed === undefined ? {} : { toolsUsed: [...task.toolsUsed] }),
    ...(task.error === undefined ? {} : { error: { ...task.error } }),
  };
}

function taskIdFor(index: number): string {
  return `task_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

class FakeTaskManager implements SessionTaskManager {
  readonly submitted: SessionTaskSubmitInput[] = [];
  readonly tasks = new Map<string, SessionTaskSnapshot>();
  initialStatus: SessionTaskStatus = "queued";
  submitError?: BridgeError;
  statusError?: BridgeError;
  private counter = 0;

  async submit(input: SessionTaskSubmitInput): Promise<SessionTaskSnapshot> {
    this.submitted.push({ ...input });
    if (this.submitError !== undefined) throw this.submitError;

    this.counter += 1;
    const taskId = taskIdFor(100 + this.counter);
    const task: SessionTaskSnapshot = {
      taskId,
      taskType: "agent",
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      mode: input.mode,
      status: this.initialStatus,
      createdAt: new Date(Date.parse(START) + this.counter * 1_000).toISOString(),
      output: "",
      outputTruncated: false,
      toolsUsed: [],
    };
    this.tasks.set(taskId, task);
    return cloneTask(task);
  }

  status(taskId: string): SessionTaskSnapshot {
    if (this.statusError !== undefined) throw this.statusError;
    const task = this.tasks.get(taskId);
    if (task === undefined) {
      throw new BridgeError("Task was not found.", { code: "TASK_NOT_FOUND" });
    }
    return cloneTask(task);
  }

  list(): SessionTaskSnapshot[] {
    return [...this.tasks.values()].map(cloneTask);
  }

  setStatus(taskId: string, status: SessionTaskStatus): void {
    const task = this.tasks.get(taskId);
    if (task === undefined) throw new Error("task missing");
    this.tasks.set(taskId, { ...task, status });
  }

  remove(taskId: string): void {
    this.tasks.delete(taskId);
  }

  addTask(task: SessionTaskSnapshot): void {
    this.tasks.set(task.taskId, task);
  }
}

interface FixtureOptions {
  readonly enabled?: boolean;
  readonly now?: () => Date;
  readonly logger?: Logger;
  readonly taskManager?: FakeTaskManager;
  readonly additionalWorkspace?: boolean;
  readonly adapterMode?: AgentMode;
}

interface Fixture {
  readonly root: string;
  readonly dataDir: string;
  readonly workspaceManager: WorkspaceManager;
  readonly registry: AgentRegistry;
  readonly taskManager: FakeTaskManager;
  readonly service: SessionService;
  readonly makeService: (options?: { now?: () => Date; logger?: Logger }) => SessionService;
}

async function fixture(options: FixtureOptions = {}): Promise<Fixture> {
  const root = await makeTempDirectory("agent-bridge-phase1-session-service-");
  const dataDir = await makeTempDirectory("agent-bridge-phase1-session-service-");
  tempDirectories.push(root, dataDir);

  const permissions = workspacePermissions({ agent: { plan: "allow", build: "allow" } });
  const workspaces = [
    { id: "test", path: root, permissions },
    ...(options.additionalWorkspace === true ? [{ id: "other", path: root, permissions }] : []),
  ];
  const config = parseConfig({ version: 5, workspaces });
  const workspaceManager = new WorkspaceManager(config);

  const registry = new AgentRegistry();
  const adapter = new MockAdapter(options.adapterMode);
  registry.register(adapter, {
    id: adapter.id,
    name: adapter.name,
    mode: adapter.mode,
    enabled: options.enabled ?? true,
  });

  const taskManager = options.taskManager ?? new FakeTaskManager();
  const makeService = (overrides: { now?: () => Date; logger?: Logger } = {}): SessionService => {
    const now = overrides.now ?? options.now;
    const logger = overrides.logger ?? options.logger;
    return new SessionService({
      dataDir,
      workspaceManager,
      registry,
      taskManager,
      ...(now === undefined ? {} : { now }),
      ...(logger === undefined ? {} : { logger }),
    });
  };

  return {
    root,
    dataDir,
    workspaceManager,
    registry,
    taskManager,
    service: makeService(),
    makeService,
  };
}

function clock(start: string): { now: () => Date; advance: (milliseconds: number) => void } {
  let current = Date.parse(start);
  return {
    now: () => new Date(current),
    advance: (milliseconds) => {
      current += milliseconds;
    },
  };
}

function persistedNativeId(dataDir: string, sessionId: string): string {
  const value = JSON.parse(
    readFileSync(join(dataDir, "sessions", `${sessionId}.json`), "utf8"),
  ) as { nativeSessionId?: unknown };
  expect(typeof value.nativeSessionId).toBe("string");
  return value.nativeSessionId as string;
}

async function expectBridgeCode(run: () => Promise<unknown>, code: string): Promise<BridgeError> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BridgeError);
  const bridgeError = caught as BridgeError;
  expect(bridgeError.code).toBe(code);
  return bridgeError;
}

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

describe("SessionService create/list/info", () => {
  it("creates a session with defaults and never exposes the native id", async () => {
    const time = clock(START);
    const { dataDir, service, taskManager } = await fixture({ now: time.now });

    const created = await service.create({ workspaceId: "test" });
    expect(created.sessionId).toMatch(/^ags_[0-9a-f-]{36}$/);
    expect(created).toMatchObject({
      workspaceId: "test",
      agentId: "mock",
      title: "Mock Agent session",
      mode: "plan",
      status: "active",
      createdAt: START,
      updatedAt: START,
    });
    expect(created).not.toHaveProperty("nativeSessionId");

    const nativeSessionId = persistedNativeId(dataDir, created.sessionId);
    expect(nativeSessionId).toMatch(/^ses_[0-9a-f-]{36}$/);
    expect(JSON.stringify(created)).not.toContain(nativeSessionId);

    const info = await service.info(created.sessionId);
    expect(info).toMatchObject({ taskCount: 0, status: "active" });
    expect(info).not.toHaveProperty("nativeSessionId");
    expect(info).not.toHaveProperty("currentTask");
    expect(JSON.stringify(info)).not.toContain(nativeSessionId);

    time.advance(1_000);
    const titled = await service.create({
      workspaceId: "test",
      title: "  Focused work  ",
      mode: "build",
    });
    expect(titled.title).toBe("Focused work");
    expect(titled.mode).toBe("build");

    const list = await service.list();
    expect(list.map((session) => session.sessionId)).toEqual([titled.sessionId, created.sessionId]);
    expect(list.every((session) => !("nativeSessionId" in session))).toBe(true);
    expect(JSON.stringify(list)).not.toContain(nativeSessionId);
    expect(taskManager.submitted).toEqual([]);
  });

  it("defaults the mode to the registered agent descriptor", async () => {
    const { service, taskManager } = await fixture({ adapterMode: "build" });
    const session = await service.create({ workspaceId: "test" });
    expect(session.mode).toBe("build");

    const task = await service.prompt(session.sessionId, { prompt: "build it" });
    expect(task.mode).toBe("build");
    expect(taskManager.submitted[0]?.mode).toBe("build");
  });

  it("filters by workspace and validates session ids", async () => {
    const { service } = await fixture({ additionalWorkspace: true });
    const first = await service.create({ workspaceId: "test" });
    const second = await service.create({ workspaceId: "other" });

    expect((await service.list()).map((session) => session.sessionId).sort()).toEqual(
      [first.sessionId, second.sessionId].sort(),
    );
    expect((await service.list({ workspaceId: "other" })).map((s) => s.sessionId)).toEqual([
      second.sessionId,
    ]);

    await expectBridgeCode(() => service.info("../evil"), "SESSION_NOT_FOUND");
    await expectBridgeCode(
      () => service.info("ags_00000000-0000-4000-8000-00000000dead"),
      "SESSION_NOT_FOUND",
    );
    await expectBridgeCode(() => service.list({ workspaceId: "../evil" }), "SESSION_INVALID");
  });

  it("validates the workspace, agent, mode, and title", async () => {
    const { service } = await fixture();

    await expectBridgeCode(() => service.create({ workspaceId: "missing" }), "WORKSPACE_NOT_FOUND");
    await expectBridgeCode(() => service.create({ workspaceId: "../test" }), "SESSION_INVALID");
    await expectBridgeCode(
      () => service.create({ workspaceId: "test", agentId: "no-such-agent" }),
      "AGENT_NOT_FOUND",
    );
    await expectBridgeCode(
      () => service.create({ workspaceId: "test", agentId: "../mock" }),
      "SESSION_INVALID",
    );
    await expectBridgeCode(
      () => service.create({ workspaceId: "test", mode: "turbo" as unknown as SessionMode }),
      "SESSION_INVALID",
    );
    await expectBridgeCode(
      () => service.create({ workspaceId: "test", title: "   " }),
      "SESSION_INVALID",
    );
    await expectBridgeCode(
      () => service.create({ workspaceId: "test", title: "x".repeat(201) }),
      "SESSION_INVALID",
    );
    await expectBridgeCode(
      () => service.create({ workspaceId: "test", title: "bad\u0007title" }),
      "SESSION_INVALID",
    );

    const disabled = await fixture({ enabled: false });
    await expectBridgeCode(
      () => disabled.service.create({ workspaceId: "test" }),
      "AGENT_DISABLED",
    );
  });
});

describe("SessionService prompt", () => {
  it("submits with the internal native id and enforces one active task", async () => {
    const time = clock(START);
    const { dataDir, service, taskManager } = await fixture({ now: time.now });
    const session = await service.create({ workspaceId: "test" });
    const nativeSessionId = persistedNativeId(dataDir, session.sessionId);
    const approvalId = "apr_00000000-0000-4000-8000-000000000000";

    time.advance(1_000);
    const submitted = await service.prompt(session.sessionId, {
      prompt: "do the work",
      approvalId,
    });
    expect(submitted).toMatchObject({ status: "queued", sessionId: session.sessionId });
    expect(taskManager.submitted).toHaveLength(1);
    expect(taskManager.submitted[0]).toMatchObject({
      workspaceId: "test",
      agentId: "mock",
      prompt: "do the work",
      mode: "plan",
      sessionId: session.sessionId,
      nativeSessionId,
      title: session.title,
      approvalId,
    });
    expect(JSON.stringify(submitted)).not.toContain(nativeSessionId);
    expect(JSON.stringify(submitted)).not.toContain("do the work");

    let info = await service.info(session.sessionId);
    expect(info).toMatchObject({
      status: "running",
      currentTaskId: submitted.taskId,
      taskCount: 1,
    });
    expect(info.currentTask?.taskId).toBe(submitted.taskId);

    for (const status of ["queued", "running", "awaiting_approval", "cancelling"] as const) {
      taskManager.setStatus(submitted.taskId, status);
      info = await service.info(session.sessionId);
      expect(info.status).toBe("running");
      await expectBridgeCode(
        () => service.prompt(session.sessionId, { prompt: "second" }),
        "SESSION_BUSY",
      );
    }

    taskManager.setStatus(submitted.taskId, "succeeded");
    info = await service.info(session.sessionId);
    expect(info).toMatchObject({ status: "active", lastTaskStatus: "succeeded", taskCount: 1 });
    expect(info).not.toHaveProperty("currentTask");

    const next = await service.prompt(session.sessionId, { prompt: "next" });
    expect(next.taskId).not.toBe(submitted.taskId);
    expect(taskManager.submitted[1]?.nativeSessionId).toBe(nativeSessionId);
    expect(taskManager.submitted[1]?.mode).toBe("plan");
  });

  it("clears every terminal task status and becomes active", async () => {
    const { service, taskManager } = await fixture();
    const terminalStatuses = [
      "succeeded",
      "failed",
      "cancelled",
      "timed_out",
      "interrupted",
    ] as const;

    const session = await service.create({ workspaceId: "test" });
    for (const terminal of terminalStatuses) {
      const task = await service.prompt(session.sessionId, { prompt: `run ${terminal}` });
      taskManager.setStatus(task.taskId, terminal);
      const info = await service.info(session.sessionId);
      expect(info.status).toBe("active");
      expect(info.lastTaskStatus).toBe(terminal);
      expect(info.currentTask).toBeUndefined();
    }
  });

  it("leaves the session active when submit requires approval", async () => {
    const { service, taskManager } = await fixture();
    const session = await service.create({ workspaceId: "test" });

    taskManager.submitError = new BridgeError("Approval required.", {
      code: "APPROVAL_REQUIRED",
      details: {
        approvalId: "apr_00000000-0000-4000-8000-000000000000",
        paramsHash: "a".repeat(64),
      },
    });
    await expectBridgeCode(
      () => service.prompt(session.sessionId, { prompt: "dangerous work" }),
      "APPROVAL_REQUIRED",
    );

    const info = await service.info(session.sessionId);
    expect(info.status).toBe("active");
    expect(info.currentTask).toBeUndefined();
    expect(info.lastTaskStatus).toBeUndefined();

    taskManager.submitError = undefined;
    const task = await service.prompt(session.sessionId, {
      prompt: "dangerous work",
      approvalId: "apr_00000000-0000-4000-8000-000000000000",
    });
    expect(task.status).toBe("queued");
    expect((await service.info(session.sessionId)).status).toBe("running");
  });

  it("rejects empty prompts and prompts for closed or unknown sessions", async () => {
    const { service } = await fixture();
    const session = await service.create({ workspaceId: "test" });

    await expectBridgeCode(
      () => service.prompt(session.sessionId, { prompt: "   " }),
      "SESSION_INVALID",
    );
    await expectBridgeCode(
      () => service.prompt("../evil", { prompt: "hello" }),
      "SESSION_NOT_FOUND",
    );
    await expectBridgeCode(
      () => service.prompt("ags_00000000-0000-4000-8000-00000000dead", { prompt: "hello" }),
      "SESSION_NOT_FOUND",
    );

    await service.close(session.sessionId);
    await expectBridgeCode(
      () => service.prompt(session.sessionId, { prompt: "hello" }),
      "SESSION_CLOSED",
    );
  });

  it("serializes concurrent prompts so only one task is submitted", async () => {
    const { service, taskManager } = await fixture();
    const session = await service.create({ workspaceId: "test" });

    const results = await Promise.allSettled([
      service.prompt(session.sessionId, { prompt: "first" }),
      service.prompt(session.sessionId, { prompt: "second" }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toBeDefined();
    if (rejected?.status === "rejected") {
      expect(rejected.reason).toBeInstanceOf(BridgeError);
      expect((rejected.reason as BridgeError).code).toBe("SESSION_BUSY");
    }
    expect(taskManager.submitted).toHaveLength(1);
  });
});

describe("SessionService messages", () => {
  function addMessage(
    manager: FakeTaskManager,
    sessionId: string,
    index: number,
    createdAt: string,
    overrides: Partial<SessionTaskSnapshot> = {},
  ): SessionTaskSnapshot {
    const task = {
      taskId: taskIdFor(index),
      taskType: "agent",
      agentId: "mock",
      workspaceId: "test",
      sessionId,
      mode: "plan",
      status: "succeeded",
      createdAt,
      output: `output ${index}`,
      outputTruncated: false,
      toolsUsed: ["read"],
      error: undefined,
      prompt: "must-not-leak",
      nativeSessionId: "ses_should-not-leak",
      ...overrides,
    } as unknown as SessionTaskSnapshot;
    manager.addTask(task);
    return task;
  }

  it("returns oldest-first paginated task summaries without prompts", async () => {
    const { service, taskManager } = await fixture();
    const session = await service.create({ workspaceId: "test" });
    addMessage(taskManager, session.sessionId, 1, "2026-01-01T00:00:01.000Z");
    addMessage(taskManager, session.sessionId, 2, "2026-01-01T00:00:02.000Z");
    addMessage(taskManager, session.sessionId, 3, "2026-01-01T00:00:03.000Z", {
      status: "failed",
      output: "",
      outputTruncated: true,
      toolsUsed: [],
      error: { code: "AGENT_FAILED", message: "failed in C:\\Users\\tester\\secret" },
    });
    addMessage(
      taskManager,
      "ags_00000000-0000-4000-8000-000000000099",
      9,
      "2026-01-01T00:00:04.000Z",
    );

    const first = await service.messages(session.sessionId, { limit: 2 });
    expect(first.messages.map((message) => message.taskId)).toEqual([taskIdFor(1), taskIdFor(2)]);
    expect(first.nextCursor).toBeDefined();
    expect(first.messages[0]).toMatchObject({
      status: "succeeded",
      output: "output 1",
      outputTruncated: false,
      toolsUsed: ["read"],
    });
    expect(JSON.stringify(first)).not.toContain("must-not-leak");
    expect(JSON.stringify(first)).not.toContain("ses_should-not-leak");

    const second = await service.messages(session.sessionId, {
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.messages.map((message) => message.taskId)).toEqual([taskIdFor(3)]);
    expect(second.nextCursor).toBeUndefined();
    expect(second.messages[0]).toMatchObject({
      status: "failed",
      outputTruncated: true,
      toolsUsed: [],
      error: { code: "AGENT_FAILED", message: "Task failed." },
    });
    expect(JSON.stringify(second)).not.toContain("C:\\Users");

    const info = await service.info(session.sessionId);
    expect(info.taskCount).toBe(3);
    expect(JSON.stringify(info)).not.toContain("must-not-leak");

    await service.close(session.sessionId);
    expect((await service.messages(session.sessionId)).messages).toHaveLength(3);
  });

  it("validates pagination inputs", async () => {
    const { service } = await fixture();
    const session = await service.create({ workspaceId: "test" });

    await expectBridgeCode(
      () => service.messages(session.sessionId, { limit: 0 }),
      "SESSION_INVALID",
    );
    await expectBridgeCode(
      () => service.messages(session.sessionId, { limit: 101 }),
      "SESSION_INVALID",
    );
    await expectBridgeCode(
      () => service.messages(session.sessionId, { limit: 1.5 }),
      "SESSION_INVALID",
    );
    await expectBridgeCode(
      () => service.messages(session.sessionId, { cursor: "not a cursor!" }),
      "SESSION_INVALID",
    );
    await expectBridgeCode(
      () => service.messages(session.sessionId, { cursor: "bm90LWEtY3Vyc29y" }),
      "SESSION_INVALID",
    );
    await expectBridgeCode(() => service.messages("../evil"), "SESSION_NOT_FOUND");
  });
});

describe("SessionService close and recovery", () => {
  it("closes active sessions but refuses to close a busy one", async () => {
    const { service, taskManager } = await fixture();
    const session = await service.create({ workspaceId: "test" });

    const task = await service.prompt(session.sessionId, { prompt: "long task" });
    await expectBridgeCode(() => service.close(session.sessionId), "SESSION_BUSY");

    taskManager.setStatus(task.taskId, "succeeded");
    const closed = await service.close(session.sessionId);
    expect(closed.status).toBe("closed");
    expect((await service.close(session.sessionId)).status).toBe("closed");
    expect((await service.info(session.sessionId)).lastTaskStatus).toBe("succeeded");
    await expectBridgeCode(() => service.close("../evil"), "SESSION_NOT_FOUND");
  });

  it("reloads persisted sessions and preserves the native id", async () => {
    const { dataDir, taskManager, makeService } = await fixture();
    const first = makeService();
    const session = await first.create({ workspaceId: "test" });
    const nativeSessionId = persistedNativeId(dataDir, session.sessionId);
    const task = await first.prompt(session.sessionId, { prompt: "persisted work" });

    const second = makeService();
    await second.initialize();
    const running = await second.info(session.sessionId);
    expect(running).toMatchObject({ status: "running", currentTaskId: task.taskId });
    expect(JSON.stringify(running)).not.toContain(nativeSessionId);
    expect(JSON.stringify(await second.list())).not.toContain(nativeSessionId);

    taskManager.setStatus(task.taskId, "succeeded");
    const third = makeService();
    await third.initialize();
    const finished = await third.info(session.sessionId);
    expect(finished).toMatchObject({
      status: "active",
      lastTaskStatus: "succeeded",
      taskCount: 1,
    });
    expect(finished.currentTask).toBeUndefined();

    const next = await third.prompt(session.sessionId, { prompt: "continue" });
    expect(next.taskId).not.toBe(task.taskId);
    expect(taskManager.submitted[1]?.nativeSessionId).toBe(nativeSessionId);
  });

  it("marks a task missing from the task manager as interrupted and stays usable", async () => {
    const { dataDir, taskManager, makeService } = await fixture();
    const first = makeService();
    const session = await first.create({ workspaceId: "test" });
    const task = await first.prompt(session.sessionId, { prompt: "lost work" });
    taskManager.remove(task.taskId);

    const second = makeService();
    await second.initialize();
    const info = await second.info(session.sessionId);
    expect(info).toMatchObject({ status: "active", lastTaskStatus: "interrupted", taskCount: 0 });
    expect(info.currentTask).toBeUndefined();
    expect(taskManager.submitted).toHaveLength(1);

    const next = await second.prompt(session.sessionId, { prompt: "new work" });
    expect(next.status).toBe("queued");
    expect(taskManager.submitted).toHaveLength(2);
    expect(persistedNativeId(dataDir, session.sessionId)).toMatch(/^ses_/);
  });

  it("marks a task reported as interrupted by the task manager as interrupted", async () => {
    const { taskManager, makeService } = await fixture();
    const first = makeService();
    const session = await first.create({ workspaceId: "test" });
    const task = await first.prompt(session.sessionId, { prompt: "crash work" });
    taskManager.setStatus(task.taskId, "interrupted");

    const second = makeService();
    await second.initialize();
    const info = await second.info(session.sessionId);
    expect(info.status).toBe("active");
    expect(info.lastTaskStatus).toBe("interrupted");
    expect(info.currentTask).toBeUndefined();
  });

  it("reports recovery_failed when the task manager cannot be read and recovers later", async () => {
    const { service, taskManager } = await fixture();
    const session = await service.create({ workspaceId: "test" });
    const task = await service.prompt(session.sessionId, { prompt: "stuck work" });

    taskManager.statusError = new BridgeError("Task store unavailable.", {
      code: "TASK_STORE_ERROR",
    });
    const failed = await service.info(session.sessionId);
    expect(failed.status).toBe("recovery_failed");
    await expectBridgeCode(
      () => service.prompt(session.sessionId, { prompt: "retry" }),
      "SESSION_RECOVERY_FAILED",
    );
    await expectBridgeCode(() => service.close(session.sessionId), "SESSION_RECOVERY_FAILED");

    taskManager.statusError = undefined;
    taskManager.setStatus(task.taskId, "running");
    const recovered = await service.info(session.sessionId);
    expect(recovered.status).toBe("running");
    expect(recovered.currentTaskId).toBe(task.taskId);
  });

  it("skips corrupt records on reload without deleting them", async () => {
    const { dataDir, makeService } = await fixture();
    const first = makeService();
    const session = await first.create({ workspaceId: "test" });

    const sessionsDir = join(dataDir, "sessions");
    const corruptId = "ags_00000000-0000-4000-8000-000000000099";
    const corruptPath = join(sessionsDir, `${corruptId}.json`);
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(corruptPath, "{broken", "utf8");
    const unrelatedPath = join(sessionsDir, "notes.txt");
    writeFileSync(unrelatedPath, "keep me", "utf8");

    const messages: string[] = [];
    const second = makeService({
      logger: createLogger({
        level: "debug",
        sink: { write: (chunk: string) => messages.push(chunk) },
      }),
    });
    await second.initialize();

    const sessions = await second.list();
    expect(sessions.map((entry) => entry.sessionId)).toEqual([session.sessionId]);
    expect(messages.join("")).toContain("session record skipped");
    expect(readFileSync(corruptPath, "utf8")).toBe("{broken");
    expect(readFileSync(unrelatedPath, "utf8")).toBe("keep me");
  });
});
