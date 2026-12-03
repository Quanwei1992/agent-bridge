import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeError, isErrnoError } from "../../src/shared/errors.js";
import {
  FileTaskStore,
  InMemoryTaskStore,
  MAX_TASK_LOG_TEXT_BYTES,
  type TaskLogEntry,
  type TaskMeta,
} from "../../src/tasks/index.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

function taskId(): string {
  return `task_${randomUUID()}`;
}

function meta(id: string, overrides: Partial<TaskMeta> = {}): TaskMeta {
  return {
    version: 1,
    taskId: id,
    taskType: "agent",
    status: "queued",
    agentId: "mock",
    workspaceId: "test",
    mode: "plan",
    createdAt: "2026-12-03T10:00:00.000Z",
    ...overrides,
  };
}

function event(sequence: number, text: string): TaskLogEntry {
  return {
    sequence,
    timestamp: "2026-12-03T10:00:01.000Z",
    type: "text",
    text,
  };
}

async function makeStore(now?: () => Date): Promise<{
  root: string;
  dataDir: string;
  store: FileTaskStore;
}> {
  const root = await makeTempDirectory("agent-bridge-phase1-task-store-");
  tempDirectories.push(root);
  const dataDir = join(root, "data");
  const store = new FileTaskStore({
    dataDir,
    ...(now === undefined ? {} : { now }),
  });
  store.initialize();
  return { root, dataDir, store };
}

function expectBridgeCode(operation: () => unknown, code: string): void {
  try {
    operation();
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError);
    expect(error).toMatchObject({ code });
    return;
  }
  throw new Error(`expected BridgeError ${code}`);
}

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

describe("FileTaskStore", () => {
  it("creates, reads, updates and lists tasks newest first", async () => {
    const { dataDir, store } = await makeStore();
    const first = meta(taskId(), { createdAt: "2026-12-03T10:00:00.000Z" });
    const second = meta(taskId(), {
      createdAt: "2026-12-03T10:05:00.000Z",
      status: "running",
    });

    store.create(first);
    store.create(second);
    expect(store.read(first.taskId)).toEqual(first);
    expect(store.list().map((item) => item.taskId)).toEqual([second.taskId, first.taskId]);

    const updated = {
      ...first,
      status: "succeeded" as const,
      output: "final answer",
      outputTruncated: false,
      toolsUsed: ["read"],
      finishedAt: "2026-12-03T10:00:05.000Z",
    };
    store.update(updated);
    expect(store.read(first.taskId)).toEqual(updated);

    const metaPath = join(dataDir, "tasks", first.taskId, "meta.json");
    expect(JSON.parse(readFileSync(metaPath, "utf8"))).toEqual(updated);
  });

  it("appends numbered events and pages by sequence", async () => {
    const { store } = await makeStore();
    const task = meta(taskId());
    store.create(task);
    store.appendEvent(task.taskId, event(1, "one"));
    store.appendEvent(task.taskId, event(2, "two"));
    store.appendEvent(task.taskId, event(3, "three"));

    expect(store.lastSequence(task.taskId)).toBe(3);
    expect(store.readEvents(task.taskId).map((item) => item.text)).toEqual(["one", "two", "three"]);
    expect(store.readEvents(task.taskId, { afterSeq: 1 })).toMatchObject([
      { sequence: 2 },
      { sequence: 3 },
    ]);
    expect(store.readEvents(task.taskId, { afterSeq: 1, limit: 1 })).toMatchObject([
      { sequence: 2 },
    ]);

    expectBridgeCode(() => store.readEvents(task.taskId, { afterSeq: -1 }), "INVALID_ARGUMENT");
    expectBridgeCode(() => store.readEvents(task.taskId, { limit: 0 }), "INVALID_ARGUMENT");
  });

  it("bounds event text and keeps meta writes atomic", async () => {
    const { dataDir, store } = await makeStore();
    const task = meta(taskId());
    store.create(task);
    store.appendEvent(task.taskId, event(1, "x".repeat(MAX_TASK_LOG_TEXT_BYTES + 100)));

    const [loaded] = store.readEvents(task.taskId);
    expect(loaded?.text).toBeDefined();
    expect(Buffer.byteLength(loaded?.text ?? "", "utf8")).toBeLessThanOrEqual(
      MAX_TASK_LOG_TEXT_BYTES,
    );

    store.update({ ...task, status: "running" });
    const directory = join(dataDir, "tasks", task.taskId);
    const temporary = readdirSync(directory).filter((name) => name.endsWith(".tmp"));
    expect(temporary).toEqual([]);
    expect(store.read(task.taskId)?.status).toBe("running");
  });

  it("rejects invalid ids and path traversal before touching the filesystem", async () => {
    const { store } = await makeStore();
    expectBridgeCode(() => store.read("../escape"), "INVALID_ARGUMENT");
    expectBridgeCode(() => store.read("task_../../escape"), "INVALID_ARGUMENT");
    expectBridgeCode(() => store.create(meta("task_../../escape")), "INVALID_ARGUMENT");
    expect(store.read(taskId())).toBeUndefined();
  });

  it("rejects a symlinked task directory", async () => {
    const { root, dataDir, store } = await makeStore();
    const outside = join(root, "outside");
    mkdirSync(outside);
    const id = taskId();

    try {
      symlinkSync(outside, join(dataDir, "tasks", id), "junction");
    } catch (error) {
      if (isErrnoError(error, "EPERM") || isErrnoError(error, "EACCES")) return;
      throw error;
    }

    expect(store.list()).toEqual([]);
    expectBridgeCode(() => store.read(id), "TASK_STORE_ERROR");
    expectBridgeCode(() => store.create(meta(id)), "TASK_STORE_ERROR");
  });

  it("rejects prompt-like unknown metadata fields", async () => {
    const { store } = await makeStore();
    const withPrompt = {
      ...meta(taskId()),
      prompt: "do not persist this",
    } as unknown as TaskMeta;

    expectBridgeCode(() => store.create(withPrompt), "INVALID_ARGUMENT");
  });

  it("recovers active tasks as interrupted and appends a recovery event", async () => {
    const now = () => new Date("2026-12-03T12:00:00.000Z");
    const { store } = await makeStore(now);
    const queued = meta(taskId(), { status: "queued" });
    const running = meta(taskId(), {
      status: "running",
      startedAt: "2026-12-03T11:59:00.000Z",
    });
    const awaiting = meta(taskId(), { status: "awaiting_approval" });
    const cancelling = meta(taskId(), {
      status: "cancelling",
      cancelRequested: true,
      startedAt: "2026-12-03T11:58:00.000Z",
    });
    const finished = meta(taskId(), {
      status: "succeeded",
      finishedAt: "2026-12-03T11:00:00.000Z",
    });

    for (const item of [queued, running, awaiting, cancelling, finished]) {
      store.create(item);
    }
    store.appendEvent(running.taskId, event(1, "before restart"));

    const recovered = store.recover();
    expect(recovered).toHaveLength(5);
    expect(recovered.filter((entry) => entry.interrupted)).toHaveLength(4);
    expect(recovered.find((entry) => entry.task.taskId === finished.taskId)).toMatchObject({
      interrupted: false,
      task: { status: "succeeded" },
    });

    for (const item of [queued, running, awaiting, cancelling]) {
      const task = store.read(item.taskId);
      expect(task).toMatchObject({
        status: "interrupted",
        finishedAt: "2026-12-03T12:00:00.000Z",
        error: { code: "TASK_INTERRUPTED" },
      });
      const events = store.readEvents(item.taskId);
      expect(events.at(-1)).toMatchObject({
        type: "lifecycle",
        timestamp: "2026-12-03T12:00:00.000Z",
      });
    }
    expect(store.readEvents(running.taskId).map((entry) => entry.sequence)).toEqual([1, 2]);

    const secondRecovery = store.recover();
    expect(secondRecovery.filter((entry) => entry.interrupted)).toEqual([]);
  });

  it("skips corrupt records during list and reports them on direct reads", async () => {
    const { dataDir, store } = await makeStore();
    const valid = meta(taskId());
    store.create(valid);

    const corruptId = taskId();
    const corruptDirectory = join(dataDir, "tasks", corruptId);
    mkdirSync(corruptDirectory);
    writeFileSync(join(corruptDirectory, "meta.json"), "{not-json", "utf8");

    expect(store.list().map((item) => item.taskId)).toEqual([valid.taskId]);
    expectBridgeCode(() => store.read(corruptId), "TASK_STORE_CORRUPT");
  });

  it("never persists prompt text, absolute paths, pids or native session ids", async () => {
    const { dataDir, store } = await makeStore();
    const task = meta(taskId(), {
      status: "succeeded",
      output: "safe output",
      toolsUsed: ["read"],
      finishedAt: "2026-12-03T10:00:05.000Z",
      sessionId: "ses_example",
    });
    store.create(task);
    store.writeResult(task.taskId, {
      taskId: task.taskId,
      status: "succeeded",
      output: "safe output",
      outputTruncated: false,
      toolsUsed: ["read"],
      durationMs: 5,
    });

    const metaText = readFileSync(join(dataDir, "tasks", task.taskId, "meta.json"), "utf8");
    const resultText = readFileSync(join(dataDir, "tasks", task.taskId, "result.json"), "utf8");
    for (const text of [metaText, resultText]) {
      expect(text).not.toContain("do-not-persist");
      expect(text).not.toContain(dataDir);
      expect(text).not.toContain("nativeSessionId");
      expect(text).not.toContain('"pid"');
      expect(text).not.toContain('"prompt"');
    }
  });

  it("writes and reads an optional result", async () => {
    const { store } = await makeStore();
    const task = meta(taskId(), { status: "succeeded" });
    store.create(task);

    const result = {
      taskId: task.taskId,
      status: "succeeded" as const,
      output: "answer",
      outputTruncated: false,
      toolsUsed: ["read"],
      durationMs: 10,
    };
    store.writeResult(task.taskId, result);
    expect(store.readResult(task.taskId)).toEqual(result);
    expect(store.readResult(meta(taskId()).taskId)).toBeUndefined();
  });
});

describe("InMemoryTaskStore", () => {
  it("implements the same task, event and recovery contract", () => {
    const store = new InMemoryTaskStore({
      now: () => new Date("2026-12-03T12:00:00.000Z"),
    });
    const task = meta(taskId(), { status: "running", startedAt: "2026-12-03T11:59:00.000Z" });
    store.create(task);
    store.appendEvent(task.taskId, event(1, "one"));

    expect(store.read(task.taskId)).toEqual(task);
    expect(store.readEvents(task.taskId, { afterSeq: 1 })).toEqual([]);

    const [entry] = store.recover();
    expect(entry).toMatchObject({
      interrupted: true,
      task: {
        taskId: task.taskId,
        status: "interrupted",
        finishedAt: "2026-12-03T12:00:00.000Z",
      },
    });
    expect(store.readEvents(task.taskId).map((item) => item.sequence)).toEqual([1, 2]);
  });
});
