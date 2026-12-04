import { realpathSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, parse } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { BridgeConfig, WorkspaceConfig } from "../../config/schema.js";
import { BridgeError, isErrnoError } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import type { ResolvedWorkspace, WorkspacePermissions, WorkspaceSummary } from "./types.js";

interface WorkspaceEntry {
  readonly config: WorkspaceConfig;
  readonly name: string;
  readonly rootLabel: string;
  readonly permissions: WorkspacePermissions;
  readonly canonicalRoot?: string;
  readonly unavailableReason?: string;
}

function clonePermissions(permissions: WorkspacePermissions): WorkspacePermissions {
  return {
    filesystem: {
      read: permissions.filesystem.read,
      write: permissions.filesystem.write,
      copy: permissions.filesystem.copy,
      move: permissions.filesystem.move,
      delete: permissions.filesystem.delete,
    },
    git: {
      read: permissions.git.read,
      stage: permissions.git.stage,
      commit: permissions.git.commit,
    },
    agent: { plan: permissions.agent.plan, build: permissions.agent.build },
    command: { profiles: permissions.command.profiles, arbitrary: permissions.command.arbitrary },
    artifact: { read: permissions.artifact.read, upload: permissions.artifact.upload },
    desktop: {
      create: permissions.desktop.create,
      draft: permissions.desktop.draft,
      open: permissions.desktop.open,
      read: permissions.desktop.read,
    },
  };
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * Maps filesystem errors to short, path-free reasons. MCP-facing summaries must
 * not leak absolute paths or OS error text that may embed them.
 */
function unavailableReason(error: unknown): string {
  if (isErrnoError(error, "ENOENT")) return "path does not exist";
  if (isErrnoError(error, "ENOTDIR")) return "path is not a directory";
  if (isErrnoError(error, "EACCES") || isErrnoError(error, "EPERM")) {
    return "path is not accessible";
  }
  return "path could not be resolved";
}

/**
 * Loads registered workspaces and re-validates the configured path before every
 * operation. Availability is captured at construction; `require()` detects a
 * path that moved or now resolves to a different canonical location.
 */
export class WorkspaceManager {
  private entries = new Map<string, WorkspaceEntry>();
  private readonly logger?: Logger;

  constructor(config: BridgeConfig, logger?: Logger) {
    this.logger = logger;
    this.applyConfig(config);
  }

  /**
   * Replaces the in-memory workspace snapshot with a freshly validated config.
   * All dependent services hold this manager instance, so a UI edit becomes
   * visible to subsequent file/Git/Agent calls without a process restart.
   */
  applyConfig(config: BridgeConfig): void {
    const next = new Map<string, WorkspaceEntry>();
    for (const workspace of config.workspaces) {
      const entry = loadWorkspace(workspace);
      next.set(workspace.id, entry);

      if (entry.canonicalRoot === undefined) {
        this.logger?.warn("workspace unavailable", {
          id: workspace.id,
          reason: entry.unavailableReason ?? "path could not be resolved",
        });
      }
    }

    this.entries = next;
    this.logger?.info("workspace config applied", { workspaces: next.size });
  }

  /** Configured path captured by the current snapshot; admin/diagnostic use. */
  configuredPath(id: string): string | undefined {
    return this.entries.get(id)?.config.path;
  }

  /**
   * True when the loaded entry has the same configured path, derived name and
   * permissions as the supplied parsed workspace. Unlike `require()`, this also
   * works for a workspace that was unavailable at load time.
   */
  matchesConfig(workspace: WorkspaceConfig): boolean {
    const entry = this.entries.get(workspace.id);
    if (entry === undefined) return false;
    return (
      samePath(entry.config.path, workspace.path) &&
      entry.name === (workspace.name ?? (basename(workspace.path) || workspace.id)) &&
      isDeepStrictEqual(entry.permissions, workspace.permissions)
    );
  }

  /** MCP-facing summaries; never includes absolute paths. */
  list(): WorkspaceSummary[] {
    return [...this.entries.values()].map((entry) => {
      const summary: WorkspaceSummary = {
        id: entry.config.id,
        name: entry.name,
        rootLabel: entry.rootLabel,
        permissions: clonePermissions(entry.permissions),
        available: entry.canonicalRoot !== undefined,
      };

      return entry.canonicalRoot === undefined
        ? {
            ...summary,
            unavailableReason: entry.unavailableReason ?? "path could not be resolved",
          }
        : summary;
    });
  }

  /**
   * Re-resolves the configured path and requires it to match the canonical root
   * captured at construction. Error messages intentionally omit paths.
   */
  async require(id: string): Promise<ResolvedWorkspace> {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      throw new BridgeError(`Workspace "${id}" is not registered.`, {
        code: "WORKSPACE_NOT_FOUND",
      });
    }

    if (entry.canonicalRoot === undefined) {
      throw new BridgeError(
        `Workspace "${id}" is unavailable: ${entry.unavailableReason ?? "path could not be resolved"}.`,
        { code: "WORKSPACE_UNAVAILABLE" },
      );
    }

    let currentRoot: string;
    try {
      currentRoot = await realpath(entry.config.path);
    } catch (error) {
      throw new BridgeError(`Workspace "${id}" path changed since it was loaded.`, {
        code: "WORKSPACE_CHANGED",
        cause: error,
      });
    }

    if (!samePath(entry.canonicalRoot, currentRoot)) {
      throw new BridgeError(`Workspace "${id}" path changed since it was loaded.`, {
        code: "WORKSPACE_CHANGED",
      });
    }

    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(currentRoot);
    } catch (error) {
      throw new BridgeError(`Workspace "${id}" path changed since it was loaded.`, {
        code: "WORKSPACE_CHANGED",
        cause: error,
      });
    }

    if (!info.isDirectory()) {
      throw new BridgeError(`Workspace "${id}" path is not a directory anymore.`, {
        code: "WORKSPACE_CHANGED",
      });
    }

    return {
      id: entry.config.id,
      name: entry.name,
      root: entry.canonicalRoot,
      permissions: clonePermissions(entry.permissions),
    };
  }
}

function loadWorkspace(workspace: WorkspaceConfig): WorkspaceEntry {
  const name = workspace.name ?? (basename(workspace.path) || workspace.id);
  const permissions = clonePermissions(workspace.permissions);

  if (!isAbsolute(workspace.path)) {
    return {
      config: workspace,
      name,
      rootLabel: workspace.id,
      permissions,
      unavailableReason: "path is not absolute",
    };
  }

  try {
    const root = realpathSync.native(workspace.path);
    if (samePath(root, parse(root).root)) {
      return {
        config: workspace,
        name,
        rootLabel: workspace.id,
        permissions,
        unavailableReason: "filesystem root is not allowed as a workspace",
      };
    }
    if (!statSync(root).isDirectory()) {
      return {
        config: workspace,
        name,
        rootLabel: basename(root) || workspace.id,
        permissions,
        unavailableReason: "path is not a directory",
      };
    }

    return {
      config: workspace,
      name,
      rootLabel: basename(root) || workspace.id,
      permissions,
      canonicalRoot: root,
    };
  } catch (error) {
    return {
      config: workspace,
      name,
      rootLabel: workspace.id,
      permissions,
      unavailableReason: unavailableReason(error),
    };
  }
}
