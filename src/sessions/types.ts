import * as z from "zod/v4";

export const SESSION_ID_PATTERN =
  /^ags_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const NATIVE_SESSION_ID_PATTERN =
  /^ses_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const SESSION_WORKSPACE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SESSION_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const SESSION_TASK_ID_PATTERN = /^task_[0-9a-f-]{36}$/;
export const SESSION_TITLE_MAX_LENGTH = 200;
export const DEFAULT_SESSION_MESSAGE_LIMIT = 50;
export const MAX_SESSION_MESSAGE_LIMIT = 100;

export type SessionMode = "plan" | "build";
export type SessionStatus = "active" | "running" | "closed" | "recovery_failed";
export type SessionTaskStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "interrupted";

export function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export const sessionModeSchema = z.enum(["plan", "build"]);
export const sessionStatusSchema = z.enum(["active", "running", "closed", "recovery_failed"]);
export const sessionTaskStatusSchema = z.enum([
  "queued",
  "running",
  "awaiting_approval",
  "cancelling",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "interrupted",
]);

const sessionTitleSchema = z
  .string()
  .min(1, "session title must not be empty")
  .max(
    SESSION_TITLE_MAX_LENGTH,
    `session title must be at most ${SESSION_TITLE_MAX_LENGTH} characters`,
  )
  .refine(
    (value) => !hasControlCharacters(value),
    "session title must not contain control characters",
  )
  .refine((value) => value === value.trim(), "session title must be trimmed");

const workspaceIdSchema = z
  .string()
  .regex(SESSION_WORKSPACE_ID_PATTERN, "session workspaceId must match ^[a-z0-9][a-z0-9_-]{0,63}$");

const agentIdSchema = z
  .string()
  .regex(SESSION_AGENT_ID_PATTERN, "session agentId must match ^[a-z0-9][a-z0-9_-]{0,31}$");

/**
 * Persisted Bridge session. `nativeSessionId` points at the agent's own session
 * and is deliberately internal: it must never be returned by a public summary.
 */
export const sessionRecordSchema = z
  .object({
    sessionId: z.string().regex(SESSION_ID_PATTERN, "sessionId must match ags_<uuid>"),
    workspaceId: workspaceIdSchema,
    agentId: agentIdSchema,
    nativeSessionId: z
      .string()
      .regex(NATIVE_SESSION_ID_PATTERN, "nativeSessionId must match ses_<uuid>"),
    title: sessionTitleSchema,
    mode: sessionModeSchema,
    status: sessionStatusSchema,
    currentTaskId: z
      .string()
      .regex(SESSION_TASK_ID_PATTERN, "currentTaskId must match task_<uuid>")
      .optional(),
    lastTaskStatus: sessionTaskStatusSchema.optional(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();

export type SessionRecord = z.output<typeof sessionRecordSchema>;

export interface SessionTaskError {
  readonly code: string;
  readonly message: string;
}

/** Task summary shared with the Session service; it never contains a prompt. */
export interface SessionTaskSnapshot {
  readonly taskId: string;
  readonly taskType?: "agent" | "command";
  readonly agentId?: string;
  readonly workspaceId: string;
  readonly sessionId?: string;
  readonly mode?: SessionMode;
  readonly status: SessionTaskStatus;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly output?: string;
  readonly outputTruncated?: boolean;
  readonly toolsUsed?: readonly string[];
  readonly error?: SessionTaskError;
}

export interface SessionTaskSubmitInput {
  readonly workspaceId: string;
  readonly agentId: string;
  readonly prompt: string;
  readonly mode: SessionMode;
  readonly approvalId?: string;
  readonly sessionId?: string;
  readonly nativeSessionId?: string;
  readonly title?: string;
}

/**
 * The Session service only needs this structural slice of a task manager. The
 * concrete TaskManager may add cancellation or persistence later.
 */
export interface SessionTaskManager {
  submit(input: SessionTaskSubmitInput): Promise<SessionTaskSnapshot>;
  status(taskId: string): SessionTaskSnapshot;
  list(): SessionTaskSnapshot[];
}

/** MCP-facing session summary. The native agent session id is omitted. */
export interface SessionSummary {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly agentId: string;
  readonly title: string;
  readonly mode: SessionMode;
  readonly status: SessionStatus;
  readonly currentTaskId?: string;
  readonly lastTaskStatus?: SessionTaskStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SessionInfo extends SessionSummary {
  readonly currentTask?: SessionTaskSnapshot;
  readonly taskCount: number;
}

/** One Bridge task summary in a session; never the native agent transcript. */
export interface SessionMessage {
  readonly taskId: string;
  readonly status: SessionTaskStatus;
  readonly createdAt: string;
  readonly output: string;
  readonly outputTruncated: boolean;
  readonly toolsUsed: string[];
  readonly error?: SessionTaskError;
}

export interface SessionMessagesPage {
  readonly messages: SessionMessage[];
  readonly nextCursor?: string;
}

export interface SessionCreateInput {
  readonly workspaceId: string;
  readonly agentId?: string;
  readonly title?: string;
  readonly mode?: SessionMode;
}

export interface SessionPromptInput {
  readonly prompt: string;
  readonly approvalId?: string;
}

export interface SessionListQuery {
  readonly workspaceId?: string;
}

export interface SessionMessageQuery {
  readonly cursor?: string;
  readonly limit?: number;
}
