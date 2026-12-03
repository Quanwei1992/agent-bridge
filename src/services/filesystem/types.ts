import type { ApprovalService } from "../../approval/service.js";
import type { SecurityConfig } from "../../config/schema.js";
import type { WorkspaceManager } from "../../core/workspace/index.js";
import { BridgeError } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";

export interface FileServiceOptions {
  readonly workspaceManager: WorkspaceManager;
  readonly security: SecurityConfig;
  readonly logger?: Logger;
  /** Local one-shot approvals for direct file_write/file_patch operations. */
  readonly approvals?: ApprovalService;
  readonly approvalsEnabled?: boolean;
}

export interface WorkspaceTreeEntry {
  readonly path: string;
  readonly name: string;
  readonly type: "file" | "directory" | "symlink";
  readonly size?: number;
}

export interface WorkspaceTreeResult {
  readonly workspaceId: string;
  readonly path: string;
  readonly entries: WorkspaceTreeEntry[];
  readonly truncated: boolean;
}

export interface FileReadResult {
  readonly workspaceId: string;
  readonly path: string;
  readonly content: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly truncated: boolean;
  readonly sha256: string;
}

/** One requested file in a bounded batch read. */
export interface FileReadBatchRequest {
  readonly path: string;
  readonly startLine?: number;
  readonly maxLines?: number;
}

export interface FileReadBatchInput {
  readonly files: FileReadBatchRequest[];
  /** Total content budget; clamped to `security.maxOutputBytes`. */
  readonly maxBytes?: number;
}

export interface FileReadBatchEntry {
  readonly path: string;
  readonly content?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly totalLines?: number;
  readonly truncated: boolean;
  readonly sha256?: string;
  readonly size?: number;
  readonly encoding: "utf-8";
  readonly error?: {
    readonly code: string;
    readonly message: string;
  };
}

/**
 * Batch read result. `files` contains entries up to the first file that does not
 * fit the remaining byte budget; `truncated` then reports that later files were
 * not read. Every returned path is workspace-relative.
 */
export interface FileReadBatchResult {
  readonly workspaceId: string;
  readonly files: FileReadBatchEntry[];
  readonly totalBytes: number;
  readonly maxBytes: number;
  readonly truncated: boolean;
}

export interface FileWriteResult {
  readonly workspaceId: string;
  readonly path: string;
  readonly created: boolean;
  readonly bytesWritten: number;
  readonly sha256: string;
}

export interface FilePatchResult {
  readonly workspaceId: string;
  readonly path: string;
  readonly bytesWritten: number;
  readonly sha256: string;
  readonly editsApplied: number;
  readonly changed: boolean;
}

export interface FileFindResult {
  readonly workspaceId: string;
  readonly path: string;
  readonly pattern: string;
  readonly results: Array<{ path: string; size: number; mtime: string }>;
  readonly truncated: boolean;
  readonly scannedEntries: number;
}

export interface FileSearchResult {
  readonly workspaceId: string;
  readonly path: string;
  readonly query: string;
  readonly results: Array<{ path: string; line: number; column: number; preview: string }>;
  readonly truncated: boolean;
  readonly scannedFiles: number;
}

export interface FileStatResult {
  readonly workspaceId: string;
  readonly path: string;
  readonly type: "file" | "directory";
  readonly size: number;
  readonly mtime: string;
  readonly mode: number;
  readonly sha256?: string;
}

export interface FileServiceErrorDetails {
  readonly [key: string]: unknown;
  readonly currentHash?: string;
  readonly index?: number;
  readonly count?: number;
}

/**
 * File-service error with machine-readable details. It still extends
 * `BridgeError`, so existing CLI/MCP error handling continues to work.
 */
export class FileServiceError extends BridgeError {
  override readonly details: FileServiceErrorDetails;

  constructor(message: string, code: string, details: FileServiceErrorDetails = {}) {
    super(message, { code, details });
    this.name = "FileServiceError";
    this.details = details;
  }
}
