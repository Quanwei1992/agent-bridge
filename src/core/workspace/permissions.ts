import { BridgeError } from "../../shared/errors.js";
import type { PermissionPolicy, ResolvedWorkspace } from "./types.js";

export type PermissionCategory = "filesystem" | "git" | "agent";
export type PermissionAction = "read" | "write" | "run";

function policyFor(
  workspace: ResolvedWorkspace,
  category: PermissionCategory,
  action: PermissionAction,
): PermissionPolicy {
  if (category === "filesystem") {
    return action === "read"
      ? workspace.permissions.filesystem.read
      : workspace.permissions.filesystem.write;
  }

  if (category === "agent") {
    return action === "run" ? workspace.permissions.agent.run : "deny";
  }

  if (action === "read") return workspace.permissions.git.read;

  // Git write is not a supported permission and is always denied.
  return "deny";
}

/**
 * Enforces an explicit workspace permission. Messages contain only the
 * workspace id and the permission key, never absolute paths.
 */
export function assertPermission(
  workspace: ResolvedWorkspace,
  category: PermissionCategory,
  action: PermissionAction,
): void {
  if (policyFor(workspace, category, action) === "allow") return;

  throw new BridgeError(`Workspace "${workspace.id}" denies ${category}.${action}.`, {
    code: "PERMISSION_DENIED",
  });
}
