import type { SecurityConfig } from "../../config/schema.js";
import type { WorkspaceManager } from "../../core/workspace/index.js";
import { BridgeError } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import type { FileService } from "./file-service.js";

export type ChangeSetOperation = "write" | "patch" | "copy" | "move" | "delete";

/** Policy operations deliberately collapse `patch` into `write`. */
export type ChangeSetPolicyOperation = "write" | "copy" | "move" | "delete";

export type ChangeSetApprovalDecision = "allow" | "deny" | "approval";

export interface ChangeSetPolicy {
  /**
   * Decide whether an operation is allowed immediately, denied, or needs an
   * approval. The service never hardcodes allowed operations.
   */
  decide(
    workspaceId: string,
    operation: ChangeSetPolicyOperation,
    relativePath: string,
  ): Promise<ChangeSetApprovalDecision>;

  /** Create a pending approval request; returns its opaque id. */
  createApproval(input: {
    workspaceId: string;
    operation: string;
    target: string;
    paramsHash: string;
    riskSummary: string;
  }): Promise<string>;

  /**
   * Verify and consume an approval for the exact change-set parameters. Throws
   * a BridgeError when the approval is missing, expired, used, or for a
   * different paramsHash.
   */
  consumeApproval(approvalId: string, paramsHash: string): Promise<void>;
}

export interface WriteChange {
  readonly type: "write";
  readonly path: string;
  readonly content: string;
  readonly expectedHash?: string;
}

export interface PatchChange {
  readonly type: "patch";
  readonly path: string;
  readonly expectedHash: string;
  readonly edits: Array<{ oldText: string; newText: string; replaceAll?: boolean }>;
}

export interface CopyChange {
  readonly type: "copy";
  readonly source: string;
  readonly destination: string;
  readonly overwrite?: boolean;
  /** Destination hash when `overwrite` is true and the destination exists. */
  readonly expectedHash?: string;
}

export interface MoveChange {
  readonly type: "move";
  readonly source: string;
  readonly destination: string;
  /** Source hash. */
  readonly expectedHash: string;
  readonly overwrite?: boolean;
  /** Destination hash when `overwrite` is true and the destination exists. */
  readonly destinationExpectedHash?: string;
}

export interface DeleteChange {
  readonly type: "delete";
  readonly path: string;
  readonly expectedHash: string;
}

export type Change = WriteChange | PatchChange | CopyChange | MoveChange | DeleteChange;

export interface ChangeSetInput {
  readonly workspaceId: string;
  readonly changes: Change[];
  readonly dryRun?: boolean;
  readonly approvalId?: string;
}

export interface ChangeSetOptions {
  readonly workspaceManager: WorkspaceManager;
  readonly fileService: FileService;
  readonly security: SecurityConfig;
  /** Journal and trash root; never exposed in results. */
  readonly dataDir: string;
  readonly policy: ChangeSetPolicy;
  readonly logger?: Logger;
  readonly now?: () => number;
  /** Test-only fault injection: fail after this many applied changes. */
  readonly failAfter?: number;
}

export type ChangeSetEntryStatus =
  | "would_apply"
  | "unchanged"
  | "applied"
  | "skipped"
  | "failed"
  | "conflict";

export interface ChangeSetAppliedEntry {
  readonly index: number;
  readonly type: ChangeSetOperation;
  readonly status: ChangeSetEntryStatus;
  readonly path: string;
  readonly sourcePath?: string;
  readonly destinationPath?: string;
  readonly bytesWritten?: number;
  readonly sha256?: string;
  readonly error?: {
    readonly code: string;
    readonly message: string;
  };
}

export interface ChangeSetConflict {
  readonly index: number;
  readonly code: string;
  readonly message: string;
  readonly path?: string;
}

export interface ChangeSetResult {
  readonly transactionId: string;
  readonly dryRun: boolean;
  readonly paramsHash: string;
  readonly approvalRequired: boolean;
  readonly wouldChange: boolean;
  readonly applied: ChangeSetAppliedEntry[];
  readonly conflicts: ChangeSetConflict[];
  readonly truncated: boolean;
}

export interface ChangeSetRecoveryFailure {
  readonly transactionId: string;
  readonly message: string;
}

export interface ChangeSetRecoveryResult {
  readonly recovered: string[];
  readonly failed: ChangeSetRecoveryFailure[];
  readonly cleaned: string[];
}

export interface ChangeSetErrorDetails {
  readonly [key: string]: unknown;
  readonly approvalId?: string;
  readonly paramsHash?: string;
  readonly conflicts?: ChangeSetConflict[];
  readonly transactionId?: string;
  readonly txnId?: string;
  readonly applied?: ChangeSetAppliedEntry[];
  readonly limit?: number;
  readonly index?: number;
  readonly count?: number;
  readonly currentHash?: string;
}

/**
 * Expected change-set failure. `details` is safe to expose through MCP: it only
 * carries transaction ids, approval ids, hashes and workspace-relative paths.
 */
export class ChangeSetError extends BridgeError {
  override readonly details: ChangeSetErrorDetails;

  constructor(message: string, code: string, details: ChangeSetErrorDetails = {}, cause?: unknown) {
    super(message, cause === undefined ? { code, details } : { code, details, cause });
    this.name = "ChangeSetError";
    this.details = details;
  }
}
