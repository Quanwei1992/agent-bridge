import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AgentRegistry, RegisteredAgent } from "../agents/registry.js";
import type { WorkspaceManager } from "../core/workspace/workspace-manager.js";
import { BridgeError, errorKind } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { SessionStore } from "./store.js";
import {
  DEFAULT_SESSION_MESSAGE_LIMIT,
  hasControlCharacters,
  MAX_SESSION_MESSAGE_LIMIT,
  SESSION_AGENT_ID_PATTERN,
  SESSION_ID_PATTERN,
  SESSION_TASK_ID_PATTERN,
  SESSION_TITLE_MAX_LENGTH,
  SESSION_WORKSPACE_ID_PATTERN,
  type SessionCreateInput,
  type SessionInfo,
  type SessionListQuery,
  type SessionMessage,
  type SessionMessageQuery,
  type SessionMessagesPage,
  type SessionMode,
  type SessionPromptInput,
  type SessionRecord,
  type SessionSummary,
  type SessionTaskError,
  type SessionTaskManager,
  type SessionTaskSnapshot,
  type SessionTaskStatus,
} from "./types.js";

export interface SessionServiceOptions {
  /** Agent Bridge data directory; records are stored in `<dataDir>/sessions`. */
  readonly dataDir: string;
  readonly workspaceManager: WorkspaceManager;
  readonly registry: AgentRegistry;
  readonly taskManager: SessionTaskManager;
  readonly logger?: Logger;
  readonly now?: () => Date;
}

const ACTIVE_TASK_STATUSES: readonly SessionTaskStatus[] = [
  "queued",
  "running",
  "awaiting_approval",
  "cancelling",
];

const TERMINAL_TASK_STATUSES: readonly SessionTaskStatus[] = [
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "interrupted",
];

const ALL_TASK_STATUSES: readonly SessionTaskStatus[] = [
  ...ACTIVE_TASK_STATUSES,
  ...TERMINAL_TASK_STATUSES,
];

const SAFE_TOOL_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;
const MAX_MESSAGE_OUTPUT_BYTES = 16_384;
const MAX_MESSAGES_OUTPUT_BYTES = 262_144;

function invalid(message: string): BridgeError {
  return new BridgeError(message, { code: "SESSION_INVALID" });
}

function notFound(): BridgeError {
  return new BridgeError("Session was not found.", { code: "SESSION_NOT_FOUND" });
}

function closed(): BridgeError {
  return new BridgeError("Session is closed.", { code: "SESSION_CLOSED" });
}

function busy(): BridgeError {
  return new BridgeError("Session has an active task; wait for it to finish.", {
    code: "SESSION_BUSY",
  });
}

function recoveryFailed(): BridgeError {
  return new BridgeError("Session state could not be recovered.", {
    code: "SESSION_RECOVERY_FAILED",
  });
}

function isTaskStatus(value: unknown): value is SessionTaskStatus {
  return (ALL_TASK_STATUSES as readonly unknown[]).includes(value);
}

function isActiveTaskStatus(value: SessionTaskStatus): boolean {
  return ACTIVE_TASK_STATUSES.includes(value);
}

function validateMode(value: string | undefined): SessionMode | undefined {
  if (value === undefined) return undefined;
  if (value !== "plan" && value !== "build") {
    throw invalid('Session mode must be "plan" or "build".');
  }
  return value;
}

function validateTitle(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > SESSION_TITLE_MAX_LENGTH ||
    hasControlCharacters(trimmed)
  ) {
    throw invalid(
      `Session title must be 1..${SESSION_TITLE_MAX_LENGTH} characters without control characters.`,
    );
  }
  return trimmed;
}

function validateLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_SESSION_MESSAGE_LIMIT;
  if (!Number.isInteger(value) || value < 1 || value > MAX_SESSION_MESSAGE_LIMIT) {
    throw invalid(
      `Session message limit must be an integer between 1 and ${MAX_SESSION_MESSAGE_LIMIT}.`,
    );
  }
  return value;
}

function safeToolNames(names: readonly string[] | undefined): string[] {
  if (names === undefined) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (result.length >= 50) break;
    if (!SAFE_TOOL_NAME_PATTERN.test(name) || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

function sanitizeTaskError(error: SessionTaskError): SessionTaskError {
  const code = SAFE_ERROR_CODE_PATTERN.test(error.code) ? error.code : "TASK_FAILED";
  const trimmed = error.message.trim();
  const unsafe =
    trimmed.length === 0 ||
    /[A-Za-z]:[\\/]/.test(trimmed) ||
    /\\\\/.test(trimmed) ||
    /(^|[\s"'(=])\//.test(trimmed);
  return {
    code,
    message: unsafe ? "Task failed." : trimmed.slice(0, 500),
  };
}

/**
 * Copies only the MCP-safe task fields. The native agent session id is never
 * part of this shape, and unexpected extra fields on the task manager snapshot
 * are dropped here rather than forwarded to a client.
 */
function sanitizeTask(task: SessionTaskSnapshot, fallbackWorkspaceId: string): SessionTaskSnapshot {
  const toolsUsed = safeToolNames(task.toolsUsed);
  const error = task.error === undefined ? undefined : sanitizeTaskError(task.error);
  const workspaceId = SESSION_WORKSPACE_ID_PATTERN.test(task.workspaceId)
    ? task.workspaceId
    : fallbackWorkspaceId;

  return {
    taskId: task.taskId,
    ...(task.taskType === "agent" || task.taskType === "command"
      ? { taskType: task.taskType }
      : {}),
    ...(task.agentId !== undefined && SESSION_AGENT_ID_PATTERN.test(task.agentId)
      ? { agentId: task.agentId }
      : {}),
    workspaceId,
    ...(task.sessionId !== undefined && SESSION_ID_PATTERN.test(task.sessionId)
      ? { sessionId: task.sessionId }
      : {}),
    ...(task.mode === "plan" || task.mode === "build" ? { mode: task.mode } : {}),
    status: task.status,
    createdAt: task.createdAt,
    ...(task.startedAt === undefined ? {} : { startedAt: task.startedAt }),
    ...(task.finishedAt === undefined ? {} : { finishedAt: task.finishedAt }),
    ...(typeof task.output === "string" ? { output: task.output } : {}),
    ...(task.outputTruncated === undefined ? {} : { outputTruncated: task.outputTruncated }),
    ...(toolsUsed.length === 0 ? {} : { toolsUsed }),
    ...(error === undefined ? {} : { error }),
  };
}

function compareTasks(left: SessionTaskSnapshot, right: SessionTaskSnapshot): number {
  return left.createdAt.localeCompare(right.createdAt) || left.taskId.localeCompare(right.taskId);
}

function encodeCursor(task: SessionTaskSnapshot): string {
  return Buffer.from(JSON.stringify([task.createdAt, task.taskId]), "utf8").toString("base64url");
}

interface DecodedCursor {
  readonly createdAt: string;
  readonly taskId: string;
}

function decodeCursor(value: string): DecodedCursor {
  if (!CURSOR_PATTERN.test(value)) throw invalid("Session message cursor is invalid.");

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw invalid("Session message cursor is invalid.");
  }

  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    typeof parsed[0] !== "string" ||
    typeof parsed[1] !== "string" ||
    parsed[0].length === 0 ||
    parsed[0].length > 40 ||
    Number.isNaN(Date.parse(parsed[0])) ||
    !SESSION_TASK_ID_PATTERN.test(parsed[1])
  ) {
    throw invalid("Session message cursor is invalid.");
  }

  return { createdAt: parsed[0], taskId: parsed[1] };
}

function isAfterCursor(task: SessionTaskSnapshot, cursor: DecodedCursor): boolean {
  const byTime = task.createdAt.localeCompare(cursor.createdAt);
  if (byTime !== 0) return byTime > 0;
  return task.taskId.localeCompare(cursor.taskId) > 0;
}

function capUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: value.length > 0 };
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maxBytes) return { text: value, truncated: false };
  return { text: buffer.subarray(0, maxBytes).toString("utf8"), truncated: true };
}

function toMessage(
  task: SessionTaskSnapshot,
  output: string,
  outputTruncated: boolean,
): SessionMessage {
  return {
    taskId: task.taskId,
    status: task.status,
    createdAt: task.createdAt,
    output,
    outputTruncated,
    toolsUsed: [...(task.toolsUsed ?? [])],
    ...(task.error === undefined ? {} : { error: task.error }),
  };
}

/**
 * Persistent Bridge sessions.
 *
 * A session maps a public `ags_<uuid>` id to an internal agent session id. The
 * native id is persisted but never returned by a public summary. Session
 * messages are Bridge task summaries, not a copy of the agent transcript.
 * Mutations are serialized so a session can have at most one active task.
 */
export class SessionService {
  readonly dataDir: string;
  private readonly workspaceManager: WorkspaceManager;
  private readonly registry: AgentRegistry;
  private readonly taskManager: SessionTaskManager;
  private readonly logger?: Logger;
  private readonly now: () => Date;
  private readonly store: SessionStore;
  private records: Map<string, SessionRecord>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: SessionServiceOptions) {
    if (options.dataDir.trim().length === 0) {
      throw invalid("Session data directory must not be empty.");
    }

    this.dataDir = options.dataDir;
    this.workspaceManager = options.workspaceManager;
    this.registry = options.registry;
    this.taskManager = options.taskManager;
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
    this.store = new SessionStore({
      directory: join(options.dataDir, "sessions"),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    });

    const loaded = this.store.list();
    this.records = new Map(loaded.map((record) => [record.sessionId, record]));
  }

  /**
   * Reloads persisted sessions and reconciles their current task. A task that
   * the task manager no longer knows about is treated as interrupted; the
   * session becomes active again and no task is submitted automatically.
   */
  initialize(): Promise<void> {
    return this.enqueue(async () => {
      const loaded = this.store.list();
      const records = new Map<string, SessionRecord>();
      for (const record of loaded) records.set(record.sessionId, record);
      this.records = records;

      let interrupted = 0;
      let failed = 0;
      for (const record of [...records.values()]) {
        try {
          const refreshed = await this.refresh(record);
          records.set(refreshed.sessionId, refreshed);
          if (refreshed.lastTaskStatus === "interrupted") interrupted += 1;
        } catch (error) {
          failed += 1;
          records.set(record.sessionId, {
            ...record,
            status: "recovery_failed",
            updatedAt: this.nowIso(),
          });
          this.logger?.warn("session recovery failed", { reason: errorKind(error) });
        }
      }

      this.records = records;
      this.logger?.info("sessions loaded", {
        count: records.size,
        interrupted,
        failed,
      });
    });
  }

  create(input: SessionCreateInput): Promise<SessionSummary> {
    return this.enqueue(async () => {
      const workspaceId = input.workspaceId.trim();
      if (!SESSION_WORKSPACE_ID_PATTERN.test(workspaceId)) {
        throw invalid("Session workspaceId is invalid.");
      }
      const modeOverride = validateMode(input.mode);
      const agentId = input.agentId?.trim();

      await this.workspaceManager.require(workspaceId);
      const registered = this.resolveAgent(agentId);
      const mode = modeOverride ?? registered.descriptor.mode;
      const title =
        input.title === undefined
          ? validateTitle(`${registered.descriptor.name} session`)
          : validateTitle(input.title);
      const now = this.nowIso();

      const record: SessionRecord = {
        sessionId: `ags_${randomUUID()}`,
        workspaceId,
        agentId: registered.descriptor.id,
        nativeSessionId: `ses_${randomUUID()}`,
        title,
        mode,
        status: "active",
        createdAt: now,
        updatedAt: now,
      };

      this.store.write(record);
      this.records.set(record.sessionId, record);
      this.logger?.info("session created", {
        sessionId: record.sessionId,
        workspaceId: record.workspaceId,
        agentId: record.agentId,
        mode: record.mode,
      });
      return this.summary(record);
    });
  }

  list(query: SessionListQuery = {}): Promise<SessionSummary[]> {
    return this.enqueue(async () => {
      const workspaceId = query.workspaceId?.trim();
      if (workspaceId !== undefined && !SESSION_WORKSPACE_ID_PATTERN.test(workspaceId)) {
        throw invalid("Session workspaceId is invalid.");
      }

      const records: SessionRecord[] = [];
      for (const record of this.records.values()) {
        if (workspaceId !== undefined && record.workspaceId !== workspaceId) continue;
        records.push(await this.refreshSafely(record));
      }

      records.sort(
        (left, right) =>
          right.createdAt.localeCompare(left.createdAt) ||
          left.sessionId.localeCompare(right.sessionId),
      );
      return records.map((record) => this.summary(record));
    });
  }

  info(sessionId: string): Promise<SessionInfo> {
    return this.enqueue(async () => {
      const record = await this.refreshSafely(this.requireRecord(sessionId));
      const tasks = this.collectTasks(record);
      const currentTask =
        record.currentTaskId === undefined
          ? undefined
          : tasks.find((task) => task.taskId === record.currentTaskId);

      return {
        ...this.summary(record),
        taskCount: tasks.length,
        ...(currentTask === undefined ? {} : { currentTask }),
      };
    });
  }

  prompt(sessionId: string, input: SessionPromptInput): Promise<SessionTaskSnapshot> {
    return this.enqueue(async () => {
      if (typeof input.prompt !== "string" || input.prompt.trim().length === 0) {
        throw invalid("Session prompt must not be empty.");
      }

      const record = await this.refresh(this.requireRecord(sessionId));
      if (record.status === "closed") throw closed();
      if (record.status === "recovery_failed") throw recoveryFailed();
      if (record.currentTaskId !== undefined) throw busy();

      await this.workspaceManager.require(record.workspaceId);
      this.registry.get(record.agentId);

      const submitted = await this.taskManager.submit({
        workspaceId: record.workspaceId,
        agentId: record.agentId,
        prompt: input.prompt,
        mode: record.mode,
        sessionId: record.sessionId,
        nativeSessionId: record.nativeSessionId,
        title: record.title,
        ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
      });

      this.persist({
        ...record,
        currentTaskId: submitted.taskId,
        status: "running",
        updatedAt: this.nowIso(),
      });
      this.logger?.info("session task submitted", {
        sessionId: record.sessionId,
        workspaceId: record.workspaceId,
        agentId: record.agentId,
        mode: record.mode,
        promptChars: input.prompt.length,
      });
      return sanitizeTask(submitted, record.workspaceId);
    });
  }

  messages(sessionId: string, query: SessionMessageQuery = {}): Promise<SessionMessagesPage> {
    return this.enqueue(async () => {
      const record = await this.refreshSafely(this.requireRecord(sessionId));
      const limit = validateLimit(query.limit);
      const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
      const tasks = this.collectTasks(record).sort(compareTasks);
      const remaining =
        cursor === undefined ? tasks : tasks.filter((task) => isAfterCursor(task, cursor));
      const page = remaining.slice(0, limit);
      const last = page[page.length - 1];
      let remainingOutputBytes = MAX_MESSAGES_OUTPUT_BYTES;

      return {
        messages: page.map((task) => {
          const perMessage = Math.min(MAX_MESSAGE_OUTPUT_BYTES, remainingOutputBytes);
          const capped = capUtf8(task.output ?? "", perMessage);
          remainingOutputBytes = Math.max(
            0,
            remainingOutputBytes - Buffer.byteLength(capped.text, "utf8"),
          );
          return toMessage(task, capped.text, capped.truncated || (task.outputTruncated ?? false));
        }),
        ...(remaining.length > page.length && last !== undefined
          ? { nextCursor: encodeCursor(last) }
          : {}),
      };
    });
  }

  close(sessionId: string): Promise<SessionSummary> {
    return this.enqueue(async () => {
      const record = await this.refresh(this.requireRecord(sessionId));
      if (record.status === "closed") return this.summary(record);
      if (record.status === "recovery_failed") throw recoveryFailed();
      if (record.currentTaskId !== undefined) throw busy();

      const updated = this.persist({
        ...record,
        status: "closed",
        updatedAt: this.nowIso(),
      });
      this.logger?.info("session closed", { sessionId: updated.sessionId });
      return this.summary(updated);
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private nowIso(): string {
    const value = this.now();
    if (!Number.isFinite(value.getTime())) {
      throw invalid("Session clock returned an invalid date.");
    }
    return value.toISOString();
  }

  private resolveAgent(agentId: string | undefined): RegisteredAgent {
    if (agentId !== undefined) {
      if (!SESSION_AGENT_ID_PATTERN.test(agentId)) {
        throw invalid("Session agentId is invalid.");
      }
      return this.registry.get(agentId);
    }

    const registered = this.registry.list();
    const enabled = registered.filter((descriptor) => descriptor.enabled);
    if (enabled.length === 1) {
      const descriptor = enabled[0];
      if (descriptor !== undefined) return this.registry.get(descriptor.id);
    }
    if (registered.length === 1) {
      const descriptor = registered[0];
      if (descriptor !== undefined) return this.registry.get(descriptor.id);
    }

    throw invalid(
      registered.length === 0
        ? "No agent is registered."
        : "Session agentId is required when multiple agents are registered.",
    );
  }

  private requireRecord(sessionId: string): SessionRecord {
    if (!SESSION_ID_PATTERN.test(sessionId)) throw notFound();
    const record = this.records.get(sessionId);
    if (record === undefined) throw notFound();
    return record;
  }

  /**
   * Reconciles one record with the in-memory task manager. Active task states
   * keep the session running; terminal or unknown tasks clear the current task
   * so the session is usable again. It never submits new work.
   */
  private async refresh(record: SessionRecord): Promise<SessionRecord> {
    if (record.status === "closed") return record;

    if (record.currentTaskId === undefined) {
      if (record.status === "active") return record;
      return this.persist({
        ...record,
        status: "active",
        updatedAt: this.nowIso(),
      });
    }

    let snapshot: SessionTaskSnapshot;
    try {
      snapshot = this.taskManager.status(record.currentTaskId);
    } catch (error) {
      if (error instanceof BridgeError && error.code === "TASK_NOT_FOUND") {
        this.logger?.info("session task interrupted", { sessionId: record.sessionId });
        return this.persist({
          ...record,
          currentTaskId: undefined,
          lastTaskStatus: "interrupted",
          status: "active",
          updatedAt: this.nowIso(),
        });
      }

      this.logger?.warn("session task refresh failed", {
        sessionId: record.sessionId,
        reason: errorKind(error),
      });
      return this.markRecoveryFailed(record);
    }

    if (!isTaskStatus(snapshot.status)) {
      this.logger?.warn("session task refresh failed", {
        sessionId: record.sessionId,
        reason: "unknown task status",
      });
      return this.markRecoveryFailed(record);
    }

    if (isActiveTaskStatus(snapshot.status)) {
      if (record.status === "running") return record;
      return this.persist({
        ...record,
        status: "running",
        updatedAt: this.nowIso(),
      });
    }

    return this.persist({
      ...record,
      currentTaskId: undefined,
      lastTaskStatus: snapshot.status,
      status: "active",
      updatedAt: this.nowIso(),
    });
  }

  private async refreshSafely(record: SessionRecord): Promise<SessionRecord> {
    try {
      return await this.refresh(record);
    } catch (error) {
      this.logger?.warn("session refresh failed", {
        sessionId: record.sessionId,
        reason: errorKind(error),
      });
      return this.markRecoveryFailed(record);
    }
  }

  private markRecoveryFailed(record: SessionRecord): SessionRecord {
    if (record.status === "recovery_failed") return record;
    const updated: SessionRecord = {
      ...record,
      status: "recovery_failed",
      updatedAt: this.nowIso(),
    };
    try {
      return this.persist(updated);
    } catch {
      this.records.set(updated.sessionId, updated);
      return updated;
    }
  }

  private persist(record: SessionRecord): SessionRecord {
    this.store.write(record);
    this.records.set(record.sessionId, record);
    return record;
  }

  private summary(record: SessionRecord): SessionSummary {
    return {
      sessionId: record.sessionId,
      workspaceId: record.workspaceId,
      agentId: record.agentId,
      title: record.title,
      mode: record.mode,
      status: record.status,
      ...(record.currentTaskId === undefined ? {} : { currentTaskId: record.currentTaskId }),
      ...(record.lastTaskStatus === undefined ? {} : { lastTaskStatus: record.lastTaskStatus }),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  private collectTasks(record: SessionRecord): SessionTaskSnapshot[] {
    const tasks = new Map<string, SessionTaskSnapshot>();
    try {
      for (const task of this.taskManager.list()) {
        if (task.sessionId === record.sessionId) {
          tasks.set(task.taskId, sanitizeTask(task, record.workspaceId));
        }
      }
    } catch (error) {
      this.logger?.warn("session task list failed", { reason: errorKind(error) });
    }

    if (record.currentTaskId !== undefined && !tasks.has(record.currentTaskId)) {
      try {
        const current = this.taskManager.status(record.currentTaskId);
        tasks.set(current.taskId, sanitizeTask(current, record.workspaceId));
      } catch {
        // The current task may be gone; the session summary is still valid.
      }
    }

    return [...tasks.values()];
  }
}
