import { BridgeError } from "../../shared/errors.js";
import type { PermissionPolicy, ResolvedWorkspace } from "./types.js";

export type PermissionCategory =
  | "filesystem"
  | "git"
  | "agent"
  | "command"
  | "artifact"
  | "desktop";

/**
 * Known actions plus the legacy `agent.run` action. v4 called the agent
 * permission `run`; v5 replaces it with `plan`/`build`. `run` is mapped to
 * `plan` so already-shipped code keeps working while the Phased migration is
 * completed. New code must use `plan` or `build`.
 */
export type PermissionAction =
  | "read"
  | "write"
  | "copy"
  | "move"
  | "delete"
  | "stage"
  | "commit"
  | "plan"
  | "build"
  | "profiles"
  | "arbitrary"
  | "upload"
  | "create"
  | "draft"
  | "open"
  | "run";

function agentRunPolicy(workspace: ResolvedWorkspace): PermissionPolicy {
  // WorkspaceManager may still be on the v4 shape until Phase 1 integration
  // lands; accept a legacy `run` value as a fallback for `plan`.
  const agent = workspace.permissions.agent as {
    readonly plan?: PermissionPolicy;
    readonly build?: PermissionPolicy;
    readonly run?: PermissionPolicy;
  };
  return agent.plan ?? agent.run ?? "deny";
}

function policyFor(
  workspace: ResolvedWorkspace,
  category: string,
  action: string,
): PermissionPolicy {
  switch (category) {
    case "filesystem": {
      const filesystem = workspace.permissions.filesystem;
      switch (action) {
        case "read":
          return filesystem.read ?? "deny";
        case "write":
          return filesystem.write ?? "deny";
        case "copy":
          return filesystem.copy ?? "deny";
        case "move":
          return filesystem.move ?? "deny";
        case "delete":
          return filesystem.delete ?? "deny";
        default:
          return "deny";
      }
    }

    case "git": {
      const git = workspace.permissions.git;
      switch (action) {
        case "read":
          return git.read ?? "deny";
        case "stage":
          return git.stage ?? "deny";
        case "commit":
          return git.commit ?? "deny";
        default:
          return "deny";
      }
    }

    case "agent": {
      const agent = workspace.permissions.agent;
      switch (action) {
        case "plan":
          return agent.plan ?? "deny";
        case "build":
          return agent.build ?? "deny";
        case "run":
          return agentRunPolicy(workspace);
        default:
          return "deny";
      }
    }

    case "command": {
      if (workspace.permissions.command === undefined) return "deny";
      const command = workspace.permissions.command;
      switch (action) {
        case "profiles":
          return command.profiles ?? "deny";
        case "arbitrary":
          // Always denied by config, but keep the policy check explicit.
          return command.arbitrary ?? "deny";
        default:
          return "deny";
      }
    }

    case "artifact": {
      if (workspace.permissions.artifact === undefined) return "deny";
      const artifact = workspace.permissions.artifact;
      switch (action) {
        case "read":
          return artifact.read ?? "deny";
        case "upload":
          return artifact.upload ?? "deny";
        default:
          return "deny";
      }
    }

    case "desktop": {
      if (workspace.permissions.desktop === undefined) return "deny";
      const desktop = workspace.permissions.desktop;
      switch (action) {
        case "create":
          return desktop.create ?? "deny";
        case "draft":
          return desktop.draft ?? "deny";
        case "open":
          return desktop.open ?? "deny";
        case "read":
          return desktop.read ?? "deny";
        default:
          return "deny";
      }
    }

    default:
      return "deny";
  }
}

/**
 * Returns the configured policy for an operation. Unknown categories or
 * actions are denied rather than treated as allowed.
 */
export function permissionFor(
  workspace: ResolvedWorkspace,
  category: PermissionCategory,
  action: PermissionAction,
): PermissionPolicy;
export function permissionFor(
  workspace: ResolvedWorkspace,
  category: string,
  action: string,
): PermissionPolicy;
export function permissionFor(
  workspace: ResolvedWorkspace,
  category: string,
  action: string,
): PermissionPolicy {
  return policyFor(workspace, category, action);
}

/** True only for explicit `allow`; `approval` is not treated as allowed. */
export function isOperationAllowed(
  workspace: ResolvedWorkspace,
  category: PermissionCategory,
  action: PermissionAction,
): boolean;
export function isOperationAllowed(
  workspace: ResolvedWorkspace,
  category: string,
  action: string,
): boolean;
export function isOperationAllowed(
  workspace: ResolvedWorkspace,
  category: string,
  action: string,
): boolean {
  return policyFor(workspace, category, action) === "allow";
}

/**
 * Enforces a workspace permission.
 *
 * - `deny` throws `PERMISSION_DENIED`.
 * - `approval` throws `APPROVAL_REQUIRED`; the caller must create an approval
 *   request instead of executing the operation.
 *
 * Messages contain only the workspace id and permission key, never paths.
 */
export function assertPermission(
  workspace: ResolvedWorkspace,
  category: PermissionCategory,
  action: PermissionAction,
): void;
export function assertPermission(
  workspace: ResolvedWorkspace,
  category: string,
  action: string,
): void;
export function assertPermission(
  workspace: ResolvedWorkspace,
  category: string,
  action: string,
): void {
  const policy = policyFor(workspace, category, action);

  if (policy === "allow") return;

  if (policy === "approval") {
    throw new BridgeError(
      `Workspace "${workspace.id}" requires approval for ${category}.${action}.`,
      { code: "APPROVAL_REQUIRED" },
    );
  }

  throw new BridgeError(`Workspace "${workspace.id}" denies ${category}.${action}.`, {
    code: "PERMISSION_DENIED",
  });
}
