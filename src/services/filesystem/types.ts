import type { SecurityConfig } from "../../config/schema.js";
import type { WorkspaceManager } from "../../core/workspace/index.js";
import { BridgeError } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";

export interface FileServiceOptions {
  readonly workspaceManager: WorkspaceManager;
  readonly security: SecurityConfig;
  readonly logger?: Logger;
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
  readonly currentHash?: string;
  readonly index?: number;
  readonly count?: number;
}

/**
 * File-service error with machine-readable details. It still extends
 * `BridgeError`, so existing CLI/MCP error handling continues to work.
 */
export class FileServiceError extends BridgeError {
  readonly details: FileServiceErrorDetails;

  constructor(message: string, code: string, details: FileServiceErrorDetails = {}) {
    super(message, { code });
    this.name = "FileServiceError";
    this.details = details;
  }
}
