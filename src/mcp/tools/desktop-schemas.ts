import * as z from "zod/v4";
import { workspaceIdSchema } from "./schemas.js";

const nativeSessionIdSchema = z
  .string()
  .regex(
    /^ses[A-Za-z0-9._-]{1,255}$/,
    "nativeSessionId must match the OpenCode native session id format",
  )
  .describe("OpenCode native session id (ses_...), not a Bridge ags_ session id.");

const handoffIdSchema = z
  .string()
  .regex(
    /^hof_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    "handoffId must match hof_<uuid>",
  );

const messageIdSchema = z
  .string()
  .regex(/^msg_[A-Za-z0-9._-]{1,255}$/, "queuedInputId must match msg_...");

const contentTypeSchema = z.enum(["prompt", "plan"]);
const handoffStrategySchema = z.enum(["native_queue", "desktop_draft", "auto"]);
const handoffKindSchema = z.enum(["native_queue", "desktop_draft", "file", "manual"]);
const handoffStatusSchema = z.enum(["completed", "partially_completed", "unsupported", "failed"]);
const capabilityStateSchema = z.enum(["supported", "partial", "unsupported", "unverified"]);

export const desktopCapabilitiesSchema = z
  .object({
    nativeSessionCreate: capabilityStateSchema,
    nativeSessionRead: capabilityStateSchema,
    queuedInput: capabilityStateSchema,
    composerDraftExistingSession: capabilityStateSchema,
    composerDraftNewSession: capabilityStateSchema,
    desktopOpen: capabilityStateSchema,
    desktopOpenConfirmed: capabilityStateSchema,
  })
  .strict();

export const desktopProbeOutputSchema = z
  .object({
    configured: z.boolean(),
    available: z.boolean(),
    serverConnected: z.boolean(),
    version: z.string().min(1).optional(),
    stale: z.boolean(),
    errorCode: z.string().min(1).optional(),
    capabilities: desktopCapabilitiesSchema,
    warnings: z.array(z.string().min(1).max(500)).max(20),
    checkedAt: z.string().min(1),
  })
  .strict();

const fallbackSchema = z
  .object({
    type: z.enum(["file", "manual", "none"]),
    path: z.string().min(1).max(2048).optional(),
    instructions: z.string().min(1).max(2000).optional(),
  })
  .strict();

const handoffStepsSchema = z
  .object({
    serverConnected: z.boolean(),
    workspaceMatched: z.boolean(),
    sessionCreated: z.boolean(),
    queuedInputWritten: z.boolean(),
    draftWritten: z.boolean(),
    desktopNavigationRequested: z.boolean(),
    desktopOpened: z.boolean(),
    executionTriggered: z.literal(false),
  })
  .strict();

const nativeTimeSchema = z
  .object({
    created: z.number().optional(),
    updated: z.number().optional(),
    busy: z.number().optional(),
    idle: z.number().optional(),
    viewed: z.number().optional(),
    archived: z.number().optional(),
  })
  .strict();

const nativeModelSchema = z
  .object({
    id: z.string(),
    providerID: z.string(),
    variant: z.string().optional(),
  })
  .strict();

const nativeMessageSchema = z
  .object({
    id: z.string().min(1),
    type: z.literal("assistant"),
    createdAt: z.string().min(1),
    text: z.string().optional(),
    tools: z.array(z.string().min(1)).max(50).optional(),
    finish: z.string().min(1).optional(),
    errorCode: z.string().min(1).optional(),
  })
  .strict();

const inboxItemSchema = z
  .object({
    id: z.string().min(1),
    type: z.string().min(1),
    delivery: z.enum(["steer", "queue"]),
  })
  .strict();

export const desktopStatusInputSchema = z
  .object({
    workspaceId: workspaceIdSchema.optional(),
  })
  .strict();

export const desktopStatusOutputSchema = z
  .object({
    configured: z.boolean(),
    available: z.boolean(),
    server: z
      .object({
        discovered: z.boolean(),
        connected: z.boolean(),
        version: z.string().min(1).optional(),
        stale: z.boolean(),
        errorCode: z.string().min(1).optional(),
      })
      .strict(),
    desktop: z
      .object({
        executableDetected: z.boolean(),
        protocolRegistered: z.enum(["unknown", "likely", "no"]),
        running: z.boolean(),
      })
      .strict(),
    workspace: z
      .object({
        workspaceId: z.string().min(1),
        projectMatched: z.boolean(),
        projectId: z.string().min(1).optional(),
        projectHintId: z.string().min(1).optional(),
        projectSource: z.enum(["location", "project-list"]).optional(),
        projectStale: z.boolean().optional(),
        projectAmbiguous: z.boolean().optional(),
      })
      .strict()
      .optional(),
    capabilities: desktopCapabilitiesSchema,
    strategy: z
      .object({
        preferred: handoffKindSchema,
        editableComposerDraft: z.boolean(),
        navigationConfirmation: z.boolean(),
      })
      .strict(),
    warnings: z.array(z.string().min(1).max(500)).max(20),
    checkedAt: z.string().min(1),
  })
  .strict();

export const nativeSessionCreateInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    title: z.string().min(1).max(200),
    idempotencyKey: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/)
      .optional(),
    approvalId: z.string().min(1).max(128).optional(),
  })
  .strict();

export const nativeSessionCreateOutputSchema = z
  .object({
    nativeSessionId: nativeSessionIdSchema,
    workspaceId: z.string().min(1),
    title: z.string().min(1).max(200),
    createdAt: z.string().min(1),
    warnings: z.array(z.string().min(1).max(500)).max(20),
    executionTriggered: z.literal(false),
  })
  .strict();

export const nativeSessionSetDraftInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    nativeSessionId: nativeSessionIdSchema.optional(),
    content: z.string().min(1).max(200_000),
    contentType: contentTypeSchema.optional(),
    overwriteDraft: z.boolean().optional(),
    idempotencyKey: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/)
      .optional(),
    approvalId: z.string().min(1).max(128).optional(),
  })
  .strict();

export const nativeSessionSetDraftOutputSchema = z
  .object({
    handoffId: handoffIdSchema,
    nativeSessionId: nativeSessionIdSchema.optional(),
    workspaceId: z.string().min(1),
    writeMode: z.enum(["queued_input", "composer_draft", "none"]),
    status: handoffStatusSchema,
    queuedInputId: messageIdSchema.optional(),
    draftWritten: z.boolean(),
    executionTriggered: z.literal(false),
    warnings: z.array(z.string().min(1).max(500)).max(20),
    fallback: fallbackSchema.optional(),
  })
  .strict();

export const nativeSessionOpenInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    nativeSessionId: nativeSessionIdSchema,
    approvalId: z.string().min(1).max(128).optional(),
  })
  .strict();

export const nativeSessionOpenOutputSchema = z
  .object({
    nativeSessionId: nativeSessionIdSchema,
    workspaceId: z.string().min(1),
    navigationRequested: z.boolean(),
    desktopOpened: z.boolean(),
    confirmed: z.boolean(),
    confirmation: z.literal("unavailable"),
    warnings: z.array(z.string().min(1).max(500)).max(20),
  })
  .strict();

export const nativeSessionInfoInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    nativeSessionId: nativeSessionIdSchema.optional(),
    handoffId: handoffIdSchema.optional(),
    includeMessages: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).optional(),
    cursor: z.string().min(1).max(2048).optional(),
  })
  .strict()
  .refine((value) => value.nativeSessionId !== undefined || value.handoffId !== undefined, {
    message: "nativeSessionId or handoffId is required",
  });

export const nativeSessionInfoOutputSchema = z
  .object({
    nativeSessionId: nativeSessionIdSchema,
    workspaceId: z.string().min(1),
    title: z.string().min(1),
    status: z.enum(["idle", "busy", "retry", "unknown"]),
    outcome: z.enum(["succeeded", "failed", "interrupted"]).optional(),
    time: nativeTimeSchema,
    agent: z.string().min(1).optional(),
    model: nativeModelSchema.optional(),
    project: z
      .object({
        id: z.string().min(1),
        rootLabel: z.string().min(1),
      })
      .strict()
      .optional(),
    messages: z.array(nativeMessageSchema).max(50).optional(),
    nextCursor: z.string().min(1).optional(),
    inbox: z
      .object({
        count: z.number().int().nonnegative(),
        items: z.array(inboxItemSchema).max(200),
      })
      .strict(),
    executionTriggered: z.literal(false),
    warnings: z.array(z.string().min(1).max(500)).max(20),
  })
  .strict();

export const nativeSessionHandoffInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    title: z.string().min(1).max(200),
    content: z.string().min(1).max(200_000),
    contentType: contentTypeSchema.optional(),
    strategy: handoffStrategySchema.optional(),
    nativeSessionId: nativeSessionIdSchema.optional(),
    openInDesktop: z.boolean().optional(),
    overwriteDraft: z.boolean().optional(),
    idempotencyKey: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/)
      .optional(),
    approvalId: z.string().min(1).max(128).optional(),
  })
  .strict();

export const nativeSessionHandoffOutputSchema = z
  .object({
    handoffId: handoffIdSchema,
    workspaceId: z.string().min(1),
    nativeSessionId: nativeSessionIdSchema.optional(),
    title: z.string().min(1).max(200),
    handoffKind: handoffKindSchema,
    status: handoffStatusSchema,
    steps: handoffStepsSchema,
    warnings: z.array(z.string().min(1).max(500)).max(20),
    fallback: fallbackSchema.optional(),
  })
  .strict();
