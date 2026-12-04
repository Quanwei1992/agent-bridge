import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type BridgeConfig, createDefaultConfig, parseConfig } from "../../src/config/schema.js";
import { assertPermission } from "../../src/core/workspace/permissions.js";
import type { ResolvedWorkspace, WorkspacePermissions } from "../../src/core/workspace/types.js";
import { WorkspaceManager } from "../../src/core/workspace/workspace-manager.js";
import { BridgeError } from "../../src/shared/errors.js";
import { workspacePermissions } from "../helpers/permissions.js";

const tempDirectories: string[] = [];

function makeTempRoot(): string {
  const directory = mkdtempSync(join(tmpdir(), "agent-bridge-workspace-"));
  tempDirectories.push(directory);
  return directory;
}

function makeWorkspaceDirectory(parent: string, name = "example-project"): string {
  const directory = join(parent, name);
  mkdirSync(directory, { recursive: true });
  return directory;
}

const DEFAULT_PERMISSIONS: WorkspacePermissions = workspacePermissions();

function configFor(workspaces: unknown[]): BridgeConfig {
  return parseConfig({ version: 6, workspaces });
}

function resolvedWorkspace(
  permissions: WorkspacePermissions = DEFAULT_PERMISSIONS,
): ResolvedWorkspace {
  return {
    id: "demo",
    name: "Demo",
    root: process.platform === "win32" ? "C:\\projects\\demo" : "/projects/demo",
    permissions,
  };
}

afterEach(() => {
  while (tempDirectories.length > 0) {
    const directory = tempDirectories.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("WorkspaceManager list", () => {
  it("returns basename labels and never leaks the absolute path", () => {
    const parent = makeTempRoot();
    const root = makeWorkspaceDirectory(parent);
    const manager = new WorkspaceManager(configFor([{ id: "example", path: root }]));

    const summaries = manager.list();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      id: "example",
      name: "example-project",
      rootLabel: "example-project",
      available: true,
      permissions: workspacePermissions(),
    });
    expect(summaries[0]?.unavailableReason).toBeUndefined();
    expect(JSON.stringify(summaries)).not.toContain(root);
  });

  it("uses an explicit name and configured permissions", () => {
    const parent = makeTempRoot();
    const root = makeWorkspaceDirectory(parent);
    const manager = new WorkspaceManager(
      configFor([
        {
          id: "custom",
          name: "Custom Name",
          path: root,
          permissions: workspacePermissions({
            filesystem: { read: "deny", write: "allow", copy: "approval" },
            git: { read: "deny", stage: "approval" },
            agent: { plan: "allow", build: "approval" },
            artifact: { upload: "approval" },
          }),
        },
      ]),
    );

    expect(manager.list()[0]).toMatchObject({
      id: "custom",
      name: "Custom Name",
      available: true,
      permissions: workspacePermissions({
        filesystem: { read: "deny", write: "allow", copy: "approval" },
        git: { read: "deny", stage: "approval" },
        agent: { plan: "allow", build: "approval" },
        artifact: { upload: "approval" },
      }),
    });
  });

  it("refuses the filesystem root as a workspace", () => {
    const rootPath = process.platform === "win32" ? "C:\\" : "/";
    const manager = new WorkspaceManager(configFor([{ id: "root", path: rootPath }]));
    expect(manager.list()[0]).toMatchObject({
      id: "root",
      available: false,
      unavailableReason: "filesystem root is not allowed as a workspace",
    });
  });

  it("marks missing, non-directory and relative paths unavailable without leaking paths", () => {
    const parent = makeTempRoot();
    const file = join(parent, "not-a-directory.txt");
    writeFileSync(file, "content", "utf8");
    const missing = join(parent, "missing");

    for (const [id, path, reason] of [
      ["missing", missing, "path does not exist"],
      ["file", file, "path is not a directory"],
      ["relative", "relative/project", "path is not absolute"],
    ] as const) {
      const manager = new WorkspaceManager(configFor([{ id, path }]));
      const summary = manager.list()[0];
      expect(summary).toMatchObject({ id, available: false, unavailableReason: reason });
      expect(JSON.stringify(summary)).not.toContain(parent);
    }
  });
});

describe("WorkspaceManager configuration", () => {
  it("requires unique, schema-valid workspace ids", () => {
    expect(() =>
      configFor([
        { id: "duplicate", path: "C:\\projects\\one" },
        { id: "duplicate", path: "C:\\projects\\two" },
      ]),
    ).toThrow(/duplicated/);

    for (const id of ["Uppercase", "-leading", "with space", "a".repeat(65)]) {
      expect(() => configFor([{ id, path: "C:\\projects\\one" }])).toThrow();
    }
  });
});

describe("WorkspaceManager require", () => {
  it("returns the canonical root and permissions", async () => {
    const parent = makeTempRoot();
    const root = makeWorkspaceDirectory(parent);
    const manager = new WorkspaceManager(configFor([{ id: "example", path: root }]));

    const workspace = await manager.require("example");
    expect(workspace.id).toBe("example");
    expect(workspace.root).toBe(realpathSync.native(root));
    expect(workspace.permissions).toEqual(DEFAULT_PERMISSIONS);
  });

  it("rejects unknown ids", async () => {
    const manager = new WorkspaceManager(createDefaultConfig());
    await expect(manager.require("nope")).rejects.toMatchObject({
      code: "WORKSPACE_NOT_FOUND",
    });
  });

  it("rejects workspaces that were unavailable at load", async () => {
    const parent = makeTempRoot();
    const manager = new WorkspaceManager(
      configFor([{ id: "missing", path: join(parent, "missing") }]),
    );
    await expect(manager.require("missing")).rejects.toMatchObject({
      code: "WORKSPACE_UNAVAILABLE",
    });
  });

  it("detects a configured path that moved", async () => {
    const parent = makeTempRoot();
    const root = makeWorkspaceDirectory(parent);
    const manager = new WorkspaceManager(configFor([{ id: "example", path: root }]));
    await expect(manager.require("example")).resolves.toBeDefined();

    renameSync(root, join(parent, "example-moved"));
    await expect(manager.require("example")).rejects.toMatchObject({
      code: "WORKSPACE_CHANGED",
    });
  });

  it("detects a canonical root replaced by a symlink or junction", async () => {
    const parent = makeTempRoot();
    const root = makeWorkspaceDirectory(parent);
    const other = makeWorkspaceDirectory(parent, "other");
    const manager = new WorkspaceManager(configFor([{ id: "example", path: root }]));
    await expect(manager.require("example")).resolves.toBeDefined();

    rmSync(root, { recursive: true, force: true });
    symlinkSync(other, root, process.platform === "win32" ? "junction" : "dir");

    try {
      await expect(manager.require("example")).rejects.toMatchObject({
        code: "WORKSPACE_CHANGED",
      });
    } finally {
      // Remove the link itself, never its target.
      if (process.platform === "win32") {
        rmdirSync(root);
      } else {
        unlinkSync(root);
      }
    }
  });

  it("applies a new config snapshot without a process restart", async () => {
    const parent = makeTempRoot();
    const firstRoot = makeWorkspaceDirectory(parent, "first");
    const secondRoot = makeWorkspaceDirectory(parent, "second");
    const manager = new WorkspaceManager(configFor([{ id: "first", path: firstRoot }]));

    expect(manager.list().map((workspace) => workspace.id)).toEqual(["first"]);

    manager.applyConfig(
      configFor([
        {
          id: "second",
          name: "Second",
          path: secondRoot,
          permissions: workspacePermissions({ filesystem: { write: "allow" } }),
        },
      ]),
    );

    expect(manager.list().map((workspace) => workspace.id)).toEqual(["second"]);
    await expect(manager.require("first")).rejects.toMatchObject({
      code: "WORKSPACE_NOT_FOUND",
    });
    const second = await manager.require("second");
    expect(second.root).toBe(realpathSync.native(secondRoot));
    expect(second.name).toBe("Second");
    expect(second.permissions.filesystem.write).toBe("allow");
  });

  it("does not expose the configured path in error messages", async () => {
    const parent = makeTempRoot();
    const missing = join(parent, "missing");
    const manager = new WorkspaceManager(configFor([{ id: "missing", path: missing }]));

    try {
      await manager.require("missing");
      expect.unreachable("expected require to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(BridgeError);
      expect((error as BridgeError).message).not.toContain(parent);
    }
  });
});

describe("workspace permissions", () => {
  it("allows configured read/write/git.read combinations", () => {
    const workspace = resolvedWorkspace();
    expect(() => assertPermission(workspace, "filesystem", "read")).not.toThrow();
    expect(() => assertPermission(workspace, "git", "read")).not.toThrow();
    expect(() => assertPermission(workspace, "filesystem", "write")).toThrow(BridgeError);
    expect(() => assertPermission(workspace, "agent", "run")).toThrow(BridgeError);
  });

  it("allows legacy agent.run when the workspace grants agent.plan", () => {
    const workspace = resolvedWorkspace(workspacePermissions({ agent: { plan: "allow" } }));
    expect(() => assertPermission(workspace, "agent", "run")).not.toThrow();
  });

  it("throws PERMISSION_DENIED without paths", () => {
    const workspace = resolvedWorkspace(
      workspacePermissions({
        filesystem: { read: "deny" },
        git: { read: "deny" },
        artifact: { read: "deny" },
      }),
    );

    for (const [category, action] of [
      ["filesystem", "read"],
      ["filesystem", "write"],
      ["git", "read"],
      ["agent", "run"],
    ] as const) {
      try {
        assertPermission(workspace, category, action);
        expect.unreachable("expected permission denial");
      } catch (error) {
        expect(error).toBeInstanceOf(BridgeError);
        const bridgeError = error as BridgeError;
        expect(bridgeError.code).toBe("PERMISSION_DENIED");
        expect(bridgeError.message).toContain(`${category}.${action}`);
        expect(bridgeError.message).not.toContain(workspace.root);
      }
    }
  });

  it("always denies git write", () => {
    const workspace = resolvedWorkspace();
    expect(() => assertPermission(workspace, "git", "write")).toThrow(/git\.write/);
  });
});
