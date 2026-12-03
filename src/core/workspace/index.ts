export type { ResolvedWorkspacePath, ResolvePathOptions } from "./path-safety.js";
export {
  isBlockedPath,
  isIgnoredDirectory,
  resolveWorkspacePath,
} from "./path-safety.js";
export type { PermissionAction, PermissionCategory } from "./permissions.js";
export { assertPermission, isOperationAllowed, permissionFor } from "./permissions.js";
export type {
  PermissionPolicy,
  ResolvedWorkspace,
  WorkspacePermissions,
  WorkspaceSummary,
} from "./types.js";
export { WorkspaceManager } from "./workspace-manager.js";
