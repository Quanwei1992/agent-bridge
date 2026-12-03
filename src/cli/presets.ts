import type { WorkspacePermissionsConfig } from "../config/schema.js";
import { BridgeError } from "../shared/errors.js";

export const WORKSPACE_PRESET_NAMES = ["readonly", "review", "write", "coding"] as const;

export type WorkspacePreset = (typeof WORKSPACE_PRESET_NAMES)[number];

const PRESET_PERMISSIONS: Record<WorkspacePreset, WorkspacePermissionsConfig> = {
  readonly: {
    filesystem: { read: "allow", write: "deny" },
    git: { read: "allow" },
    agent: { run: "deny" },
  },
  review: {
    filesystem: { read: "allow", write: "deny" },
    git: { read: "allow" },
    agent: { run: "allow" },
  },
  write: {
    filesystem: { read: "allow", write: "allow" },
    git: { read: "allow" },
    agent: { run: "deny" },
  },
  coding: {
    filesystem: { read: "allow", write: "allow" },
    git: { read: "allow" },
    agent: { run: "allow" },
  },
};

export function isWorkspacePreset(value: string): value is WorkspacePreset {
  return (WORKSPACE_PRESET_NAMES as readonly string[]).includes(value);
}

export function parseWorkspacePreset(value: string): WorkspacePreset {
  const normalized = value.trim().toLowerCase();
  if (!isWorkspacePreset(normalized)) {
    throw new BridgeError(
      `Unknown workspace preset "${value}". Use one of: ${WORKSPACE_PRESET_NAMES.join(", ")}.`,
      { code: "INVALID_ARGUMENT" },
    );
  }
  return normalized;
}

export function permissionsForPreset(preset: WorkspacePreset): WorkspacePermissionsConfig {
  const permissions = PRESET_PERMISSIONS[preset];
  return {
    filesystem: { ...permissions.filesystem },
    git: { ...permissions.git },
    agent: { ...permissions.agent },
  };
}
