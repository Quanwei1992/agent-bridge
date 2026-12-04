import type { WorkspacePermissionsConfig } from "../config/schema.js";
import { BridgeError } from "../shared/errors.js";

export const WORKSPACE_PRESET_NAMES = ["readonly", "review", "write", "coding"] as const;

export type WorkspacePreset = (typeof WORKSPACE_PRESET_NAMES)[number];

/**
 * Preset bundles for config v5.
 *
 * Git stage/commit and command execution stay denied unless an owner opts in
 * explicitly. The `write` preset allows artifact upload because it is the
 * write-equivalent artifact operation. The `coding` preset allows agent plan
 * and requires approval for agent build, file move/delete and artifact upload.
 */
const PRESET_PERMISSIONS: Record<WorkspacePreset, WorkspacePermissionsConfig> = {
  readonly: {
    filesystem: { read: "allow", write: "deny", copy: "deny", move: "deny", delete: "deny" },
    git: { read: "allow", stage: "deny", commit: "deny" },
    agent: { plan: "deny", build: "deny" },
    command: { profiles: "deny", arbitrary: "deny" },
    artifact: { read: "allow", upload: "deny" },
    desktop: { create: "deny", draft: "deny", open: "deny", read: "deny" },
  },
  review: {
    filesystem: { read: "allow", write: "deny", copy: "deny", move: "deny", delete: "deny" },
    git: { read: "allow", stage: "deny", commit: "deny" },
    agent: { plan: "allow", build: "deny" },
    command: { profiles: "deny", arbitrary: "deny" },
    artifact: { read: "allow", upload: "deny" },
    desktop: { create: "allow", draft: "allow", open: "allow", read: "allow" },
  },
  write: {
    filesystem: { read: "allow", write: "allow", copy: "allow", move: "deny", delete: "deny" },
    git: { read: "allow", stage: "deny", commit: "deny" },
    agent: { plan: "deny", build: "deny" },
    command: { profiles: "deny", arbitrary: "deny" },
    artifact: { read: "allow", upload: "allow" },
    desktop: { create: "deny", draft: "deny", open: "deny", read: "deny" },
  },
  coding: {
    filesystem: {
      read: "allow",
      write: "allow",
      copy: "allow",
      move: "approval",
      delete: "approval",
    },
    git: { read: "allow", stage: "deny", commit: "deny" },
    agent: { plan: "allow", build: "approval" },
    command: { profiles: "deny", arbitrary: "deny" },
    artifact: { read: "allow", upload: "approval" },
    desktop: { create: "allow", draft: "allow", open: "allow", read: "allow" },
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
    command: { ...permissions.command },
    artifact: { ...permissions.artifact },
    desktop: { ...permissions.desktop },
  };
}

/** Multi-line, path-free permission details for local CLI output. */
export function formatWorkspacePermissions(permissions: WorkspacePermissionsConfig): string {
  const filesystem = permissions.filesystem;
  const git = permissions.git;
  const agent = permissions.agent;
  const command = permissions.command;
  const artifact = permissions.artifact;
  const desktop = permissions.desktop;

  return [
    `filesystem: read=${filesystem.read} write=${filesystem.write} copy=${filesystem.copy} move=${filesystem.move} delete=${filesystem.delete}`,
    `git:        read=${git.read} stage=${git.stage} commit=${git.commit}`,
    `agent:      plan=${agent.plan} build=${agent.build}`,
    `command:    profiles=${command.profiles} arbitrary=${command.arbitrary}`,
    `artifact:   read=${artifact.read} upload=${artifact.upload}`,
    `desktop:    create=${desktop.create} draft=${desktop.draft} open=${desktop.open} read=${desktop.read}`,
  ].join("\n");
}
