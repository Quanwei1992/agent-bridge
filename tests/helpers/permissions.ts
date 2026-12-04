import type { WorkspacePermissionsConfig } from "../../src/config/schema.js";

export type WorkspacePermissionsOverrides = {
  readonly [Key in keyof WorkspacePermissionsConfig]?: Partial<WorkspacePermissionsConfig[Key]>;
};

const DEFAULT_PERMISSIONS: WorkspacePermissionsConfig = {
  filesystem: { read: "allow", write: "deny", copy: "deny", move: "deny", delete: "deny" },
  git: { read: "allow", stage: "deny", commit: "deny" },
  agent: { plan: "deny", build: "deny" },
  command: { profiles: "deny", arbitrary: "deny" },
  artifact: { read: "allow", upload: "deny" },
  desktop: { create: "deny", draft: "deny", open: "deny", read: "deny" },
};

/**
 * Builds a complete v6 workspace permission object for tests. Overrides are
 * applied per permission group, so callers only spell out the values they need.
 */
export function workspacePermissions(
  overrides: WorkspacePermissionsOverrides = {},
): WorkspacePermissionsConfig {
  return {
    filesystem: { ...DEFAULT_PERMISSIONS.filesystem, ...overrides.filesystem },
    git: { ...DEFAULT_PERMISSIONS.git, ...overrides.git },
    agent: { ...DEFAULT_PERMISSIONS.agent, ...overrides.agent },
    command: { ...DEFAULT_PERMISSIONS.command, ...overrides.command },
    artifact: { ...DEFAULT_PERMISSIONS.artifact, ...overrides.artifact },
    desktop: { ...DEFAULT_PERMISSIONS.desktop, ...overrides.desktop },
  };
}
