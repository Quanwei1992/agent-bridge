import * as z from "zod/v4";

export const APPROVAL_ID_PATTERN =
  /^apr_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const APPROVAL_HASH_PATTERN = /^[0-9a-f]{64}$/;
export const APPROVAL_WORKSPACE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const approvalStatusSchema = z.enum(["pending", "approved", "denied", "expired", "used"]);

export type ApprovalStatus = z.output<typeof approvalStatusSchema>;

/**
 * Persisted approval request. Timestamps are ISO-8601 strings so the JSON file
 * remains readable and has no Date/reviver ambiguity.
 */
export const approvalRequestSchema = z
  .object({
    approvalId: z
      .string()
      .regex(APPROVAL_ID_PATTERN, "approvalId must match apr_<uuid>")
      .describe("Local approval id; a bearer secret for the CLI."),
    workspaceId: z
      .string()
      .regex(APPROVAL_WORKSPACE_ID_PATTERN, "workspaceId must match ^[a-z0-9][a-z0-9_-]{0,63}$"),
    operation: z.string().min(1).max(100),
    target: z.string().min(1).max(4_096),
    paramsHash: z.string().regex(APPROVAL_HASH_PATTERN, "paramsHash must be 64 hex characters"),
    riskSummary: z.string().min(1).max(500),
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    status: approvalStatusSchema,
    requestedBy: z.string().min(1).max(200).optional(),
    taskId: z.string().min(1).max(200).optional(),
    resolvedAt: z.iso.datetime().optional(),
    usedAt: z.iso.datetime().optional(),
  })
  .strict();

export type ApprovalRequest = z.output<typeof approvalRequestSchema>;

export interface CreateApprovalRequestInput {
  readonly workspaceId: string;
  readonly operation: string;
  /** Workspace-relative path or a safe operation summary; never absolute. */
  readonly target: string;
  /** Exactly one of params/paramsHash is normally provided. */
  readonly params?: unknown;
  readonly paramsHash?: string;
  readonly riskSummary: string;
  readonly requestedBy?: string;
  readonly taskId?: string;
  /** Defaults to the service TTL; bounded to 30..3600 seconds. */
  readonly ttlSeconds?: number;
}
