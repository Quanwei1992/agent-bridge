import * as z from "zod/v4";

/** Task ids are generated locally and must never contain path segments. */
export const TASK_ID_PATTERN = /^task_[0-9a-f-]{36}$/;

/** Idempotency keys are opaque caller labels, not paths or prompts. */
export const TASK_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

export const TASK_STATUSES = [
  "queued",
  "running",
  "awaiting_approval",
  "cancelling",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "interrupted",
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Compatibility alias for the Phase 1 agent task surface. */
export type AgentTaskStatus = TaskStatus;

/** Statuses that mean work may still be in progress and must be recovered. */
export const ACTIVE_TASK_STATUSES = [
  "queued",
  "running",
  "awaiting_approval",
  "cancelling",
] as const satisfies readonly TaskStatus[];

export const TASK_TYPES = ["agent", "command"] as const;

export type TaskType = (typeof TASK_TYPES)[number];

export const TASK_MODES = ["plan", "build"] as const;

export type TaskMode = (typeof TASK_MODES)[number];

export const TASK_LOG_TYPES = [
  "lifecycle",
  "text",
  "tool",
  "stdout",
  "stderr",
  "diagnostic",
] as const;

export type TaskLogType = (typeof TASK_LOG_TYPES)[number];

export const TASK_LOG_STREAMS = ["stdout", "stderr"] as const;

export type TaskLogStream = (typeof TASK_LOG_STREAMS)[number];

export const MAX_TASK_LOG_TEXT_BYTES = 16_384;
export const DEFAULT_TASK_LOG_LIMIT = 100;
export const MAX_TASK_LOG_LIMIT = 1_000;

export const taskStatusSchema = z.enum(TASK_STATUSES);
export const taskTypeSchema = z.enum(TASK_TYPES);
export const taskModeSchema = z.enum(TASK_MODES);
export const taskLogTypeSchema = z.enum(TASK_LOG_TYPES);
export const taskLogStreamSchema = z.enum(TASK_LOG_STREAMS);

export const taskErrorSchema = z
  .object({
    code: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/, "error code must be a safe label"),
    message: z.string().min(1).max(500),
  })
  .strict();

export type TaskError = z.output<typeof taskErrorSchema>;

/** Compatibility alias for the Phase 1 agent task surface. */
export type AgentTaskError = TaskError;

const safeIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, "must be a safe opaque id");

const taskAgentIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "agentId must be a safe local agent id");

const taskWorkspaceIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "workspaceId must be a safe workspace id");

const taskOutputSchema = z.string().max(8_388_608);

const taskToolNameSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);

/**
 * Persisted task metadata. It deliberately has no prompt, native session id,
 * pid, workspace root or other absolute path. Unknown fields are rejected so a
 * hand-edited record cannot smuggle additional content into snapshots.
 */
export const taskMetaSchema = z
  .object({
    version: z.literal(1),
    taskId: z.string().regex(TASK_ID_PATTERN, "taskId must match task_<uuid>"),
    taskType: taskTypeSchema,
    status: taskStatusSchema,
    agentId: taskAgentIdSchema,
    workspaceId: taskWorkspaceIdSchema,
    mode: taskModeSchema.optional(),
    sessionId: safeIdSchema.optional(),
    commandId: safeIdSchema.optional(),
    createdAt: z.iso.datetime(),
    queuedAt: z.iso.datetime().optional(),
    startedAt: z.iso.datetime().optional(),
    finishedAt: z.iso.datetime().optional(),
    durationMs: z.number().int().nonnegative().optional(),
    output: taskOutputSchema.optional(),
    outputTruncated: z.boolean().optional(),
    toolsUsed: z.array(taskToolNameSchema).max(50).optional(),
    cancelRequested: z.boolean().optional(),
    error: taskErrorSchema.optional(),
    exitCode: z.number().int().optional(),
    idempotencyKey: z
      .string()
      .regex(TASK_IDEMPOTENCY_KEY_PATTERN, "idempotencyKey must be a safe opaque label")
      .optional(),
    requestHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/, "requestHash must be 64 lowercase hex characters")
      .optional(),
  })
  .strict();

export type TaskMeta = z.output<typeof taskMetaSchema>;

export const taskLogEntrySchema = z
  .object({
    sequence: z.number().int().positive(),
    timestamp: z.iso.datetime(),
    type: taskLogTypeSchema,
    stream: taskLogStreamSchema.optional(),
    text: z.string().max(MAX_TASK_LOG_TEXT_BYTES).optional(),
    tool: taskToolNameSchema.optional(),
  })
  .strict();

export type TaskLogEntry = z.output<typeof taskLogEntrySchema>;

export const taskResultSchema = z
  .object({
    taskId: z.string().regex(TASK_ID_PATTERN, "taskId must match task_<uuid>"),
    status: taskStatusSchema,
    output: taskOutputSchema,
    outputTruncated: z.boolean(),
    toolsUsed: z.array(taskToolNameSchema).max(50),
    durationMs: z.number().int().nonnegative().optional(),
    error: taskErrorSchema.optional(),
    exitCode: z.number().int().optional(),
  })
  .strict();

export type TaskResult = z.output<typeof taskResultSchema>;

/**
 * MCP-facing task snapshot. It deliberately excludes prompts, native session
 * ids, pids and absolute workspace paths; partial output is bounded by the
 * adapter and the task manager.
 */
export interface TaskSnapshot {
  readonly taskId: string;
  readonly taskType?: TaskType;
  readonly agentId: string;
  readonly workspaceId: string;
  /** Effective task mode for this task, when known. */
  readonly mode?: TaskMode;
  readonly status: TaskStatus;
  readonly createdAt: string;
  readonly queuedAt?: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly durationMs?: number;
  readonly output: string;
  readonly outputTruncated: boolean;
  readonly toolsUsed: readonly string[];
  readonly cancelRequested: boolean;
  readonly error?: TaskError;
  /** Opaque local session id supplied by the caller; never a native agent id. */
  readonly sessionId?: string;
  /** Reserved for the command slice. */
  readonly commandId?: string;
  readonly exitCode?: number;
}

/** Compatibility alias for the Phase 1 agent task surface. */
export type AgentTaskSnapshot = TaskSnapshot;

export interface TaskListOptions {
  readonly workspaceId?: string;
  readonly status?: TaskStatus;
  readonly taskType?: TaskType;
  readonly limit?: number;
  /** Opaque versioned offset cursor returned by a previous `listPage` call. */
  readonly cursor?: string;
}

export interface TaskListPage {
  readonly tasks: TaskSnapshot[];
  readonly nextCursor?: string;
}

export interface TaskLogQuery {
  readonly afterSeq?: number;
  readonly limit?: number;
}

export interface TaskRecoveryEntry {
  readonly task: TaskMeta;
  /** True when the record was active and was rewritten as interrupted. */
  readonly interrupted: boolean;
}

/**
 * Storage contract for task metadata, bounded events and optional results.
 *
 * Implementations are synchronous on purpose: the file store uses ordered
 * temporary-file/fsync/rename writes, so a terminal snapshot is durable before
 * it is exposed. Callers may still await `TaskManager.initialize()`.
 */
export interface TaskStore {
  initialize(): void;
  /** Rewrites active records as interrupted, appends a recovery event and returns all records. */
  recover(): TaskRecoveryEntry[];
  create(meta: TaskMeta): void;
  update(meta: TaskMeta): void;
  read(taskId: string): TaskMeta | undefined;
  list(): TaskMeta[];
  appendEvent(taskId: string, entry: TaskLogEntry): void;
  readEvents(taskId: string, query?: TaskLogQuery): TaskLogEntry[];
  lastSequence(taskId: string): number;
  writeResult(taskId: string, result: TaskResult): void;
  readResult(taskId: string): TaskResult | undefined;
}
