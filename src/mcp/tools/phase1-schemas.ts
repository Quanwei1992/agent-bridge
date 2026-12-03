import * as z from "zod/v4";
import {
  gitStatusOutputSchema,
  relativePathSchema,
  sha256HexSchema,
  workspaceIdSchema,
  workspacePermissionsOutputSchema,
} from "./schemas.js";

const MAX_PATH_LENGTH = 4096;

export const workspaceStatusInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    includeTasks: z
      .boolean()
      .optional()
      .describe("Include a small count of tasks associated with the workspace."),
  })
  .strict();

export const workspaceTaskSummaryOutputSchema = z
  .object({
    running: z.number().int().nonnegative(),
    other: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  })
  .strict();

export const workspaceStatusOutputSchema = z
  .object({
    workspaceId: z.string().min(1),
    name: z.string().min(1),
    rootLabel: z.string().min(1),
    available: z.boolean(),
    unavailableReason: z.string().min(1).optional(),
    permissions: workspacePermissionsOutputSchema.optional(),
    taskSummary: workspaceTaskSummaryOutputSchema.optional(),
    checkedAt: z.string().min(1),
  })
  .strict();

const contextFileKindSchema = z.enum(["instructions", "readme", "explicit", "other"]);
const contextFileSourceSchema = z.enum(["ancestor", "target", "root", "explicit"]);

export const workspaceContextInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    path: z
      .string()
      .min(1)
      .max(MAX_PATH_LENGTH)
      .default(".")
      .describe("Target directory relative to the workspace root."),
    includeInstructions: z
      .boolean()
      .optional()
      .describe("Collect AGENTS.md from the root down to the target directory (default true)."),
    includeReadme: z
      .boolean()
      .optional()
      .describe("Collect root and target-directory README.md files (default true)."),
    includeGitStatus: z
      .boolean()
      .optional()
      .describe("Include read-only Git status when the workspace is a Git repository."),
    includeTasks: z
      .boolean()
      .optional()
      .describe("Include bounded task metadata for the workspace."),
    files: z
      .array(z.string().min(1).max(MAX_PATH_LENGTH))
      .max(20)
      .optional()
      .describe("Additional workspace-relative files to include."),
    maxBytes: z
      .number()
      .int()
      .min(1)
      .max(1_048_576)
      .optional()
      .describe("Total content budget for this page."),
    cursor: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe("Opaque cursor returned as nextCursor by a previous call."),
  })
  .strict();

const contextWorkspaceOutputSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    rootLabel: z.string().min(1),
    permissions: workspacePermissionsOutputSchema,
  })
  .strict();

const contextFileOutputSchema = z
  .object({
    relativePath: z.string().min(1),
    kind: contextFileKindSchema,
    content: z.string(),
    sha256: z.string().min(1),
    size: z.number().int().nonnegative(),
    truncated: z.boolean(),
    source: contextFileSourceSchema.optional(),
  })
  .strict();

const contextFileErrorOutputSchema = z
  .object({
    path: z.string().min(1),
    code: z.string().min(1),
    message: z.string().min(1),
  })
  .strict();

const contextGitErrorOutputSchema = z
  .object({
    code: z.string().min(1),
    message: z.string().min(1),
  })
  .strict();

const contextAgentInfoOutputSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    mode: z.enum(["plan", "build"]),
    enabled: z.boolean(),
    available: z.boolean().optional(),
  })
  .strict();

const contextTaskOutputSchema = z
  .object({
    taskId: z.string().min(1),
    status: z.string().min(1),
    createdAt: z.string().min(1),
  })
  .strict();

export const workspaceContextOutputSchema = z
  .object({
    workspaceId: z.string().min(1),
    path: z.string().min(1),
    workspace: contextWorkspaceOutputSchema.optional(),
    files: z.array(contextFileOutputSchema),
    fileErrors: z.array(contextFileErrorOutputSchema),
    gitStatus: gitStatusOutputSchema.optional(),
    gitError: contextGitErrorOutputSchema.optional(),
    agentInfo: z.array(contextAgentInfoOutputSchema).optional(),
    tasks: z.array(contextTaskOutputSchema).optional(),
    truncated: z.boolean(),
    nextCursor: z.string().min(1).optional(),
    totalBytes: z.number().int().nonnegative(),
  })
  .strict();

export const fileReadBatchInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    files: z
      .array(
        z
          .object({
            path: relativePathSchema,
            startLine: z.number().int().min(1).max(1_000_000).optional(),
            maxLines: z.number().int().min(1).max(2_000).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(50)
      .describe("Files to read in one bounded batch (at most 50)."),
    maxBytes: z
      .number()
      .int()
      .min(1)
      .max(1_048_576)
      .optional()
      .describe("Total returned content budget; further files are marked truncated."),
  })
  .strict();

const fileReadBatchEntryOutputSchema = z
  .object({
    path: z.string().min(1),
    content: z.string().optional(),
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().nonnegative().optional(),
    totalLines: z.number().int().nonnegative().optional(),
    truncated: z.boolean(),
    sha256: z.string().min(1).optional(),
    size: z.number().int().nonnegative().optional(),
    encoding: z.literal("utf-8"),
    error: z
      .object({
        code: z.string().min(1),
        message: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

export const fileReadBatchOutputSchema = z
  .object({
    workspaceId: z.string().min(1),
    files: z.array(fileReadBatchEntryOutputSchema),
    totalBytes: z.number().int().nonnegative(),
    maxBytes: z.number().int().nonnegative(),
    truncated: z.boolean(),
  })
  .strict();

const patchEditInputSchema = z
  .object({
    oldText: z.string().min(1).max(65_536),
    newText: z.string().max(65_536),
    replaceAll: z.boolean().optional(),
  })
  .strict();

const fileWriteChangeInputSchema = z
  .object({
    type: z.literal("write"),
    path: relativePathSchema,
    content: z.string().max(8_388_608),
    expectedHash: sha256HexSchema.optional(),
  })
  .strict();

const filePatchChangeInputSchema = z
  .object({
    type: z.literal("patch"),
    path: relativePathSchema,
    expectedHash: sha256HexSchema,
    edits: z.array(patchEditInputSchema).min(1).max(50),
  })
  .strict();

const fileCopyChangeInputSchema = z
  .object({
    type: z.literal("copy"),
    source: relativePathSchema,
    destination: relativePathSchema,
    overwrite: z.boolean().optional(),
    expectedHash: sha256HexSchema.optional(),
  })
  .strict();

const fileMoveChangeInputSchema = z
  .object({
    type: z.literal("move"),
    source: relativePathSchema,
    destination: relativePathSchema,
    expectedHash: sha256HexSchema,
    overwrite: z.boolean().optional(),
    destinationExpectedHash: sha256HexSchema.optional(),
  })
  .strict();

const fileDeleteChangeInputSchema = z
  .object({
    type: z.literal("delete"),
    path: relativePathSchema,
    expectedHash: sha256HexSchema,
  })
  .strict();

const fileChangeInputSchema = z.discriminatedUnion("type", [
  fileWriteChangeInputSchema,
  filePatchChangeInputSchema,
  fileCopyChangeInputSchema,
  fileMoveChangeInputSchema,
  fileDeleteChangeInputSchema,
]);

export const fileApplyChangesInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    changes: z
      .array(fileChangeInputSchema)
      .min(1)
      .max(200)
      .describe("Ordered changes; the whole set is preflighted before writing."),
    dryRun: z.boolean().optional().describe("Return the plan without writing anything."),
    approvalId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe("Local approval id returned by APPROVAL_REQUIRED."),
  })
  .strict();

const changeSetEntryStatusSchema = z.enum([
  "would_apply",
  "unchanged",
  "applied",
  "skipped",
  "failed",
  "conflict",
]);

const changeSetAppliedEntryOutputSchema = z
  .object({
    index: z.number().int().nonnegative(),
    type: z.enum(["write", "patch", "copy", "move", "delete"]),
    status: changeSetEntryStatusSchema,
    path: z.string().min(1),
    sourcePath: z.string().min(1).optional(),
    destinationPath: z.string().min(1).optional(),
    bytesWritten: z.number().int().nonnegative().optional(),
    sha256: z.string().min(1).optional(),
    error: z
      .object({
        code: z.string().min(1),
        message: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

const changeSetConflictOutputSchema = z
  .object({
    index: z.number().int().nonnegative(),
    code: z.string().min(1),
    message: z.string().min(1),
    path: z.string().min(1).optional(),
  })
  .strict();

export const fileApplyChangesOutputSchema = z
  .object({
    transactionId: z.string().min(1),
    dryRun: z.boolean(),
    paramsHash: z.string().min(1),
    approvalRequired: z.boolean(),
    wouldChange: z.boolean(),
    applied: z.array(changeSetAppliedEntryOutputSchema),
    conflicts: z.array(changeSetConflictOutputSchema),
    truncated: z.boolean(),
  })
  .strict();
