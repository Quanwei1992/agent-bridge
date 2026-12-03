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

export interface GitDiffResult {
  readonly workspaceId: string;
  readonly path?: string;
  readonly staged: boolean;
  readonly diff: string;
  readonly truncated: boolean;
}

export interface GitLogCommit {
  readonly hash: string;
  readonly author: string;
  readonly date: string;
  readonly subject: string;
}

export interface GitLogResult {
  readonly workspaceId: string;
  readonly path?: string;
  readonly commits: GitLogCommit[];
  readonly truncated: boolean;
}
