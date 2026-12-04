import * as z from "zod/v4";
import { WORKSPACE_ID_PATTERN } from "../../config/schema.js";

const MAX_PATH_LENGTH = 4096;
const SHA256_PATTERN = /^[a-fA-F0-9]{64}$/;

export const workspaceIdSchema = z
  .string()
  .regex(WORKSPACE_ID_PATTERN, "workspaceId must match ^[a-z0-9][a-z0-9_-]{0,63}$")
  .describe("Registered workspace id.");

export const relativePathSchema = z
  .string()
  .min(1, "path must not be empty")
  .max(MAX_PATH_LENGTH, `path must be at most ${MAX_PATH_LENGTH} characters`)
  .describe("Path relative to the workspace root; absolute paths are rejected.");

export const optionalRelativePathSchema = z
  .string()
  .min(1, "path must not be empty")
  .max(MAX_PATH_LENGTH, `path must be at most ${MAX_PATH_LENGTH} characters`)
  .optional()
  .describe("Optional path relative to the workspace root.");

export const sha256HexSchema = z
  .string()
  .regex(SHA256_PATTERN, "expectedHash must be 64 hexadecimal characters")
  .describe("SHA-256 hex digest of the current file content.");

const permissionPolicySchema = z.enum(["allow", "deny", "approval"]);

export const workspacePermissionsOutputSchema = z
  .object({
    filesystem: z
      .object({
        read: permissionPolicySchema,
        write: permissionPolicySchema,
        copy: permissionPolicySchema,
        move: permissionPolicySchema,
        delete: permissionPolicySchema,
      })
      .strict(),
    git: z
      .object({
        read: permissionPolicySchema,
        stage: permissionPolicySchema,
        commit: permissionPolicySchema,
      })
      .strict(),
    agent: z
      .object({
        plan: permissionPolicySchema,
        build: permissionPolicySchema,
      })
      .strict(),
    command: z
      .object({
        profiles: permissionPolicySchema,
        arbitrary: permissionPolicySchema,
      })
      .strict(),
    artifact: z
      .object({
        read: permissionPolicySchema,
        upload: permissionPolicySchema,
      })
      .strict(),
    desktop: z
      .object({
        create: permissionPolicySchema,
        draft: permissionPolicySchema,
        open: permissionPolicySchema,
        read: permissionPolicySchema,
      })
      .strict()
      .optional(),
  })
  .strict();

export const workspaceSummaryOutputSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    rootLabel: z.string().min(1),
    permissions: workspacePermissionsOutputSchema,
    available: z.boolean(),
    unavailableReason: z.string().min(1).optional(),
  })
  .strict();

// Inputs

export const workspaceInfoInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
  })
  .strict();

export const workspaceTreeInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    path: z
      .string()
      .min(1)
      .max(MAX_PATH_LENGTH)
      .default(".")
      .describe("Directory to list, relative to the workspace root."),
    depth: z
      .number()
      .int()
      .min(1)
      .max(5)
      .optional()
      .describe("Maximum directory depth (1-5, default 2)."),
    maxEntries: z
      .number()
      .int()
      .min(1)
      .max(2_000)
      .optional()
      .describe("Maximum number of entries to return (1-2000)."),
  })
  .strict();

export const fileReadInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    path: relativePathSchema,
    startLine: z
      .number()
      .int()
      .min(1)
      .max(1_000_000)
      .optional()
      .describe("First line to return (1-based, default 1)."),
    maxLines: z
      .number()
      .int()
      .min(1)
      .max(2_000)
      .optional()
      .describe("Maximum number of lines to return (1-2000, default 200)."),
  })
  .strict();

export const fileWriteInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    path: relativePathSchema,
    content: z.string().max(1_048_576).describe("Complete UTF-8 file content to write."),
    expectedHash: sha256HexSchema
      .optional()
      .describe(
        "Required when overwriting an existing file; obtain it from file_stat or file_read.",
      ),
    createParents: z
      .boolean()
      .optional()
      .describe("Create missing parent directories when the file does not exist."),
    approvalId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe("Local approval id when filesystem.write requires approval."),
  })
  .strict();

export const filePatchInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    path: relativePathSchema,
    expectedHash: sha256HexSchema,
    approvalId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe("Local approval id when filesystem.write requires approval."),
    edits: z
      .array(
        z
          .object({
            oldText: z
              .string()
              .min(1, "oldText must not be empty")
              .max(65_536)
              .describe("Exact literal text to find, including whitespace."),
            newText: z.string().max(65_536).describe("Exact literal replacement text."),
            replaceAll: z
              .boolean()
              .optional()
              .describe("Replace every match; without it, multiple matches are an error."),
          })
          .strict(),
      )
      .min(1)
      .max(50)
      .describe("Literal text replacements applied in order."),
  })
  .strict();

export const fileFindInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    pattern: z
      .string()
      .min(1)
      .max(200)
      .describe("Glob pattern matched against workspace-relative paths."),
    path: optionalRelativePathSchema.describe("Optional directory to search under."),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe("Maximum number of matches to return (1-500)."),
  })
  .strict();

export const fileSearchInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    query: z
      .string()
      .min(1)
      .max(200)
      .describe("Literal text to search for; regular expressions are not used."),
    path: optionalRelativePathSchema.describe("Optional directory to search under."),
    caseSensitive: z.boolean().optional().describe("Match case exactly (default false)."),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe("Maximum number of matches to return (1-200)."),
  })
  .strict();

export const fileStatInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    path: relativePathSchema,
    includeHash: z
      .boolean()
      .optional()
      .describe("Include the SHA-256 hash for regular files (default true)."),
  })
  .strict();

export const gitStatusInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
  })
  .strict();

export const gitDiffInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    path: optionalRelativePathSchema.describe("Optional path filter."),
    paths: z
      .array(relativePathSchema)
      .max(20)
      .optional()
      .describe("Additional workspace-relative path filters (at most 20)."),
    staged: z.boolean().optional().describe("Show staged changes instead of unstaged changes."),
    from: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("Optional left-side commit ref; requires to."),
    to: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("Optional right-side commit ref; requires from."),
    statOnly: z.boolean().optional().describe("Return --stat output instead of a full diff."),
    maxBytes: z
      .number()
      .int()
      .min(1_024)
      .max(1_048_576)
      .optional()
      .describe("Maximum diff output in bytes (1024-1048576)."),
  })
  .strict();

export const gitLogInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    path: optionalRelativePathSchema.describe("Optional path filter."),
    maxCount: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Maximum number of commits to return (1-100, default 20)."),
    ref: z.string().min(1).max(200).optional().describe("Optional commit ref; defaults to HEAD."),
    cursor: z
      .string()
      .min(1)
      .max(2_048)
      .optional()
      .describe("Opaque cursor returned as nextCursor by a previous call."),
    author: z.string().min(1).max(200).optional().describe("Literal author filter (fixed string)."),
  })
  .strict();

export const gitShowInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    ref: z.string().min(1).max(200).describe("Commit ref to read."),
    path: relativePathSchema.describe("Workspace-relative file path at that ref."),
    startLine: z.number().int().min(1).max(1_000_000).optional(),
    maxLines: z.number().int().min(1).max(2_000).optional(),
  })
  .strict();

export const gitBranchListInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
  })
  .strict();

// Outputs

export const workspaceListOutputSchema = z
  .object({
    workspaces: z.array(workspaceSummaryOutputSchema),
  })
  .strict();

export const workspaceInfoOutputSchema = workspaceSummaryOutputSchema;

const treeEntryOutputSchema = z
  .object({
    path: z.string().min(1),
    name: z.string().min(1),
    type: z.enum(["file", "directory", "symlink"]),
    size: z.number().int().nonnegative().optional(),
  })
  .strict();

export const workspaceTreeOutputSchema = z
  .object({
    workspaceId: z.string().min(1),
    path: z.string().min(1),
    entries: z.array(treeEntryOutputSchema),
    truncated: z.boolean(),
  })
  .strict();

export const fileReadOutputSchema = z
  .object({
    workspaceId: z.string().min(1),
    path: z.string().min(1),
    content: z.string(),
    startLine: z.number().int().positive(),
    endLine: z.number().int().nonnegative(),
    totalLines: z.number().int().nonnegative(),
    truncated: z.boolean(),
    sha256: z.string().min(1),
  })
  .strict();

export const fileWriteOutputSchema = z
  .object({
    workspaceId: z.string().min(1),
    path: z.string().min(1),
    created: z.boolean(),
    bytesWritten: z.number().int().nonnegative(),
    sha256: z.string().min(1),
  })
  .strict();

export const filePatchOutputSchema = z
  .object({
    workspaceId: z.string().min(1),
    path: z.string().min(1),
    bytesWritten: z.number().int().nonnegative(),
    sha256: z.string().min(1),
    editsApplied: z.number().int().nonnegative(),
    changed: z.boolean(),
  })
  .strict();

export const fileFindOutputSchema = z
  .object({
    workspaceId: z.string().min(1),
    path: z.string().min(1),
    pattern: z.string().min(1),
    results: z.array(
      z
        .object({
          path: z.string().min(1),
          size: z.number().int().nonnegative(),
          mtime: z.string().min(1),
        })
        .strict(),
    ),
    truncated: z.boolean(),
    scannedEntries: z.number().int().nonnegative(),
  })
  .strict();

export const fileSearchOutputSchema = z
  .object({
    workspaceId: z.string().min(1),
    path: z.string().min(1),
    query: z.string().min(1),
    results: z.array(
      z
        .object({
          path: z.string().min(1),
          line: z.number().int().positive(),
          column: z.number().int().positive(),
          preview: z.string(),
        })
        .strict(),
    ),
    truncated: z.boolean(),
    scannedFiles: z.number().int().nonnegative(),
  })
  .strict();

export const fileStatOutputSchema = z
  .object({
    workspaceId: z.string().min(1),
    path: z.string().min(1),
    type: z.enum(["file", "directory"]),
    size: z.number().int().nonnegative(),
    mtime: z.string().min(1),
    mode: z.number().int().nonnegative(),
    sha256: z.string().min(1).optional(),
  })
  .strict();

export const gitStatusOutputSchema = z
  .object({
    workspaceId: z.string().min(1),
    branch: z.string().min(1),
    ahead: z.number().int().nonnegative().optional(),
    behind: z.number().int().nonnegative().optional(),
    files: z.array(
      z
        .object({
          path: z.string().min(1),
          index: z.string().min(1),
          worktree: z.string().min(1),
          origPath: z.string().min(1).optional(),
        })
        .strict(),
    ),
  })
  .strict();

export const gitDiffOutputSchema = z
  .object({
    workspaceId: z.string().min(1),
    path: z.string().min(1).optional(),
    staged: z.boolean(),
    diff: z.string(),
    truncated: z.boolean(),
    statOnly: z.boolean().optional(),
  })
  .strict();

export const gitLogOutputSchema = z
  .object({
    workspaceId: z.string().min(1),
    path: z.string().min(1).optional(),
    commits: z.array(
      z
        .object({
          hash: z.string().min(1),
          author: z.string().min(1),
          date: z.string().min(1),
          subject: z.string(),
        })
        .strict(),
    ),
    truncated: z.boolean(),
    nextCursor: z.string().min(1).optional(),
  })
  .strict();

export const gitShowOutputSchema = z
  .object({
    workspaceId: z.string().min(1),
    ref: z.string().min(1),
    path: z.string().min(1),
    binary: z.boolean(),
    content: z.string().optional(),
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().nonnegative().optional(),
    totalLines: z.number().int().nonnegative().optional(),
    size: z.number().int().nonnegative().optional(),
    sha256: z.string().min(1).optional(),
    truncated: z.boolean(),
  })
  .strict();

const gitBranchInfoOutputSchema = z
  .object({
    name: z.string().min(1),
    oid: z.string().min(1),
    type: z.enum(["branch", "remote", "tag"]),
    upstream: z.string().min(1).optional(),
  })
  .strict();

export const gitBranchListOutputSchema = z
  .object({
    workspaceId: z.string().min(1),
    branches: z.array(gitBranchInfoOutputSchema),
    tags: z.array(gitBranchInfoOutputSchema),
    truncated: z.boolean(),
  })
  .strict();

export const agentIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "agentId must match ^[a-z0-9][a-z0-9_-]{0,31}$")
  .default("opencode")
  .describe("Registered agent adapter id (currently: opencode).");

export const taskIdSchema = z
  .string()
  .regex(/^task_[0-9a-f-]{36}$/, "taskId must be a task identifier returned by agent_run")
  .describe("Task id returned by agent_run.");

export const agentListOutputSchema = z
  .object({
    agents: z.array(
      z
        .object({
          id: z.string().min(1),
          name: z.string().min(1),
          mode: z.enum(["plan", "build"]),
          enabled: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();

export const agentRunInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    prompt: z
      .string()
      .min(1, "prompt must not be empty")
      .max(16_384, "prompt must be at most 16384 characters")
      .refine((value) => !value.includes("\0"), "prompt must not contain NUL characters")
      .describe(
        "Task instructions for the local agent. The agent runs in the workspace with the configured mode.",
      ),
    agentId: agentIdSchema.optional(),
    mode: z
      .enum(["plan", "build"])
      .optional()
      .describe("Optional per-task mode; defaults to the configured agent mode."),
    approvalId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe("Local approval id when the workspace requires approval for this mode."),
    idempotencyKey: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/)
      .optional()
      .describe("Optional idempotency key for safe client retries."),
  })
  .strict();

export const agentTaskSnapshotSchema = z
  .object({
    taskId: taskIdSchema,
    taskType: z.enum(["agent", "command"]).optional(),
    agentId: z.string().min(1),
    workspaceId: z.string().min(1),
    mode: z.enum(["plan", "build"]).optional(),
    sessionId: z.string().min(1).optional(),
    commandId: z.string().min(1).optional(),
    status: z.enum([
      "queued",
      "running",
      "awaiting_approval",
      "cancelling",
      "succeeded",
      "failed",
      "cancelled",
      "timed_out",
      "interrupted",
    ]),
    createdAt: z.string().min(1),
    queuedAt: z.string().min(1).optional(),
    startedAt: z.string().min(1).optional(),
    finishedAt: z.string().min(1).optional(),
    durationMs: z.number().int().nonnegative().optional(),
    output: z.string(),
    outputTruncated: z.boolean(),
    toolsUsed: z.array(z.string().min(1)).max(50),
    cancelRequested: z.boolean(),
    exitCode: z.number().int().optional(),
    error: z
      .object({
        code: z.string().min(1),
        message: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

export const agentTaskStatusInputSchema = z
  .object({
    taskId: taskIdSchema,
  })
  .strict();

export const agentTaskCancelInputSchema = z
  .object({
    taskId: taskIdSchema,
  })
  .strict();

export const TOOL_ANNOTATIONS = {
  readOnly: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  write: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  agentRun: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  agentCancel: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sessionWrite: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  sessionClose: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
} as const;
