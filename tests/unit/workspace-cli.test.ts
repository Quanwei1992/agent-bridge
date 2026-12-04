import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addWorkspaceToConfig,
  deriveWorkspaceId,
  removeWorkspaceFromConfig,
  sanitizeWorkspaceId,
  setWorkspacePreset,
  uniqueWorkspaceId,
} from "../../src/cli/commands/workspace.js";
import { initConfig, loadConfigFile, saveConfig } from "../../src/config/index.js";
import { configPath } from "../../src/config/paths.js";
import { createDefaultConfig, parseConfig } from "../../src/config/schema.js";
import { BridgeError } from "../../src/shared/errors.js";

const tempDirectories: string[] = [];

function makeTempRoot(): string {
  const directory = mkdtempSync(join(tmpdir(), "agent-bridge-workspace-cli-"));
  tempDirectories.push(directory);
  return directory;
}

function makeDirectory(parent: string, name: string): string {
  const directory = join(parent, name);
  mkdirSync(directory, { recursive: true });
  return directory;
}

function expectBridgeError(run: () => unknown, code: string): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(BridgeError);
  expect((caught as BridgeError).code).toBe(code);
}

afterEach(() => {
  while (tempDirectories.length > 0) {
    const directory = tempDirectories.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("workspace id helpers", () => {
  it("sanitizes directory names into schema-valid ids", () => {
    expect(sanitizeWorkspaceId("Example Project")).toBe("example-project");
    expect(sanitizeWorkspaceId("UPPER_case.name")).toBe("upper_case-name");
    expect(sanitizeWorkspaceId("  --Weird!!Name--  ")).toBe("weird-name");
    expect(sanitizeWorkspaceId("123")).toBe("123");
    expect(sanitizeWorkspaceId("项目")).toBe("workspace");
    expect(sanitizeWorkspaceId("___")).toBe("workspace");
    expect(sanitizeWorkspaceId("a".repeat(100))).toHaveLength(64);
  });

  it("derives an id from the final path segment", () => {
    const input = process.platform === "win32" ? "D:\\Projects\\My Project" : "/tmp/My Project";
    expect(deriveWorkspaceId(input)).toBe("my-project");
  });

  it("appends numeric suffixes until unique", () => {
    expect(uniqueWorkspaceId("project", [])).toBe("project");
    expect(uniqueWorkspaceId("project", ["project"])).toBe("project-2");
    expect(uniqueWorkspaceId("project", ["project", "project-2"])).toBe("project-3");

    const base = "a".repeat(64);
    const id = uniqueWorkspaceId(base, [base]);
    expect(id).toHaveLength(64);
    expect(id.endsWith("-2")).toBe(true);
  });
});

describe("addWorkspaceToConfig", () => {
  it("adds a canonical workspace with deny-write defaults", () => {
    const parent = makeTempRoot();
    const root = makeDirectory(parent, "example-project");
    const config = createDefaultConfig();

    const result = addWorkspaceToConfig(config, root);

    expect(result.workspace).toEqual({
      id: "example-project",
      path: realpathSync.native(root),
      permissions: {
        filesystem: { read: "allow", write: "deny", copy: "deny", move: "deny", delete: "deny" },
        git: { read: "allow", stage: "deny", commit: "deny" },
        agent: { plan: "deny", build: "deny" },
        command: { profiles: "deny", arbitrary: "deny" },
        artifact: { read: "allow", upload: "deny" },
        desktop: { create: "deny", draft: "deny", open: "deny", read: "deny" },
      },
    });
    expect(result.config.workspaces).toHaveLength(1);
    expect(config.workspaces).toHaveLength(0);
    expect(parseConfig(result.config)).toEqual(result.config);
  });

  it("supports --write, --id and --name", () => {
    const parent = makeTempRoot();
    const root = makeDirectory(parent, "project");
    const result = addWorkspaceToConfig(createDefaultConfig(), root, {
      id: " custom-id ",
      name: " Custom Name ",
      write: true,
    });

    expect(result.workspace).toMatchObject({
      id: "custom-id",
      name: "Custom Name",
      permissions: {
        filesystem: { read: "allow", write: "allow", copy: "allow" },
        git: { read: "allow" },
      },
    });
  });

  it("supports --agent without enabling filesystem writes or build mode", () => {
    const parent = makeTempRoot();
    const root = makeDirectory(parent, "agent-project");
    const result = addWorkspaceToConfig(createDefaultConfig(), root, { agent: true });

    expect(result.workspace.permissions).toEqual({
      filesystem: { read: "allow", write: "deny", copy: "deny", move: "deny", delete: "deny" },
      git: { read: "allow", stage: "deny", commit: "deny" },
      agent: { plan: "allow", build: "deny" },
      command: { profiles: "deny", arbitrary: "deny" },
      artifact: { read: "allow", upload: "deny" },
      desktop: { create: "deny", draft: "deny", open: "deny", read: "deny" },
    });
  });

  it("applies permission presets", () => {
    const parent = makeTempRoot();
    const root = makeDirectory(parent, "coding-project");
    const result = addWorkspaceToConfig(createDefaultConfig(), root, {
      preset: "coding",
    });

    expect(result.workspace.permissions).toEqual({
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
    });
  });

  it("rejects preset combined with --write or --agent", () => {
    const parent = makeTempRoot();
    const root = makeDirectory(parent, "conflict-project");

    expectBridgeError(
      () => addWorkspaceToConfig(createDefaultConfig(), root, { preset: "review", write: true }),
      "INVALID_ARGUMENT",
    );
    expectBridgeError(
      () => addWorkspaceToConfig(createDefaultConfig(), root, { preset: "review", agent: true }),
      "INVALID_ARGUMENT",
    );
  });

  it("changes an existing workspace preset", () => {
    const parent = makeTempRoot();
    const root = makeDirectory(parent, "preset-project");
    const added = addWorkspaceToConfig(createDefaultConfig(), root, { preset: "readonly" });

    const updated = setWorkspacePreset(added.config, added.workspace.id, "coding");
    expect(updated.workspaces[0]?.permissions).toEqual({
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
    });
    expect(updated.workspaces[0]?.path).toBe(added.workspace.path);
  });

  it("derives unique ids for directories with the same basename", () => {
    const parent = makeTempRoot();
    const first = makeDirectory(makeDirectory(parent, "one"), "project");
    const second = makeDirectory(makeDirectory(parent, "two"), "project");

    const firstResult = addWorkspaceToConfig(createDefaultConfig(), first);
    const secondResult = addWorkspaceToConfig(firstResult.config, second);

    expect(firstResult.workspace.id).toBe("project");
    expect(secondResult.workspace.id).toBe("project-2");
    expect(secondResult.config.workspaces).toHaveLength(2);
  });

  it("rejects duplicate canonical paths", () => {
    const parent = makeTempRoot();
    const root = makeDirectory(parent, "project");
    const first = addWorkspaceToConfig(createDefaultConfig(), root);

    expect(() => addWorkspaceToConfig(first.config, root)).toThrow(
      /already registered as "project"/,
    );
    expectBridgeError(() => addWorkspaceToConfig(first.config, root), "WORKSPACE_EXISTS");
  });

  it("compares duplicate paths case-insensitively on Windows", () => {
    if (process.platform !== "win32") return;
    const parent = makeTempRoot();
    const root = makeDirectory(parent, "project");
    const first = addWorkspaceToConfig(createDefaultConfig(), root);

    expectBridgeError(
      () => addWorkspaceToConfig(first.config, root.toUpperCase()),
      "WORKSPACE_EXISTS",
    );
  });

  it("rejects duplicate ids and invalid ids", () => {
    const parent = makeTempRoot();
    const first = makeDirectory(parent, "first");
    const second = makeDirectory(parent, "second");
    const result = addWorkspaceToConfig(createDefaultConfig(), first, { id: "taken" });

    expectBridgeError(
      () => addWorkspaceToConfig(result.config, second, { id: "taken" }),
      "WORKSPACE_EXISTS",
    );

    for (const id of ["Uppercase", "-leading", "with space", "a".repeat(65)]) {
      expectBridgeError(() => addWorkspaceToConfig(result.config, second, { id }), "INVALID_PATH");
    }
  });

  it("rejects files, missing paths, filesystem roots and bad names", () => {
    const parent = makeTempRoot();
    const file = join(parent, "file.txt");
    writeFileSync(file, "content", "utf8");
    const root = makeDirectory(parent, "project");
    const config = createDefaultConfig();

    expectBridgeError(() => addWorkspaceToConfig(config, file), "INVALID_PATH");
    expectBridgeError(() => addWorkspaceToConfig(config, join(parent, "missing")), "INVALID_PATH");
    expect(() => addWorkspaceToConfig(config, parse(root).root)).toThrow(
      /filesystem root cannot be registered/,
    );

    expectBridgeError(() => addWorkspaceToConfig(config, root, { name: " " }), "INVALID_PATH");
    expectBridgeError(
      () => addWorkspaceToConfig(config, root, { name: "n".repeat(101) }),
      "INVALID_PATH",
    );
  });
});

describe("removeWorkspaceFromConfig", () => {
  it("removes a registration without deleting files", () => {
    const parent = makeTempRoot();
    const root = makeDirectory(parent, "project");
    const added = addWorkspaceToConfig(createDefaultConfig(), root);

    const removed = removeWorkspaceFromConfig(added.config, " project ");
    expect(removed.workspaces).toEqual([]);
    expect(statSync(root).isDirectory()).toBe(true);
  });

  it("rejects unknown ids", () => {
    expectBridgeError(
      () => removeWorkspaceFromConfig(createDefaultConfig(), "nope"),
      "WORKSPACE_NOT_FOUND",
    );
  });
});

describe("workspace config persistence", () => {
  it("saves and reloads a v2 workspace without env overrides", () => {
    const home = makeTempRoot();
    const parent = makeTempRoot();
    const root = makeDirectory(parent, "project");
    const context = { env: { AGENT_BRIDGE_HOME: home, AGENT_BRIDGE_PORT: "9999" } };
    initConfig({ env: { AGENT_BRIDGE_HOME: home } });

    const loaded = loadConfigFile(context);
    const added = addWorkspaceToConfig(loaded, root);
    saveConfig(added.config, context);

    const reloaded = loadConfigFile(context);
    expect(reloaded.server.port).toBe(8765);
    expect(reloaded.workspaces).toEqual([added.workspace]);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).version).toBe(6);
  });

  it("migrates a v1 file when editing and writes v5", () => {
    const home = makeTempRoot();
    const parent = makeTempRoot();
    const root = makeDirectory(parent, "project");
    const path = configPath({ env: { AGENT_BRIDGE_HOME: home } });
    writeFileSync(path, JSON.stringify({ version: 1, server: { port: 9005 } }), "utf8");

    const loaded = loadConfigFile({ env: { AGENT_BRIDGE_HOME: home } });
    const added = addWorkspaceToConfig(loaded, root);
    saveConfig(added.config, { env: { AGENT_BRIDGE_HOME: home } });

    const onDisk = JSON.parse(readFileSync(path, "utf8")) as {
      version: number;
      server: { port: number };
      workspaces: unknown[];
    };
    expect(onDisk.version).toBe(6);
    expect(onDisk.server.port).toBe(9005);
    expect(onDisk.workspaces).toHaveLength(1);
  });

  it("propagates BridgeError codes for CLI-safe failures", () => {
    const parent = makeTempRoot();
    const root = makeDirectory(parent, "project");
    const added = addWorkspaceToConfig(createDefaultConfig(), root);

    try {
      addWorkspaceToConfig(added.config, root);
      expect.unreachable("expected a duplicate workspace error");
    } catch (error) {
      expect(error).toBeInstanceOf(BridgeError);
      expect((error as BridgeError).code).toBe("WORKSPACE_EXISTS");
      expect((error as BridgeError).message).not.toContain("at ");
    }
  });
});
