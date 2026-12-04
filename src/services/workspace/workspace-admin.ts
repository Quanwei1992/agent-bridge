import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { TaskManager } from "../../agents/task-manager.js";
import {
  addWorkspaceToConfig,
  findWorkspaceByPath,
  removeWorkspaceFromConfig,
  resolveWorkspaceDirectory,
} from "../../cli/commands/workspace.js";
import {
  isWorkspacePreset,
  permissionsForPreset,
  type WorkspacePreset,
} from "../../cli/presets.js";
import type { BridgeConfig } from "../../config/index.js";
import {
  parseConfig,
  type WorkspaceConfig,
  type WorkspacePermissionsConfig,
} from "../../config/schema.js";
import type { WorkspaceManager } from "../../core/workspace/index.js";
import type { SessionService } from "../../sessions/service.js";
import { BridgeError } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { ACTIVE_TASK_STATUSES } from "../../tasks/store-types.js";
import { ConfigStore } from "../config/config-store.js";

export interface WorkspaceAdminView {
  readonly workspaceId: string;
  readonly name?: string;
  readonly path: string;
  readonly permissions: WorkspacePermissionsConfig;
  readonly available: boolean;
  readonly applied: boolean;
}

export interface WorkspaceAdminList {
  readonly workspaces: WorkspaceAdminView[];
  /** True when the on-disk config differs from the running snapshot. */
  readonly reloadRequired: boolean;
}

export interface WorkspaceAdminMutation {
  readonly workspace?: WorkspaceAdminView;
  readonly removed?: boolean;
}

export interface CreateWorkspaceInput {
  readonly path: string;
  readonly id?: string;
  readonly name?: string;
  readonly preset?: WorkspacePreset;
  readonly permissions?: WorkspacePermissionsConfig;
}

export interface UpdateWorkspaceInput {
  readonly workspaceId: string;
  /** `null` or an empty string clears the custom display name. */
  readonly name?: string | null;
  readonly path?: string;
  readonly preset?: WorkspacePreset;
  readonly permissions?: WorkspacePermissionsConfig;
}

export interface WorkspaceAdminServiceOptions {
  readonly dataDir: string;
  readonly workspaceManager: WorkspaceManager;
  readonly taskManager: TaskManager;
  readonly sessionService?: SessionService;
  readonly logger?: Logger;
  readonly configStore?: ConfigStore;
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function workspaceNotFound(id: string): BridgeError {
  return new BridgeError(`Workspace "${id}" is not registered.`, {
    code: "WORKSPACE_NOT_FOUND",
  });
}

function invalid(message: string): BridgeError {
  return new BridgeError(message, { code: "INVALID_ARGUMENT" });
}

function pathUnavailable(path: string): boolean {
  try {
    const canonical = realpathSync.native(path);
    return !statSync(canonical).isDirectory();
  } catch {
    return true;
  }
}

function validateName(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 100) {
    throw invalid("Workspace name must be between 1 and 100 characters.");
  }
  return trimmed;
}

/**
 * Persists workspace registration/permission edits in the same v6 config file
 * used by the CLI. Mutations call `WorkspaceManager.applyConfig()` immediately;
 * `applied`/`reloadRequired` report drift for external config edits.
 */
export class WorkspaceAdminService {
  private readonly configStore: ConfigStore;
  private readonly workspaceManager: WorkspaceManager;
  private readonly taskManager: TaskManager;
  private readonly sessionService: SessionService | undefined;
  private readonly logger?: Logger;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: WorkspaceAdminServiceOptions) {
    this.configStore =
      options.configStore ??
      new ConfigStore({
        dataDir: resolve(options.dataDir),
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      });
    this.workspaceManager = options.workspaceManager;
    this.taskManager = options.taskManager;
    this.sessionService = options.sessionService;
    this.logger = options.logger;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private readConfig(): BridgeConfig {
    try {
      return this.configStore.read();
    } catch (error) {
      throw this.safeError(error, "WORKSPACE_CONFIG_UNAVAILABLE");
    }
  }

  private async writeConfig(config: BridgeConfig): Promise<void> {
    try {
      await this.configStore.write(config);
    } catch (error) {
      throw this.safeError(error, "WORKSPACE_CONFIG_WRITE_FAILED");
    }
  }

  private safeError(error: unknown, fallbackCode: string): BridgeError {
    if (error instanceof BridgeError) {
      switch (error.code) {
        case "WORKSPACE_EXISTS":
          return new BridgeError("Workspace path or id is already registered.", {
            code: "WORKSPACE_EXISTS",
          });
        case "WORKSPACE_NOT_FOUND":
          return new BridgeError("Workspace is not registered.", { code: "WORKSPACE_NOT_FOUND" });
        case "WORKSPACE_BUSY":
          return new BridgeError(
            "Workspace has active tasks or sessions. Cancel them before removing the registration.",
            { code: "WORKSPACE_BUSY" },
          );
        case "INVALID_PATH":
          return new BridgeError(
            "Workspace path must be an existing directory; the filesystem root cannot be registered.",
            { code: "INVALID_PATH" },
          );
        case "INVALID_ARGUMENT":
          return new BridgeError("Workspace configuration is invalid.", {
            code: "INVALID_ARGUMENT",
          });
        case "CONFIG_ERROR":
          return new BridgeError("Workspace configuration is unavailable or invalid.", {
            code: "WORKSPACE_CONFIG_UNAVAILABLE",
          });
        default:
          return new BridgeError("Workspace configuration could not be updated.", {
            code: fallbackCode,
          });
      }
    }
    return new BridgeError("Workspace configuration could not be updated.", {
      code: fallbackCode,
    });
  }

  private async view(workspace: WorkspaceConfig): Promise<WorkspaceAdminView> {
    const applied = this.workspaceManager.matchesConfig(workspace);

    return {
      workspaceId: workspace.id,
      ...(workspace.name === undefined ? {} : { name: workspace.name }),
      path: workspace.path,
      permissions: workspace.permissions,
      available: !pathUnavailable(workspace.path),
      applied,
    };
  }

  private async reloadRequired(
    config: BridgeConfig,
    views: readonly WorkspaceAdminView[],
  ): Promise<boolean> {
    if (views.some((workspace) => !workspace.applied)) return true;
    const diskIds = new Set(config.workspaces.map((workspace) => workspace.id));
    return this.workspaceManager.list().some((workspace) => !diskIds.has(workspace.id));
  }

  async list(): Promise<WorkspaceAdminList> {
    const config = this.readConfig();
    const workspaces = await Promise.all(
      config.workspaces.map((workspace) => this.view(workspace)),
    );
    return {
      workspaces,
      reloadRequired: await this.reloadRequired(config, workspaces),
    };
  }

  /** Re-applies the on-disk config to the running services (external edits). */
  reload(): Promise<WorkspaceAdminList> {
    return this.enqueue(async () => {
      const config = this.readConfig();
      await this.assertReloadSafe(config);
      this.workspaceManager.applyConfig(config);
      this.logger?.info("workspace config reloaded", { workspaces: config.workspaces.length });
      return this.list();
    });
  }

  private async hasActiveWork(workspaceId: string): Promise<boolean> {
    const activeTask = this.taskManager
      .list()
      .some(
        (task) =>
          task.workspaceId === workspaceId &&
          (ACTIVE_TASK_STATUSES as readonly string[]).includes(task.status),
      );
    if (activeTask) return true;

    if (this.sessionService === undefined) return false;
    const sessions = await this.sessionService.list({ workspaceId });
    return sessions.some((session) => session.status !== "closed");
  }

  private async assertReloadSafe(next: BridgeConfig): Promise<void> {
    const nextById = new Map(next.workspaces.map((workspace) => [workspace.id, workspace]));
    for (const live of this.workspaceManager.list()) {
      const updated = nextById.get(live.id);
      if (updated === undefined) {
        if (await this.hasActiveWork(live.id)) {
          throw new BridgeError(
            "Cannot remove a workspace with active tasks or sessions during config reload.",
            { code: "WORKSPACE_BUSY" },
          );
        }
        continue;
      }

      const livePath = this.workspaceManager.configuredPath(live.id);
      if (livePath !== undefined && !samePath(livePath, updated.path)) {
        if (await this.hasActiveWork(live.id)) {
          throw new BridgeError(
            "Cannot change a workspace path while it has active tasks or sessions.",
            { code: "WORKSPACE_BUSY" },
          );
        }
      }
    }
  }

  async get(workspaceId: string): Promise<WorkspaceAdminView> {
    const id = workspaceId.trim();
    const config = this.readConfig();
    const workspace = config.workspaces.find((candidate) => candidate.id === id);
    if (workspace === undefined) throw workspaceNotFound(id);
    return this.view(workspace);
  }

  create(input: CreateWorkspaceInput): Promise<WorkspaceAdminMutation> {
    return this.enqueue(() => this.createUnlocked(input));
  }

  private async createUnlocked(input: CreateWorkspaceInput): Promise<WorkspaceAdminMutation> {
    if (input.preset !== undefined && input.permissions !== undefined) {
      throw invalid("Use either preset or permissions, not both.");
    }
    if (input.preset !== undefined && !isWorkspacePreset(input.preset)) {
      throw invalid("Workspace preset is invalid.");
    }

    const config = this.readConfig();
    let added: WorkspaceConfig;
    try {
      const result = addWorkspaceToConfig(config, input.path, {
        ...(input.id === undefined ? {} : { id: input.id }),
        ...(input.name === undefined ? {} : { name: input.name }),
        preset: input.preset ?? "readonly",
      });
      added = result.workspace;

      if (input.permissions !== undefined) {
        added = { ...added, permissions: input.permissions };
      }

      let next: BridgeConfig;
      try {
        next = parseConfig({
          ...result.config,
          workspaces: result.config.workspaces.map((workspace) =>
            workspace.id === added.id ? added : workspace,
          ),
        });
      } catch {
        throw invalid("Workspace permissions are invalid.");
      }
      await this.writeConfig(next);
      this.workspaceManager.applyConfig(next);
    } catch (error) {
      throw this.safeError(error, "WORKSPACE_CREATE_FAILED");
    }

    this.logger?.info("workspace config created", { workspaceId: added.id });
    return { workspace: await this.view(added) };
  }

  update(input: UpdateWorkspaceInput): Promise<WorkspaceAdminMutation> {
    return this.enqueue(() => this.updateUnlocked(input));
  }

  private async updateUnlocked(input: UpdateWorkspaceInput): Promise<WorkspaceAdminMutation> {
    if (input.preset !== undefined && input.permissions !== undefined) {
      throw invalid("Use either preset or permissions, not both.");
    }
    if (input.preset !== undefined && !isWorkspacePreset(input.preset)) {
      throw invalid("Workspace preset is invalid.");
    }

    const id = input.workspaceId.trim();
    const config = this.readConfig();
    const existing = config.workspaces.find((workspace) => workspace.id === id);
    if (existing === undefined) throw workspaceNotFound(id);

    let name = existing.name;
    if (input.name !== undefined) {
      name =
        input.name === null || input.name.trim().length === 0
          ? undefined
          : validateName(input.name);
    }

    let path = existing.path;
    if (input.path !== undefined) {
      try {
        path = resolveWorkspaceDirectory(input.path);
      } catch (error) {
        throw this.safeError(error, "WORKSPACE_UPDATE_FAILED");
      }
      const duplicate = findWorkspaceByPath(config, input.path);
      if (duplicate !== undefined && duplicate.id !== id) {
        throw new BridgeError("Workspace path is already registered.", {
          code: "WORKSPACE_EXISTS",
        });
      }
      if (!samePath(path, existing.path) && (await this.hasActiveWork(id))) {
        throw new BridgeError(
          "Cannot change a workspace path while it has active tasks or sessions.",
          { code: "WORKSPACE_BUSY" },
        );
      }
    }

    let permissions = existing.permissions;
    if (input.preset !== undefined) permissions = permissionsForPreset(input.preset);
    else if (input.permissions !== undefined) permissions = input.permissions;

    const updated: WorkspaceConfig = {
      id: existing.id,
      ...(name === undefined ? {} : { name }),
      path,
      permissions,
    };

    let next: BridgeConfig;
    try {
      next = parseConfig({
        ...config,
        workspaces: config.workspaces.map((workspace) =>
          workspace.id === existing.id ? updated : workspace,
        ),
      });
    } catch {
      throw invalid("Workspace permissions are invalid.");
    }

    try {
      await this.writeConfig(next);
      this.workspaceManager.applyConfig(next);
    } catch (error) {
      throw this.safeError(error, "WORKSPACE_UPDATE_FAILED");
    }

    this.logger?.info("workspace config updated", { workspaceId: existing.id });
    return { workspace: await this.view(updated) };
  }

  delete(workspaceId: string): Promise<WorkspaceAdminMutation> {
    return this.enqueue(() => this.deleteUnlocked(workspaceId));
  }

  private async deleteUnlocked(workspaceId: string): Promise<WorkspaceAdminMutation> {
    const id = workspaceId.trim();
    const config = this.readConfig();
    if (!config.workspaces.some((workspace) => workspace.id === id)) {
      throw workspaceNotFound(id);
    }

    if (await this.hasActiveWork(id)) {
      throw new BridgeError(
        "Workspace has active tasks or sessions. Cancel/close them before removing the registration.",
        { code: "WORKSPACE_BUSY" },
      );
    }

    try {
      const next = removeWorkspaceFromConfig(config, id);
      await this.writeConfig(next);
      this.workspaceManager.applyConfig(next);
    } catch (error) {
      throw this.safeError(error, "WORKSPACE_DELETE_FAILED");
    }

    this.logger?.info("workspace config removed", { workspaceId: id });
    return { removed: true };
  }
}
