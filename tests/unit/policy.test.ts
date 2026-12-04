import { describe, expect, it } from "vitest";
import {
  assertPermission,
  isOperationAllowed,
  permissionFor,
} from "../../src/core/workspace/permissions.js";
import type { ResolvedWorkspace, WorkspacePermissions } from "../../src/core/workspace/types.js";
import { BridgeError } from "../../src/shared/errors.js";

function defaultPermissions(overrides: Partial<WorkspacePermissions> = {}): WorkspacePermissions {
  return {
    filesystem: { read: "allow", write: "deny", copy: "deny", move: "deny", delete: "deny" },
    git: { read: "allow", stage: "deny", commit: "deny" },
    agent: { plan: "deny", build: "deny" },
    command: { profiles: "deny", arbitrary: "deny" },
    artifact: { read: "allow", upload: "deny" },
    desktop: { create: "deny", draft: "deny", open: "deny", read: "deny" },
    ...overrides,
  };
}

function workspace(permissions: WorkspacePermissions = defaultPermissions()): ResolvedWorkspace {
  return {
    id: "demo",
    name: "Demo",
    root: process.platform === "win32" ? "C:\\secret\\demo" : "/secret/demo",
    permissions,
  };
}

function expectCode(run: () => unknown, code: string): BridgeError {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(BridgeError);
  const bridgeError = caught as BridgeError;
  expect(bridgeError.code).toBe(code);
  return bridgeError;
}

describe("permissionFor", () => {
  it("returns the configured policy for every v5 action group", () => {
    const resolved = workspace(
      defaultPermissions({
        filesystem: {
          read: "allow",
          write: "allow",
          copy: "approval",
          move: "deny",
          delete: "deny",
        },
        git: { read: "allow", stage: "approval", commit: "deny" },
        agent: { plan: "allow", build: "approval" },
        command: { profiles: "approval", arbitrary: "deny" },
        artifact: { read: "allow", upload: "approval" },
      }),
    );

    expect(permissionFor(resolved, "filesystem", "read")).toBe("allow");
    expect(permissionFor(resolved, "filesystem", "write")).toBe("allow");
    expect(permissionFor(resolved, "filesystem", "copy")).toBe("approval");
    expect(permissionFor(resolved, "filesystem", "move")).toBe("deny");
    expect(permissionFor(resolved, "filesystem", "delete")).toBe("deny");
    expect(permissionFor(resolved, "git", "read")).toBe("allow");
    expect(permissionFor(resolved, "git", "stage")).toBe("approval");
    expect(permissionFor(resolved, "git", "commit")).toBe("deny");
    expect(permissionFor(resolved, "agent", "plan")).toBe("allow");
    expect(permissionFor(resolved, "agent", "build")).toBe("approval");
    expect(permissionFor(resolved, "command", "profiles")).toBe("approval");
    expect(permissionFor(resolved, "command", "arbitrary")).toBe("deny");
    expect(permissionFor(resolved, "artifact", "read")).toBe("allow");
    expect(permissionFor(resolved, "artifact", "upload")).toBe("approval");
  });

  it("maps the legacy agent.run action to agent.plan", () => {
    const resolved = workspace(defaultPermissions({ agent: { plan: "approval", build: "deny" } }));
    expect(permissionFor(resolved, "agent", "run")).toBe("approval");
  });

  it("accepts a legacy v4-shaped permission object for agent.run", () => {
    const legacy = {
      filesystem: { read: "allow", write: "deny" },
      git: { read: "allow" },
      agent: { run: "allow" },
    } as unknown as WorkspacePermissions;

    expect(permissionFor(workspace(legacy), "agent", "run")).toBe("allow");
    expect(permissionFor(workspace(legacy), "filesystem", "copy")).toBe("deny");
    expect(permissionFor(workspace(legacy), "command", "profiles")).toBe("deny");
    expect(permissionFor(workspace(legacy), "artifact", "read")).toBe("deny");
  });

  it("denies unknown categories and unknown actions", () => {
    const resolved = workspace();
    expect(permissionFor(resolved, "network", "read")).toBe("deny");
    expect(permissionFor(resolved, "filesystem", "chmod")).toBe("deny");
    expect(permissionFor(resolved, "git", "push")).toBe("deny");
    expect(permissionFor(resolved, "agent", "execute")).toBe("deny");
    expect(permissionFor(resolved, "command", "shell")).toBe("deny");
    expect(permissionFor(resolved, "artifact", "download")).toBe("deny");
  });

  it("never treats approval as allowed", () => {
    const resolved = workspace(
      defaultPermissions({ filesystem: { ...defaultPermissions().filesystem, write: "approval" } }),
    );
    expect(isOperationAllowed(resolved, "filesystem", "write")).toBe(false);
    expect(isOperationAllowed(resolved, "filesystem", "read")).toBe(true);
  });
});

describe("assertPermission", () => {
  it("returns for allow", () => {
    expect(() => assertPermission(workspace(), "filesystem", "read")).not.toThrow();
    expect(() => assertPermission(workspace(), "git", "read")).not.toThrow();
  });

  it("throws PERMISSION_DENIED for deny without leaking the workspace path", () => {
    const resolved = workspace();
    const error = expectCode(
      () => assertPermission(resolved, "filesystem", "write"),
      "PERMISSION_DENIED",
    );

    expect(error.message).toContain("filesystem.write");
    expect(error.message).toContain("demo");
    expect(error.message).not.toContain(resolved.root);
  });

  it("throws APPROVAL_REQUIRED for approval without leaking the workspace path", () => {
    const resolved = workspace(
      defaultPermissions({
        filesystem: { ...defaultPermissions().filesystem, delete: "approval" },
      }),
    );
    const error = expectCode(
      () => assertPermission(resolved, "filesystem", "delete"),
      "APPROVAL_REQUIRED",
    );

    expect(error.message).toContain("filesystem.delete");
    expect(error.message).toContain("demo");
    expect(error.message).not.toContain(resolved.root);
  });

  it("throws PERMISSION_DENIED for unknown actions", () => {
    expectCode(() => assertPermission(workspace(), "filesystem", "chmod"), "PERMISSION_DENIED");
    expectCode(() => assertPermission(workspace(), "unknown", "read"), "PERMISSION_DENIED");
  });

  it("supports the legacy agent.run call used by the task manager", () => {
    const resolved = workspace(defaultPermissions({ agent: { plan: "allow", build: "deny" } }));
    expect(() => assertPermission(resolved, "agent", "run")).not.toThrow();
  });
});
