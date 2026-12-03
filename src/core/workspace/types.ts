import type {
  PermissionPolicy as ConfigPermissionPolicy,
  WorkspacePermissionsConfig,
} from "../../config/schema.js";

/** Permission policy shared by config and workspace resolution. */
export type PermissionPolicy = ConfigPermissionPolicy;

/**
 * Resolved workspace permissions. Mirrors the v5 configuration shape; the
 * workspace manager is the only component allowed to resolve and cache it.
 */
export type WorkspacePermissions = WorkspacePermissionsConfig;

/**
 * A workspace that was available when the manager was constructed.
 *
 * `root` is a canonical realpath captured at construction time. Callers must go
 * through `WorkspaceManager.require()` before each operation so that path
 * replacement is detected.
 */
export interface ResolvedWorkspace {
  readonly id: string;
  readonly name: string;
  readonly root: string;
  readonly permissions: WorkspacePermissions;
}

/**
 * MCP-facing workspace summary. `rootLabel` is a basename only; absolute paths
 * must never be exposed through MCP responses.
 */
export interface WorkspaceSummary {
  readonly id: string;
  readonly name: string;
  readonly rootLabel: string;
  readonly permissions: WorkspacePermissions;
  readonly available: boolean;
  readonly unavailableReason?: string;
}
