import type { TaskManager } from "../../agents/task-manager.js";
import type { WorkspaceManager } from "../../core/workspace/index.js";
import type { WorkspacePermissions } from "../../core/workspace/types.js";
import { BridgeError } from "../../shared/errors.js";

export interface WorkspaceStatusInput {
  readonly includeTasks?: boolean;
}

export interface WorkspaceTaskSummary {
  readonly running: number;
  readonly other: number;
  readonly total: number;
}

/**
 * Live, read-only workspace status. The workspace root is re-resolved on every
 * call; a moved/replaced root is reported instead of throwing, so a client can
 * distinguish "unavailable" from "not registered".
 */
export interface WorkspaceStatusResult {
  readonly workspaceId: string;
  readonly name: string;
  readonly rootLabel: string;
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly permissions?: WorkspacePermissions;
  readonly taskSummary?: WorkspaceTaskSummary;
  readonly checkedAt: string;
}

export interface WorkspaceStatusServiceOptions {
  readonly workspaceManager: WorkspaceManager;
  readonly taskManager?: TaskManager;
  readonly now?: () => number;
}

export class WorkspaceStatusService {
  private readonly workspaceManager: WorkspaceManager;
  private readonly taskManager: TaskManager | undefined;
  private readonly now: () => number;

  constructor(options: WorkspaceStatusServiceOptions) {
    this.workspaceManager = options.workspaceManager;
    this.taskManager = options.taskManager;
    this.now = options.now ?? (() => Date.now());
  }

  async status(
    workspaceId: string,
    input: WorkspaceStatusInput = {},
  ): Promise<WorkspaceStatusResult> {
    const summary = this.workspaceManager.list().find((workspace) => workspace.id === workspaceId);
    if (summary === undefined) {
      // Keep the same error contract as every other workspace tool.
      throw new BridgeError(`Workspace "${workspaceId}" is not registered.`, {
        code: "WORKSPACE_NOT_FOUND",
      });
    }

    let available = false;
    let unavailableReason: string | undefined;
    let permissions: WorkspacePermissions | undefined;

    try {
      const workspace = await this.workspaceManager.require(workspaceId);
      available = true;
      permissions = workspace.permissions;
    } catch (error) {
      unavailableReason =
        error instanceof BridgeError && error.code === "WORKSPACE_CHANGED"
          ? "workspace path changed since startup"
          : (summary.unavailableReason ?? "workspace is unavailable");
    }

    const result: WorkspaceStatusResult = {
      workspaceId,
      name: summary.name,
      rootLabel: summary.rootLabel,
      available,
      ...(unavailableReason === undefined ? {} : { unavailableReason }),
      ...(permissions === undefined ? {} : { permissions }),
      ...(input.includeTasks === true && this.taskManager !== undefined
        ? { taskSummary: this.summarizeTasks(workspaceId) }
        : {}),
      checkedAt: new Date(this.now()).toISOString(),
    };

    return result;
  }

  private summarizeTasks(workspaceId: string): WorkspaceTaskSummary {
    const tasks = this.taskManager?.list().filter((task) => task.workspaceId === workspaceId) ?? [];
    const running = tasks.filter((task) => task.status === "running").length;
    return {
      running,
      other: tasks.length - running,
      total: tasks.length,
    };
  }
}
