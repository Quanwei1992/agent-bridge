import type { SecurityConfig } from "../../config/schema.js";
import type { WorkspaceManager } from "../../core/workspace/index.js";
import type { Logger } from "../../shared/logger.js";

export interface GitServiceOptions {
  readonly workspaceManager: WorkspaceManager;
  readonly security: SecurityConfig;
  readonly logger?: Logger;
}

export interface GitStatusFile {
  readonly path: string;
  readonly index: string;
  readonly worktree: string;
  readonly origPath?: string;
}

export interface GitStatusResult {
  readonly workspaceId: string;
  readonly branch: string;
  readonly ahead?: number;
  readonly behind?: number;
  readonly files: GitStatusFile[];
}

export interface GitDiffInput {
  readonly path?: string;
  readonly staged?: boolean;
  readonly maxBytes?: number;
  /** Full commit reference for the left side; requires `to`. */
  readonly from?: string;
  /** Full commit reference for the right side; requires `from`. */
  readonly to?: string;
  readonly statOnly?: boolean;
  /** Additional workspace-relative path filters (at most 20). */
  readonly paths?: readonly string[];
}

export interface GitDiffResult {
  readonly workspaceId: string;
  readonly path?: string;
  readonly staged: boolean;
  readonly diff: string;
  readonly truncated: boolean;
  readonly statOnly?: boolean;
}

export interface GitLogCommit {
  readonly hash: string;
  readonly author: string;
  readonly date: string;
  readonly subject: string;
}

export interface GitLogInput {
  readonly path?: string;
  readonly maxCount?: number;
  readonly ref?: string;
  /** Opaque cursor; keep the same ref/path/author/maxCount filters between pages. */
  readonly cursor?: string;
  readonly author?: string;
}

export interface GitLogResult {
  readonly workspaceId: string;
  readonly path?: string;
  readonly commits: GitLogCommit[];
  readonly truncated: boolean;
  readonly nextCursor?: string;
}

export interface GitShowInput {
  readonly ref: string;
  readonly path: string;
  readonly startLine?: number;
  readonly maxLines?: number;
}

export interface GitShowResult {
  readonly workspaceId: string;
  /** The fully resolved commit object id. */
  readonly ref: string;
  readonly path: string;
  readonly binary: boolean;
  readonly content?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly totalLines?: number;
  readonly size?: number;
  readonly sha256?: string;
  readonly truncated: boolean;
}

export type GitRefType = "branch" | "remote" | "tag";

export interface GitBranchInfo {
  readonly name: string;
  readonly oid: string;
  /** Ref kind; annotated tag objects are still reported as `type: "tag"`. */
  readonly type: GitRefType;
  /** Short upstream ref name, for example `origin/main`. */
  readonly upstream?: string;
}

export interface GitBranchListResult {
  readonly workspaceId: string;
  readonly branches: GitBranchInfo[];
  readonly tags: GitBranchInfo[];
  readonly truncated: boolean;
}
