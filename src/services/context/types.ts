import type { SecurityConfig } from "../../config/schema.js";
import type { WorkspaceManager } from "../../core/workspace/index.js";
import type { WorkspacePermissions } from "../../core/workspace/types.js";
import type { FileService } from "../filesystem/file-service.js";
import type { GitService } from "../git/git-service.js";
import type { GitStatusResult } from "../git/types.js";

/** Default total content budget for one context response. */
export const CONTEXT_DEFAULT_MAX_BYTES = 65_536;

/** Maximum number of explicit files accepted by one context request. */
export const CONTEXT_MAX_EXPLICIT_FILES = 20;

/** Maximum number of recent tasks returned with the first page. */
export const CONTEXT_MAX_TASKS = 10;

export type ContextFileKind = "instructions" | "readme" | "explicit" | "other";

export type ContextFileSource = "ancestor" | "target" | "root" | "explicit";

/** A text file included in the context, always addressed workspace-relatively. */
export interface ContextFile {
  readonly relativePath: string;
  readonly kind: ContextFileKind;
  readonly content: string;
  readonly sha256: string;
  /** Full file size in bytes, even when `content` is truncated. */
  readonly size: number;
  /** True when FileService or the total budget truncated `content`. */
  readonly truncated: boolean;
  readonly source?: ContextFileSource;
}

/**
 * A per-file failure that did not abort the request. `path` is always a
 * workspace-relative path; messages are path-free.
 */
export interface ContextFileError {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

/** A Git status failure that did not abort the request. */
export interface ContextGitError {
  readonly code: string;
  readonly message: string;
}

/** Safe agent metadata; never contains prompts, commands, or paths. */
export interface ContextAgentInfo {
  readonly id: string;
  readonly name: string;
  readonly mode: "plan" | "build";
  readonly enabled: boolean;
  readonly available?: boolean;
}

/** Safe task metadata; prompts and output are intentionally absent. */
export interface ContextTask {
  readonly taskId: string;
  readonly status: string;
  readonly createdAt: string;
}

export interface ContextInput {
  /** Target directory relative to the workspace root; defaults to ".". */
  readonly path?: string;
  /** Collect AGENTS.md from the root down to the target directory. */
  readonly includeInstructions?: boolean;
  /** Collect root and target-directory README.md files. */
  readonly includeReadme?: boolean;
  /** Include read-only Git status when a GitService is configured. */
  readonly includeGitStatus?: boolean;
  /** Include bounded task metadata when a task callback is configured. */
  readonly includeTasks?: boolean;
  /** Explicit workspace-relative files; at most 20. */
  readonly files?: readonly string[];
  /** Total content budget for this response page; defaults to security.maxContextBytes. */
  readonly maxBytes?: number;
  /** Opaque cursor returned as `nextCursor` by a previous call. */
  readonly cursor?: string;
}

/**
 * Bounded workspace context. `gitStatus`, `gitError`, `agentInfo`, and `tasks`
 * are only populated on the first page (when `cursor` is absent). Later pages
 * contain only file content so pagination stays deterministic.
 */
export interface ContextWorkspaceSummary {
  readonly id: string;
  readonly name: string;
  readonly rootLabel: string;
  readonly permissions: WorkspacePermissions;
}

export interface ContextResult {
  readonly workspaceId: string;
  /** Normalized target directory, relative to the workspace root. */
  readonly path: string;
  /** Safe workspace configuration summary; first page only. */
  readonly workspace?: ContextWorkspaceSummary;
  readonly files: ContextFile[];
  /** Per-file failures such as missing, blocked, binary, or oversized files. */
  readonly fileErrors: ContextFileError[];
  readonly gitStatus?: GitStatusResult;
  readonly gitError?: ContextGitError;
  readonly agentInfo?: ContextAgentInfo[];
  readonly tasks?: ContextTask[];
  /** True when content was truncated or more files remain. */
  readonly truncated: boolean;
  /** Opaque cursor for the next page of files. */
  readonly nextCursor?: string;
  /** Total content bytes included in this response page. */
  readonly totalBytes: number;
}

export interface ContextServiceOptions {
  readonly workspaceManager: WorkspaceManager;
  readonly fileService: FileService;
  readonly gitService?: GitService;
  readonly security: SecurityConfig;
  readonly getAgentInfo?: () => ContextAgentInfo[];
  readonly getTasks?: (workspaceId: string) => ContextTask[];
  readonly now?: () => number;
}
