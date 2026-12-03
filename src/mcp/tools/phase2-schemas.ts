import * as z from "zod/v4";
import { agentTaskSnapshotSchema, taskIdSchema, workspaceIdSchema } from "./schemas.js";

export const sessionIdSchema = z
  .string()
  .regex(
    /^ags_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    "sessionId must match ags_<uuid>",
  );

const taskStatusSchema = z.enum([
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

export const taskListInputSchema = z
  .object({
    workspaceId: workspaceIdSchema.optional(),
    status: taskStatusSchema.optional(),
    taskType: z.enum(["agent", "command"]).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict();

const taskSummaryOutputSchema = z
  .object({
    taskId: taskIdSchema,
    taskType: z.enum(["agent", "command"]).optional(),
    agentId: z.string().min(1),
    workspaceId: z.string().min(1),
    mode: z.enum(["plan", "build"]).optional(),
    sessionId: z.string().min(1).optional(),
    commandId: z.string().min(1).optional(),
    status: taskStatusSchema,
    createdAt: z.string().min(1),
    queuedAt: z.string().min(1).optional(),
    startedAt: z.string().min(1).optional(),
    finishedAt: z.string().min(1).optional(),
    durationMs: z.number().int().nonnegative().optional(),
    outputTruncated: z.boolean(),
    toolsUsed: z.array(z.string().min(1)).max(50),
    cancelRequested: z.boolean(),
    error: z
      .object({
        code: z.string().min(1),
        message: z.string().min(1),
      })
      .strict()
      .optional(),
    exitCode: z.number().int().optional(),
  })
  .strict();

export const taskListOutputSchema = z
  .object({
    tasks: z.array(taskSummaryOutputSchema),
    nextCursor: z.string().min(1).optional(),
  })
  .strict();

export const taskLogEntryOutputSchema = z
  .object({
    sequence: z.number().int().positive(),
    timestamp: z.string().min(1),
    type: z.enum(["lifecycle", "text", "tool", "stdout", "stderr", "diagnostic"]),
    stream: z.enum(["stdout", "stderr"]).optional(),
    text: z.string().optional(),
    tool: z.string().min(1).optional(),
  })
  .strict();

export const taskLogsInputSchema = z
  .object({
    taskId: taskIdSchema,
    afterSeq: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

export const taskLogsOutputSchema = z
  .object({
    taskId: taskIdSchema,
    entries: z.array(taskLogEntryOutputSchema),
    nextCursor: z.number().int().positive().optional(),
  })
  .strict();

export const taskResultInputSchema = z
  .object({
    taskId: taskIdSchema,
  })
  .strict();

export const taskResultOutputSchema = z
  .object({
    taskId: taskIdSchema,
    status: taskStatusSchema,
    output: z.string(),
    outputTruncated: z.boolean(),
    toolsUsed: z.array(z.string().min(1)).max(50),
    durationMs: z.number().int().nonnegative().optional(),
    error: z
      .object({
        code: z.string().min(1),
        message: z.string().min(1),
      })
      .strict()
      .optional(),
    exitCode: z.number().int().optional(),
  })
  .strict();

export const taskCancelInputSchema = z
  .object({
    taskId: taskIdSchema,
  })
  .strict();

export const taskCancelOutputSchema = agentTaskSnapshotSchema;

const sessionStatusSchema = z.enum(["active", "running", "closed", "recovery_failed"]);

export const sessionSummaryOutputSchema = z
  .object({
    sessionId: sessionIdSchema,
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
    title: z.string().min(1),
    mode: z.enum(["plan", "build"]),
    status: sessionStatusSchema,
    currentTaskId: taskIdSchema.optional(),
    lastTaskStatus: taskStatusSchema.optional(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict();

export const sessionTaskSnapshotOutputSchema = z
  .object({
    taskId: taskIdSchema,
    taskType: z.enum(["agent", "command"]).optional(),
    agentId: z.string().min(1).optional(),
    workspaceId: z.string().min(1),
    sessionId: sessionIdSchema.optional(),
    mode: z.enum(["plan", "build"]).optional(),
    status: taskStatusSchema,
    createdAt: z.string().min(1),
    startedAt: z.string().min(1).optional(),
    finishedAt: z.string().min(1).optional(),
    output: z.string().optional(),
    outputTruncated: z.boolean().optional(),
    toolsUsed: z.array(z.string().min(1)).max(50).optional(),
    error: z
      .object({
        code: z.string().min(1),
        message: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

export const sessionInfoOutputSchema = z
  .object({
    sessionId: sessionIdSchema,
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
    title: z.string().min(1),
    mode: z.enum(["plan", "build"]),
    status: sessionStatusSchema,
    currentTaskId: taskIdSchema.optional(),
    lastTaskStatus: taskStatusSchema.optional(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    currentTask: sessionTaskSnapshotOutputSchema.optional(),
    taskCount: z.number().int().nonnegative(),
  })
  .strict();

export const sessionCreateInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    agentId: z.string().min(1).max(32).optional(),
    title: z.string().min(1).max(200).optional(),
    mode: z.enum(["plan", "build"]).optional(),
  })
  .strict();

export const sessionListInputSchema = z
  .object({
    workspaceId: workspaceIdSchema.optional(),
  })
  .strict();

export const sessionListOutputSchema = z
  .object({
    sessions: z.array(sessionSummaryOutputSchema),
  })
  .strict();

export const sessionInfoInputSchema = z
  .object({
    sessionId: sessionIdSchema,
  })
  .strict();

export const sessionPromptInputSchema = z
  .object({
    sessionId: sessionIdSchema,
    prompt: z
      .string()
      .min(1, "prompt must not be empty")
      .max(16_384, "prompt must be at most 16384 characters")
      .refine((value) => !value.includes("\0"), "prompt must not contain NUL characters"),
    approvalId: z.string().min(1).max(128).optional(),
  })
  .strict();

const sessionMessageOutputSchema = z
  .object({
    taskId: taskIdSchema,
    status: taskStatusSchema,
    createdAt: z.string().min(1),
    output: z.string(),
    outputTruncated: z.boolean(),
    toolsUsed: z.array(z.string().min(1)).max(50),
    error: z
      .object({
        code: z.string().min(1),
        message: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

export const sessionMessagesInputSchema = z
  .object({
    sessionId: sessionIdSchema,
    cursor: z.string().min(1).max(512).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

export const sessionMessagesOutputSchema = z
  .object({
    messages: z.array(sessionMessageOutputSchema),
    nextCursor: z.string().min(1).optional(),
  })
  .strict();

export const sessionCloseInputSchema = z
  .object({
    sessionId: sessionIdSchema,
  })
  .strict();

export const sessionCloseOutputSchema = sessionSummaryOutputSchema;
