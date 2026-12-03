import { createHash, randomUUID } from "node:crypto";
import type { ApprovalService } from "../approval/service.js";
import { permissionFor } from "../core/workspace/permissions.js";
import type { WorkspaceManager } from "../core/workspace/workspace-manager.js";
import { BridgeError, errorKind } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { FileTaskStore } from "../tasks/store.js";
import {
  ACTIVE_TASK_STATUSES,
  DEFAULT_TASK_LOG_LIMIT,
  MAX_TASK_LOG_LIMIT,
  MAX_TASK_LOG_TEXT_BYTES,
  TASK_IDEMPOTENCY_KEY_PATTERN,
  TASK_STATUSES,
  TASK_TYPES,
  type TaskError,
  type TaskListOptions,
  type TaskListPage,
  type TaskLogEntry,
  type TaskLogQuery,
  type TaskLogStream,
  type TaskLogType,
  type TaskMeta,
  type TaskResult,
  type TaskStatus,
  type TaskStore,
  type TaskType,
} from "../tasks/store-types.js";
import type { AgentRegistry } from "./registry.js";
import type { AgentMode, AgentRunEvent, AgentTaskSnapshot } from "./types.js";

const DEFAULT_MAX_TASKS = 100;
const DEFAULT_RETENTION_MS = 60 * 60 * 1000;
const SHUTDOWN_WAIT_MS = 5_000;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const MAX_MEMORY_EVENTS = 5_000;
const SAFE_TASK_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

const ACTIVE_STATUS_SET: ReadonlySet<TaskStatus> = new Set(ACTIVE_TASK_STATUSES);

interface TaskRecord {
  readonly taskId: string;
  readonly taskType: TaskType;
  readonly agentId: string;
  readonly workspaceId: string;
  readonly mode: AgentMode;
  readonly createdAt: string;
  readonly controller: AbortController;
  status: TaskStatus;
  queuedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  output: string;
  outputTruncated: boolean;
  toolsUsed: string[];
  cancelRequested: boolean;
  error?: TaskError;
  exitCode?: number;
  sessionId?: string;
  commandId?: string;
  /** Adapter handoff only; never persisted or exposed. */
  nativeSessionId?: string;
  /** Adapter handoff only; never persisted or exposed. */
  title?: string;
  idempotencyKey?: string;
  requestHash?: string;
  prompt: string;
  promise?: Promise<void>;
  events: TaskLogEntry[];
  nextSequence: number;
}

export interface SubmitAgentTaskInput {
  readonly workspaceId: string;
  readonly agentId: string;
  readonly prompt: string;
  readonly mode?: AgentMode;
  readonly approvalId?: string;
  readonly idempotencyKey?: string;
  /** Opaque local session id; persisted instead of any native agent session id. */
  readonly sessionId?: string;
  /** Adapter handoff value; deliberately never persisted, logged or exposed. */
  readonly nativeSessionId?: string;
  /** Adapter handoff value; deliberately never persisted, logged or exposed. */
  readonly title?: string;
  /** Reserved for the command slice; TaskManager currently accepts agent only. */
  readonly commandId?: string;
}

export interface TaskManagerOptions {
  readonly workspaceManager: WorkspaceManager;
  readonly registry: AgentRegistry;
  readonly logger?: Logger;
  readonly maxConcurrent: number;
  readonly maxOutputBytes: number;
  readonly approvalService?: ApprovalService;
  readonly approvalsEnabled?: boolean;
  readonly maxTasks?: number;
  readonly retentionMs?: number;
  readonly now?: () => number;
  /** Optional durable store. Without one, task history remains in memory. */
  readonly store?: TaskStore;
  /** Convenience for callers that only have the data directory. */
  readonly dataDir?: string;
}

function capUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes <= maxBytes) return { text: value, truncated: false };
  return {
    text: Buffer.from(value, "utf8").subarray(0, maxBytes).toString("utf8"),
    truncated: true,
  };
}

function sanitizeTaskError(message: string): string {
  const trimmed = message.trim();
  if (trimmed.length === 0) return "Agent task failed.";
  if (/[A-Za-z]:[\\/]/.test(trimmed) || /\\\\/.test(trimmed) || /(^|[\s"'(=])\//.test(trimmed)) {
    return "Agent task failed.";
  }
  return trimmed.length > 500 ? `${trimmed.slice(0, 497)}...` : trimmed;
}

function safeErrorCode(code: string): string {
  return /^[A-Za-z0-9._-]{1,100}$/.test(code) ? code : "AGENT_FAILED";
}

function safeToolName(name: string): string | undefined {
  return /^[A-Za-z0-9._-]{1,64}$/.test(name) ? name : undefined;
}

function safeToolNames(names: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (result.length >= 50) break;
    const safe = safeToolName(name);
    if (safe === undefined || seen.has(safe)) continue;
    seen.add(safe);
    result.push(safe);
  }
  return result;
}

function isTerminalStatus(status: TaskStatus): boolean {
  return !ACTIVE_STATUS_SET.has(status);
}

/** Stable request fingerprint; only the hash is persisted, never the prompt. */
function hashRequest(input: {
  workspaceId: string;
  agentId: string;
  mode: AgentMode;
  prompt: string;
  sessionId?: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "agent",
        input.workspaceId,
        input.agentId,
        input.mode,
        input.sessionId ?? "",
        input.prompt,
      ]),
      "utf8",
    )
    .digest("hex");
}

function validateIdempotencyKey(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!TASK_IDEMPOTENCY_KEY_PATTERN.test(value)) {
    throw new BridgeError("Idempotency key is invalid.", { code: "INVALID_ARGUMENT" });
  }
  return value;
}

function validateOptionalLabel(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (!SAFE_TASK_LABEL_PATTERN.test(value)) {
    throw new BridgeError(`${field} is invalid.`, { code: "INVALID_ARGUMENT" });
  }
  return value;
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ version: 1, offset }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): number {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (typeof value !== "object" || value === null) throw new Error("invalid cursor");
    const record = value as { version?: unknown; offset?: unknown };
    if (
      record.version !== 1 ||
      typeof record.offset !== "number" ||
      !Number.isInteger(record.offset) ||
      record.offset < 0
    ) {
      throw new Error("invalid cursor");
    }
    return record.offset;
  } catch {
    throw new BridgeError("Task cursor is invalid.", { code: "TASK_CURSOR_INVALID" });
  }
}

function validateListLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw new BridgeError(`Task list limit must be between 1 and ${MAX_LIST_LIMIT}.`, {
      code: "INVALID_ARGUMENT",
    });
  }
  return limit;
}

function validateLogQuery(query: TaskLogQuery | undefined): {
  afterSeq: number;
  limit: number;
} {
  const afterSeq = query?.afterSeq ?? 0;
  if (!Number.isInteger(afterSeq) || afterSeq < 0) {
    throw new BridgeError("Task log afterSeq must be a non-negative integer.", {
      code: "INVALID_ARGUMENT",
    });
  }

  const limit = query?.limit ?? DEFAULT_TASK_LOG_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TASK_LOG_LIMIT) {
    throw new BridgeError(`Task log limit must be between 1 and ${MAX_TASK_LOG_LIMIT}.`, {
      code: "INVALID_ARGUMENT",
    });
  }

  return { afterSeq, limit };
}

/**
 * Task manager with an optional durable store.
 *
 * All task history is kept in memory for fast status/list calls. When a store
 * is supplied, metadata, bounded events and terminal results are also written
 * to disk. Prompt text stays in memory only until execution starts and is never
 * persisted, logged or exposed in a snapshot. Recovery marks unfinished tasks
 * as interrupted and never retries side effects automatically.
 */
export class TaskManager {
  private readonly workspaceManager: WorkspaceManager;
  private readonly registry: AgentRegistry;
  private readonly logger?: Logger;
  private readonly maxConcurrent: number;
  private readonly maxOutputBytes: number;
  private readonly maxEventBytes: number;
  private readonly approvalService?: ApprovalService;
  private readonly approvalsEnabled: boolean;
  private readonly maxTasks: number;
  private readonly retentionMs: number;
  private readonly now: () => number;
  private readonly store?: TaskStore;
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly queue: TaskRecord[] = [];
  private readonly idempotency = new Map<string, { taskId: string; requestHash: string }>();
  private running = 0;
  private closed = false;
  private initialized = false;
  private initializePromise?: Promise<void>;
  private shutdownPromise?: Promise<void>;

  constructor(options: TaskManagerOptions) {
    this.workspaceManager = options.workspaceManager;
    this.registry = options.registry;
    this.logger = options.logger;
    this.maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent));
    this.maxOutputBytes = Math.max(1, Math.floor(options.maxOutputBytes));
    this.maxEventBytes = Math.max(1, Math.min(this.maxOutputBytes, MAX_TASK_LOG_TEXT_BYTES));
    this.approvalService = options.approvalService;
    this.approvalsEnabled = options.approvalsEnabled ?? false;
    this.maxTasks = Math.max(1, Math.floor(options.maxTasks ?? DEFAULT_MAX_TASKS));
    this.retentionMs = Math.max(0, options.retentionMs ?? DEFAULT_RETENTION_MS);
    this.now = options.now ?? (() => Date.now());
    this.store =
      options.store ??
      (options.dataDir === undefined
        ? undefined
        : new FileTaskStore({
            dataDir: options.dataDir,
            ...(options.logger === undefined ? {} : { logger: options.logger }),
          }));
  }

  /**
   * Loads and recovers persisted tasks. Safe to call more than once; without a
   * store it is a no-op. A failed load may be retried.
   */
  initialize(): Promise<void> {
    if (this.initialized) return Promise.resolve();
    if (this.initializePromise !== undefined) return this.initializePromise;

    const promise = this.loadPersistedTasks().catch((error: unknown) => {
      this.initializePromise = undefined;
      throw error;
    });
    this.initializePromise = promise;
    return promise;
  }

  async submit(input: SubmitAgentTaskInput): Promise<AgentTaskSnapshot> {
    if (this.closed) {
      throw new BridgeError("The bridge is shutting down.", { code: "AGENT_SHUTDOWN" });
    }

    const idempotencyKey = validateIdempotencyKey(input.idempotencyKey);
    const sessionId = validateOptionalLabel(input.sessionId, "Task sessionId");
    const commandId = validateOptionalLabel(input.commandId, "Task commandId");

    const existingEntry =
      idempotencyKey === undefined ? undefined : this.idempotency.get(idempotencyKey);
    const existingRecord =
      existingEntry === undefined ? undefined : this.tasks.get(existingEntry.taskId);

    let mode = input.mode;
    if (mode === undefined) {
      mode =
        existingRecord === undefined
          ? this.registry.get(input.agentId).descriptor.mode
          : existingRecord.mode;
    }

    const requestHash = hashRequest({
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      mode,
      prompt: input.prompt,
      ...(sessionId === undefined ? {} : { sessionId }),
    });

    if (existingEntry !== undefined) {
      if (existingEntry.requestHash !== requestHash) {
        throw new BridgeError("Idempotency key was already used for a different request.", {
          code: "IDEMPOTENCY_CONFLICT",
        });
      }
      if (existingRecord !== undefined) return this.snapshot(existingRecord);
      if (idempotencyKey !== undefined) this.idempotency.delete(idempotencyKey);
    }

    const { adapter } = this.registry.get(input.agentId);
    const workspace = await this.workspaceManager.require(input.workspaceId);
    const policy = permissionFor(workspace, "agent", mode);

    if (policy === "deny") {
      throw new BridgeError(`Workspace "${workspace.id}" denies agent.${mode}.`, {
        code: "PERMISSION_DENIED",
      });
    }
    if (policy === "approval") {
      await this.requireAgentApproval({
        workspaceId: workspace.id,
        agentId: adapter.id,
        mode,
        prompt: input.prompt,
        ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
      });
    }

    this.prune();
    while (this.tasks.size >= this.maxTasks) {
      const removable = this.findRemovableTask();
      if (removable === undefined) {
        throw new BridgeError("The task limit has been reached.", { code: "AGENT_BUSY" });
      }
      this.removeRecord(removable.taskId);
    }

    const createdAt = new Date(this.now()).toISOString();
    const record: TaskRecord = {
      taskId: `task_${randomUUID()}`,
      taskType: "agent",
      agentId: adapter.id,
      workspaceId: workspace.id,
      mode,
      createdAt,
      controller: new AbortController(),
      status: "queued",
      output: "",
      outputTruncated: false,
      toolsUsed: [],
      cancelRequested: false,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(commandId === undefined ? {} : { commandId }),
      ...(input.nativeSessionId === undefined ? {} : { nativeSessionId: input.nativeSessionId }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey, requestHash }),
      prompt: input.prompt,
      events: [],
      nextSequence: 1,
    };

    this.tasks.set(record.taskId, record);
    if (idempotencyKey !== undefined) {
      this.idempotency.set(idempotencyKey, { taskId: record.taskId, requestHash });
    }

    const shouldStart = this.queue.length === 0 && this.running < this.maxConcurrent;
    if (shouldStart) {
      this.begin(record, true);
    } else {
      record.status = "queued";
      record.queuedAt = createdAt;
      this.queue.push(record);
      this.persistCreate(record);
      this.appendLog(record, "lifecycle", "Task created.");
      this.appendLog(record, "lifecycle", "Task queued.");
    }

    this.logger?.info("agent task submitted", {
      taskId: record.taskId,
      workspaceId: record.workspaceId,
      agentId: record.agentId,
      promptChars: input.prompt.length,
      queued: record.status === "queued",
    });

    return this.snapshot(record);
  }

  status(taskId: string): AgentTaskSnapshot {
    this.prune();
    return this.snapshot(this.requireTask(taskId));
  }

  cancel(taskId: string): AgentTaskSnapshot {
    const record = this.requireTask(taskId);

    if (isTerminalStatus(record.status) || record.status === "cancelling") {
      return this.snapshot(record);
    }

    if (record.status === "queued" || record.status === "awaiting_approval") {
      this.removeFromQueue(record);
      this.finishQueuedCancellation(record, "Task cancelled before start.");
      this.logger?.info("agent task cancelled", { taskId });
      return this.snapshot(record);
    }

    record.status = "cancelling";
    record.cancelRequested = true;
    record.controller.abort();
    this.persistUpdate(record, "cancel");
    this.appendLog(record, "lifecycle", "Cancellation requested.");
    this.logger?.info("agent task cancellation requested", { taskId });
    return this.snapshot(record);
  }

  list(): AgentTaskSnapshot[] {
    this.prune();
    return this.sortedRecords().map((record) => this.snapshot(record));
  }

  listPage(options: TaskListOptions = {}): TaskListPage {
    this.prune();

    if (options.status !== undefined && !TASK_STATUSES.includes(options.status)) {
      throw new BridgeError("Task status filter is invalid.", { code: "INVALID_ARGUMENT" });
    }
    if (options.taskType !== undefined && !TASK_TYPES.includes(options.taskType)) {
      throw new BridgeError("Task type filter is invalid.", { code: "INVALID_ARGUMENT" });
    }

    const limit = validateListLimit(options.limit);
    const offset = options.cursor === undefined ? 0 : decodeCursor(options.cursor);
    const filtered = this.sortedRecords().filter((record) => {
      if (options.workspaceId !== undefined && record.workspaceId !== options.workspaceId) {
        return false;
      }
      if (options.status !== undefined && record.status !== options.status) return false;
      if (options.taskType !== undefined && record.taskType !== options.taskType) return false;
      return true;
    });

    const records = filtered.slice(offset, offset + limit);
    const nextOffset = offset + records.length;
    const page: TaskListPage = {
      tasks: records.map((record) => this.snapshot(record)),
      ...(nextOffset >= filtered.length ? {} : { nextCursor: encodeCursor(nextOffset) }),
    };
    return page;
  }

  logs(taskId: string, query: TaskLogQuery = {}): TaskLogEntry[] {
    const record = this.requireTask(taskId);
    const { afterSeq, limit } = validateLogQuery(query);
    const merged = new Map<number, TaskLogEntry>();

    if (this.store !== undefined) {
      try {
        for (const entry of this.store.readEvents(taskId, { afterSeq, limit })) {
          merged.set(entry.sequence, entry);
        }
      } catch (error) {
        this.logStoreFailure(taskId, "read-events", error);
      }
    }

    for (const entry of record.events) {
      if (!merged.has(entry.sequence)) merged.set(entry.sequence, entry);
    }

    return [...merged.values()]
      .filter((entry) => entry.sequence > afterSeq)
      .sort((left, right) => left.sequence - right.sequence)
      .slice(0, limit)
      .map((entry) => ({ ...entry }));
  }

  result(taskId: string): TaskResult {
    return this.resultFromRecord(this.requireTask(taskId));
  }

  /** Agent prompts are not persisted, so an agent task cannot be retried. */
  async retry(taskId: string): Promise<AgentTaskSnapshot> {
    const record = this.requireTask(taskId);
    if (record.taskType === "agent") {
      throw new BridgeError("Agent task prompts are not stored; submit a new task instead.", {
        code: "TASK_NOT_RETRYABLE",
      });
    }
    throw new BridgeError("Command task retry is not implemented.", {
      code: "TASK_NOT_RETRYABLE",
    });
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise !== undefined) return this.shutdownPromise;

    this.closed = true;
    const pending: Promise<void>[] = [];

    for (const record of [...this.tasks.values()]) {
      if (record.status === "queued" || record.status === "awaiting_approval") {
        this.removeFromQueue(record);
        this.finishQueuedCancellation(record, "Task cancelled during shutdown.");
        continue;
      }

      if (record.status !== "running" && record.status !== "cancelling") continue;

      record.cancelRequested = true;
      record.status = "cancelling";
      record.controller.abort();
      this.persistUpdate(record, "shutdown");
      this.appendLog(record, "lifecycle", "Server shutdown cancellation requested.");
      if (record.promise !== undefined) pending.push(record.promise);
    }

    this.queue.length = 0;

    this.shutdownPromise = (async () => {
      if (pending.length === 0) return;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, SHUTDOWN_WAIT_MS);
          timer.unref();
        }),
      ]);
    })();

    return this.shutdownPromise;
  }

  private async loadPersistedTasks(): Promise<void> {
    const store = this.store;
    if (store === undefined) {
      this.initialized = true;
      return;
    }

    store.initialize();
    const entries = store.recover();
    let interrupted = 0;

    for (const entry of entries) {
      const meta = entry.task;
      if (this.tasks.has(meta.taskId)) continue;

      const record = this.recordFromMeta(meta);
      this.tasks.set(meta.taskId, record);

      if (meta.idempotencyKey !== undefined && meta.requestHash !== undefined) {
        if (!this.idempotency.has(meta.idempotencyKey)) {
          this.idempotency.set(meta.idempotencyKey, {
            taskId: meta.taskId,
            requestHash: meta.requestHash,
          });
        }
      }

      if (entry.interrupted) interrupted += 1;
    }

    this.initialized = true;
    this.logger?.info("task store initialized", {
      tasks: this.tasks.size,
      interrupted,
    });
  }

  private recordFromMeta(meta: TaskMeta): TaskRecord {
    return {
      taskId: meta.taskId,
      taskType: meta.taskType,
      agentId: meta.agentId,
      workspaceId: meta.workspaceId,
      mode: meta.mode ?? "plan",
      createdAt: meta.createdAt,
      controller: new AbortController(),
      status: meta.status,
      ...(meta.queuedAt === undefined ? {} : { queuedAt: meta.queuedAt }),
      ...(meta.startedAt === undefined ? {} : { startedAt: meta.startedAt }),
      ...(meta.finishedAt === undefined ? {} : { finishedAt: meta.finishedAt }),
      ...(meta.durationMs === undefined ? {} : { durationMs: meta.durationMs }),
      output: meta.output ?? "",
      outputTruncated: meta.outputTruncated ?? false,
      toolsUsed: [...(meta.toolsUsed ?? [])],
      cancelRequested: meta.cancelRequested ?? false,
      ...(meta.error === undefined ? {} : { error: meta.error }),
      ...(meta.exitCode === undefined ? {} : { exitCode: meta.exitCode }),
      ...(meta.sessionId === undefined ? {} : { sessionId: meta.sessionId }),
      ...(meta.commandId === undefined ? {} : { commandId: meta.commandId }),
      ...(meta.idempotencyKey === undefined ? {} : { idempotencyKey: meta.idempotencyKey }),
      ...(meta.requestHash === undefined ? {} : { requestHash: meta.requestHash }),
      prompt: "",
      events: [],
      nextSequence: 1,
    };
  }

  /** Persists the initial record and starts it immediately. */
  private begin(record: TaskRecord, create: boolean): void {
    record.status = "running";
    record.startedAt = new Date(this.now()).toISOString();
    this.running += 1;

    if (create) {
      this.persistCreate(record);
      this.appendLog(record, "lifecycle", "Task created.");
    } else {
      this.persistUpdate(record, "start");
    }
    this.appendLog(record, "lifecycle", "Task started.");
    record.promise = this.run(record);
  }

  private startQueued(): void {
    while (!this.closed && this.running < this.maxConcurrent && this.queue.length > 0) {
      const record = this.queue.shift();
      if (record === undefined) break;
      if (record.status !== "queued") continue;
      this.begin(record, false);
    }
  }

  private async run(record: TaskRecord): Promise<void> {
    try {
      const workspace = await this.workspaceManager.require(record.workspaceId);
      if (record.controller.signal.aborted) {
        this.finishCancelled(record);
        return;
      }
      const { adapter } = this.registry.get(record.agentId);
      const result = await adapter.run({
        workspaceId: record.workspaceId,
        workspaceRoot: workspace.root,
        prompt: record.prompt,
        mode: record.mode,
        ...(record.nativeSessionId === undefined
          ? {}
          : { nativeSessionId: record.nativeSessionId }),
        ...(record.title === undefined ? {} : { title: record.title }),
        signal: record.controller.signal,
        onEvent: (event) => this.onEvent(record, event),
      });

      if (record.cancelRequested || record.status === "cancelling") {
        this.finishCancelled(record);
      } else {
        this.finishSucceeded(record, result);
      }
    } catch (error) {
      if (
        record.cancelRequested ||
        record.status === "cancelling" ||
        (error instanceof BridgeError && error.code === "AGENT_CANCELLED")
      ) {
        this.finishCancelled(record);
      } else if (error instanceof BridgeError) {
        const status: TaskStatus = error.code === "AGENT_TIMEOUT" ? "timed_out" : "failed";
        this.finishFailed(record, status, error.code, sanitizeTaskError(error.message));
      } else {
        this.finishFailed(record, "failed", "AGENT_FAILED", "Agent task failed.");
        this.logger?.error("agent task failed unexpectedly", {
          taskId: record.taskId,
          error: errorKind(error),
        });
      }
    } finally {
      record.prompt = "";
      this.running = Math.max(0, this.running - 1);
      this.startQueued();
    }
  }

  private finishSucceeded(
    record: TaskRecord,
    result: { text: string; toolsUsed: readonly string[]; durationMs: number },
  ): void {
    const capped = capUtf8(result.text, this.maxOutputBytes);
    record.output = capped.text;
    record.outputTruncated = capped.truncated;
    record.toolsUsed = safeToolNames(result.toolsUsed);
    record.durationMs = Math.max(0, Math.round(result.durationMs));
    record.status = "succeeded";
    record.finishedAt = new Date(this.now()).toISOString();

    this.persistTerminal(record);
    this.appendLog(record, "lifecycle", "Task completed.");
    this.logger?.info("agent task completed", {
      taskId: record.taskId,
      status: record.status,
      durationMs: record.durationMs,
      outputBytes: Buffer.byteLength(record.output, "utf8"),
      tools: record.toolsUsed.length,
    });
  }

  private finishFailed(
    record: TaskRecord,
    status: "failed" | "timed_out",
    code: string,
    message: string,
  ): void {
    const safeCode = safeErrorCode(code);
    record.status = status;
    record.error = { code: safeCode, message: sanitizeTaskError(message) };
    record.durationMs = record.durationMs ?? this.elapsedMs(record);
    record.finishedAt = new Date(this.now()).toISOString();

    this.persistTerminal(record);
    this.appendLog(
      record,
      "lifecycle",
      status === "timed_out" ? "Task timed out." : "Task failed.",
    );
    this.logger?.warn("agent task failed", { taskId: record.taskId, code: safeCode });
  }

  private finishCancelled(record: TaskRecord): void {
    record.status = "cancelled";
    record.cancelRequested = true;
    record.durationMs = record.durationMs ?? this.elapsedMs(record);
    record.finishedAt = new Date(this.now()).toISOString();

    this.persistTerminal(record);
    this.appendLog(record, "lifecycle", "Task cancelled.");
    this.logger?.info("agent task cancelled", { taskId: record.taskId });
  }

  private finishQueuedCancellation(record: TaskRecord, text: string): void {
    record.status = "cancelled";
    record.cancelRequested = true;
    record.durationMs = this.elapsedMs(record);
    record.finishedAt = new Date(this.now()).toISOString();
    record.prompt = "";

    this.persistTerminal(record);
    this.appendLog(record, "lifecycle", text);
  }

  private elapsedMs(record: TaskRecord): number | undefined {
    if (record.startedAt === undefined) return undefined;
    const started = Date.parse(record.startedAt);
    if (!Number.isFinite(started)) return undefined;
    return Math.max(0, this.now() - started);
  }

  /**
   * Creates a pending local approval bound to the exact workspace/agent/mode/
   * prompt hash, or consumes an already approved one. The prompt itself is
   * never stored in the approval record.
   */
  private async requireAgentApproval(input: {
    workspaceId: string;
    agentId: string;
    mode: AgentMode;
    prompt: string;
    approvalId?: string;
  }): Promise<void> {
    const approvals = this.approvalService;
    if (approvals === undefined || !this.approvalsEnabled) {
      throw new BridgeError(
        `Workspace "${input.workspaceId}" requires approval for agent.${input.mode}, but local approvals are unavailable.`,
        { code: "APPROVAL_REQUIRED" },
      );
    }

    const paramsHash = approvals.hashParams({
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      mode: input.mode,
      prompt: input.prompt,
    });

    if (input.approvalId === undefined) {
      const request = await approvals.createRequest({
        workspaceId: input.workspaceId,
        operation: `agent.${input.mode}`,
        target: input.workspaceId,
        paramsHash,
        riskSummary:
          input.mode === "build"
            ? "Run OpenCode in build mode, which can write files and execute shell commands."
            : "Run the local agent in plan mode.",
      });
      throw new BridgeError(
        `Workspace "${input.workspaceId}" requires approval for agent.${input.mode}.`,
        {
          code: "APPROVAL_REQUIRED",
          details: { approvalId: request.approvalId, paramsHash },
        },
      );
    }

    await approvals.consume(input.approvalId, paramsHash);
  }

  private onEvent(record: TaskRecord, event: AgentRunEvent): void {
    if (event.type === "tool") {
      const name = safeToolName(event.name);
      if (name === undefined) return;
      if (record.toolsUsed.length < 50 && !record.toolsUsed.includes(name)) {
        record.toolsUsed.push(name);
      }
      this.appendLog(record, "tool", undefined, { tool: name });
      return;
    }

    if (record.outputTruncated) return;
    const next = record.output + event.text;
    if (Buffer.byteLength(next, "utf8") > this.maxOutputBytes) {
      record.outputTruncated = true;
      this.appendLog(record, "diagnostic", "Output truncated.");
      return;
    }
    record.output = next;
    this.appendLog(record, "text", event.text);
  }

  private appendLog(
    record: TaskRecord,
    type: TaskLogType,
    text?: string,
    extra?: { stream?: TaskLogStream; tool?: string },
  ): void {
    const entry: TaskLogEntry = {
      sequence: record.nextSequence,
      timestamp: new Date(this.now()).toISOString(),
      type,
      ...(text === undefined ? {} : { text: capUtf8(text, this.maxEventBytes).text }),
      ...(extra?.stream === undefined ? {} : { stream: extra.stream }),
      ...(extra?.tool === undefined ? {} : { tool: extra.tool }),
    };
    record.nextSequence += 1;
    record.events.push(entry);
    if (record.events.length > MAX_MEMORY_EVENTS) record.events.shift();

    const store = this.store;
    if (store === undefined) return;
    try {
      store.appendEvent(record.taskId, entry);
    } catch (error) {
      this.logStoreFailure(record.taskId, "append-event", error);
    }
  }

  private persistCreate(record: TaskRecord): void {
    const store = this.store;
    if (store === undefined) return;
    try {
      store.create(this.metaFromRecord(record));
    } catch (error) {
      this.logStoreFailure(record.taskId, "create", error);
    }
  }

  private persistUpdate(record: TaskRecord, operation: string): void {
    const store = this.store;
    if (store === undefined) return;
    try {
      store.update(this.metaFromRecord(record));
    } catch (error) {
      this.logStoreFailure(record.taskId, operation, error);
    }
  }

  private persistTerminal(record: TaskRecord): void {
    const store = this.store;
    if (store === undefined) return;

    this.persistUpdate(record, "terminal");
    try {
      store.writeResult(record.taskId, this.resultFromRecord(record));
    } catch (error) {
      this.logStoreFailure(record.taskId, "write-result", error);
    }
  }

  private metaFromRecord(record: TaskRecord): TaskMeta {
    return {
      version: 1,
      taskId: record.taskId,
      taskType: record.taskType,
      status: record.status,
      agentId: record.agentId,
      workspaceId: record.workspaceId,
      mode: record.mode,
      ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
      ...(record.commandId === undefined ? {} : { commandId: record.commandId }),
      createdAt: record.createdAt,
      ...(record.queuedAt === undefined ? {} : { queuedAt: record.queuedAt }),
      ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }),
      ...(record.finishedAt === undefined ? {} : { finishedAt: record.finishedAt }),
      ...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
      output: record.output,
      outputTruncated: record.outputTruncated,
      toolsUsed: [...record.toolsUsed],
      cancelRequested: record.cancelRequested,
      ...(record.error === undefined ? {} : { error: record.error }),
      ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
      ...(record.idempotencyKey === undefined
        ? {}
        : {
            idempotencyKey: record.idempotencyKey,
            ...(record.requestHash === undefined ? {} : { requestHash: record.requestHash }),
          }),
    };
  }

  private resultFromRecord(record: TaskRecord): TaskResult {
    return {
      taskId: record.taskId,
      status: record.status,
      output: record.output,
      outputTruncated: record.outputTruncated,
      toolsUsed: [...record.toolsUsed],
      ...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
      ...(record.error === undefined ? {} : { error: record.error }),
      ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
    };
  }

  private logStoreFailure(taskId: string, operation: string, error: unknown): void {
    this.logger?.warn("task store write failed", {
      taskId,
      operation,
      error: errorKind(error),
    });
  }

  private sortedRecords(): TaskRecord[] {
    return [...this.tasks.values()].sort(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) || right.taskId.localeCompare(left.taskId),
    );
  }

  private findRemovableTask(): TaskRecord | undefined {
    let candidate: TaskRecord | undefined;
    for (const record of this.tasks.values()) {
      if (!isTerminalStatus(record.status)) continue;
      if (record.idempotencyKey !== undefined) continue;
      if (candidate === undefined || record.createdAt < candidate.createdAt) {
        candidate = record;
      }
    }
    return candidate;
  }

  private removeRecord(taskId: string): void {
    this.tasks.delete(taskId);
    for (const [key, entry] of this.idempotency) {
      if (entry.taskId === taskId) this.idempotency.delete(key);
    }
  }

  private removeFromQueue(record: TaskRecord): void {
    const index = this.queue.indexOf(record);
    if (index >= 0) this.queue.splice(index, 1);
  }

  private requireTask(taskId: string): TaskRecord {
    const record = this.tasks.get(taskId);
    if (record === undefined) {
      throw new BridgeError(`Task "${taskId}" was not found.`, { code: "TASK_NOT_FOUND" });
    }
    return record;
  }

  private prune(): void {
    const cutoff = this.now() - this.retentionMs;
    for (const [taskId, record] of this.tasks) {
      if (!isTerminalStatus(record.status)) continue;
      if (record.idempotencyKey !== undefined) continue;
      const finished = record.finishedAt === undefined ? 0 : Date.parse(record.finishedAt);
      if (Number.isFinite(finished) && finished < cutoff) this.removeRecord(taskId);
    }
  }

  private snapshot(record: TaskRecord): AgentTaskSnapshot {
    return {
      taskId: record.taskId,
      // Agent tasks keep the Phase 1 shape; command tasks add the discriminator.
      ...(record.taskType === "agent" ? {} : { taskType: record.taskType }),
      agentId: record.agentId,
      workspaceId: record.workspaceId,
      mode: record.mode,
      status: record.status,
      createdAt: record.createdAt,
      ...(record.queuedAt === undefined ? {} : { queuedAt: record.queuedAt }),
      ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }),
      ...(record.finishedAt === undefined ? {} : { finishedAt: record.finishedAt }),
      ...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
      output: record.output,
      outputTruncated: record.outputTruncated,
      toolsUsed: [...record.toolsUsed],
      cancelRequested: record.cancelRequested,
      ...(record.error === undefined ? {} : { error: record.error }),
      ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
      ...(record.commandId === undefined ? {} : { commandId: record.commandId }),
      ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
    };
  }
}
