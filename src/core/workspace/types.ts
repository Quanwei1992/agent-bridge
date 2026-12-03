/** Filesystem/Git permissions are explicit allow/deny; approval flows are Phase 2. */
export type PermissionPolicy = "allow" | "deny";

export interface WorkspacePermissions {
  readonly filesystem: {
    readonly read: PermissionPolicy;
    readonly write: PermissionPolicy;
  };
  readonly git: {
    readonly read: PermissionPolicy;
  };
  readonly agent: {
    readonly run: PermissionPolicy;
  };
}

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
