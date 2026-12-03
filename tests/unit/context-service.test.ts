import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BridgeConfig,
  createDefaultConfig,
  DEFAULT_BLOCKED_PATHS,
  DEFAULT_IGNORED_DIRECTORIES,
  parseConfig,
  type SecurityConfig,
} from "../../src/config/schema.js";
import { WorkspaceManager } from "../../src/core/workspace/index.js";
import {
  type ContextAgentInfo,
  ContextService,
  type ContextServiceOptions,
  type ContextTask,
} from "../../src/services/context/index.js";
import { FileService } from "../../src/services/filesystem/file-service.js";
import { GitService } from "../../src/services/git/git-service.js";
import { runCommand } from "../../src/services/process/run.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

const STANDARD_CONTENT = {
  "AGENTS.md": "root agents\n",
  "src/AGENTS.md": "src agents\n",
  "src/lib/AGENTS.md": "lib agents\n",
  "src/lib/deep/AGENTS.md": "deep agents\n",
  "README.md": "root readme\n",
  "src/README.md": "src readme\n",
  "docs/design.md": "design doc\n",
} as const;

const GIT_ENV_ALLOWLIST = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "PROCESSOR_ARCHITECTURE",
]);

interface FixtureOptions {
  readonly security?: Partial<
    Pick<SecurityConfig, "maxFileBytes" | "maxOutputBytes" | "maxSearchResults" | "maxTreeEntries">
  >;
  readonly read?: boolean;
  readonly initRepo?: boolean;
  readonly withGitService?: boolean;
  readonly getAgentInfo?: ContextServiceOptions["getAgentInfo"];
  readonly getTasks?: ContextServiceOptions["getTasks"];
}

interface Fixture {
  readonly parent: string;
  readonly root: string;
  readonly config: BridgeConfig;
  readonly security: SecurityConfig;
  readonly workspaceManager: WorkspaceManager;
  readonly fileService: FileService;
  readonly service: ContextService;
}

function hashOf(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && GIT_ENV_ALLOWLIST.has(key.toUpperCase())) env[key] = value;
  }
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await runCommand("git", ["-C", cwd, ...args], {
    cwd,
    env: gitEnvironment(),
    timeoutMs: 15_000,
    maxOutputBytes: 1_048_576,
  });

  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout;
}

async function writeWorkspaceFile(
  root: string,
  relativePath: string,
  content: string | Buffer,
): Promise<void> {
  const absolute = join(root, ...relativePath.split("/"));
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content);
}

async function seedStandardFiles(root: string): Promise<void> {
  for (const [relativePath, content] of Object.entries(STANDARD_CONTENT)) {
    await writeWorkspaceFile(root, relativePath, content);
  }
  await writeWorkspaceFile(root, ".env", "SECRET=1\n");
  await writeWorkspaceFile(root, "secrets/key.pem", "private\n");
  await writeWorkspaceFile(root, "binary.bin", Buffer.from([0, 1, 2, 3]));
}

async function makeFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const parent = await makeTempDirectory("agent-bridge-phase1-context-");
  tempDirectories.push(parent);
  const root = join(parent, "workspace");
  await mkdir(root, { recursive: true });

  if (options.initRepo === true) {
    await git(root, ["init", "-b", "main"]);
  }

  const defaultSecurity = createDefaultConfig().security;
  // Build a v4-compatible security object so the fixture also parses after the
  // v5 migration lands; v5-only fields are supplied by parseConfig/migration.
  const security = {
    allowOutsideWorkspace: false,
    blockedPaths: [...DEFAULT_BLOCKED_PATHS],
    ignoredDirectories: [...DEFAULT_IGNORED_DIRECTORIES],
    maxFileBytes: defaultSecurity.maxFileBytes,
    maxOutputBytes: defaultSecurity.maxOutputBytes,
    maxSearchResults: defaultSecurity.maxSearchResults,
    maxTreeEntries: defaultSecurity.maxTreeEntries,
    ...options.security,
  };
  const config: BridgeConfig = parseConfig({
    version: 4,
    workspaces: [
      {
        id: "test",
        path: root,
        permissions: {
          filesystem: {
            read: options.read === false ? "deny" : "allow",
            write: "deny",
          },
          git: { read: "allow" },
        },
      },
    ],
    security,
  });

  const workspaceManager = new WorkspaceManager(config);
  const fileService = new FileService({ workspaceManager, security: config.security });
  const gitService =
    options.withGitService === true
      ? new GitService({ workspaceManager, security: config.security })
      : undefined;
  const service = new ContextService({
    workspaceManager,
    fileService,
    security: config.security,
    ...(gitService === undefined ? {} : { gitService }),
    ...(options.getAgentInfo === undefined ? {} : { getAgentInfo: options.getAgentInfo }),
    ...(options.getTasks === undefined ? {} : { getTasks: options.getTasks }),
  });

  return {
    parent,
    root,
    config,
    security: config.security,
    workspaceManager,
    fileService,
    service,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupTempDirectories(tempDirectories);
});

describe("ContextService", () => {
  it("collects instructions, readmes, and explicit files in deterministic order", async () => {
    const fixture = await makeFixture();
    await seedStandardFiles(fixture.root);
    const readSpy = vi.spyOn(fixture.fileService, "read");

    const result = await fixture.service.getContext("test", {
      path: "src",
      files: ["docs/design.md"],
    });

    expect(result.workspaceId).toBe("test");
    expect(result.path).toBe("src");
    expect(result.fileErrors).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(result.nextCursor).toBeUndefined();
    expect(result.files.map((file) => file.relativePath)).toEqual([
      "AGENTS.md",
      "src/AGENTS.md",
      "README.md",
      "src/README.md",
      "docs/design.md",
    ]);
    expect(result.files.map((file) => [file.kind, file.source])).toEqual([
      ["instructions", "root"],
      ["instructions", "target"],
      ["readme", "root"],
      ["readme", "target"],
      ["explicit", "explicit"],
    ]);

    for (const file of result.files) {
      const expected = STANDARD_CONTENT[file.relativePath as keyof typeof STANDARD_CONTENT];
      expect(expected).toBeDefined();
      if (expected === undefined) continue;
      // FileService.read returns line content without the final line ending.
      expect(file.content).toBe(expected.endsWith("\n") ? expected.slice(0, -1) : expected);
      expect(file.sha256).toBe(hashOf(expected));
      expect(file.size).toBe(Buffer.byteLength(expected, "utf8"));
      expect(file.truncated).toBe(false);
    }

    expect(result.totalBytes).toBe(
      result.files.reduce((total, file) => total + Buffer.byteLength(file.content, "utf8"), 0),
    );
    expect(readSpy).toHaveBeenCalledTimes(5);

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(fixture.root);
    expect(serialized).not.toContain(fixture.parent);
    for (const file of result.files) {
      expect(file.relativePath.startsWith("/")).toBe(false);
      expect(/^[A-Za-z]:/.test(file.relativePath)).toBe(false);
    }
  });

  it("adds AGENTS.md from each ancestor down to the target without recursing", async () => {
    const fixture = await makeFixture();
    await seedStandardFiles(fixture.root);

    const result = await fixture.service.getContext("test", {
      path: "src/lib",
      includeReadme: false,
    });

    expect(result.path).toBe("src/lib");
    expect(result.files.map((file) => [file.relativePath, file.kind, file.source])).toEqual([
      ["AGENTS.md", "instructions", "root"],
      ["src/AGENTS.md", "instructions", "ancestor"],
      ["src/lib/AGENTS.md", "instructions", "target"],
    ]);
    expect(result.files.some((file) => file.relativePath === "src/lib/deep/AGENTS.md")).toBe(false);
  });

  it("looks up lowercase instruction and readme names on Windows only", async () => {
    const fixture = await makeFixture();
    await writeWorkspaceFile(fixture.root, "agents.md", "lower agents\n");
    await writeWorkspaceFile(fixture.root, "readme.md", "lower readme\n");

    const result = await fixture.service.getContext("test", {});
    const paths = result.files.map((file) => file.relativePath);

    if (process.platform === "win32") {
      // Windows resolves the configured names case-insensitively.
      expect(paths).toEqual(["AGENTS.md", "README.md"]);
      expect(result.files.map((file) => file.content)).toEqual(["lower agents", "lower readme"]);
    } else {
      expect(paths).toEqual([]);
    }
  });

  it("reports files truncated by FileService output limits with full size and hash", async () => {
    const lines = Array.from({ length: 100 }, (_, index) => `line-${index}-${"y".repeat(40)}`);
    const content = lines.join("\n");
    const fixture = await makeFixture({ security: { maxOutputBytes: 1024 } });
    await writeWorkspaceFile(fixture.root, "AGENTS.md", content);

    const result = await fixture.service.getContext("test", { includeReadme: false });
    expect(result.files).toHaveLength(1);
    const file = result.files[0];
    expect(file).toBeDefined();
    if (file === undefined) return;

    expect(file.relativePath).toBe("AGENTS.md");
    expect(file.truncated).toBe(true);
    expect(file.size).toBe(Buffer.byteLength(content, "utf8"));
    expect(file.sha256).toBe(hashOf(content));
    expect(Buffer.byteLength(file.content, "utf8")).toBeLessThanOrEqual(1024);
    expect(file.content.length).toBeGreaterThan(0);
    expect(result.truncated).toBe(true);
    expect(result.nextCursor).toBeUndefined();
  });

  it("enforces maxBytes and paginates files with an opaque cursor", async () => {
    const fixture = await makeFixture({
      getAgentInfo: () => [{ id: "opencode", name: "OpenCode", mode: "plan", enabled: true }],
      getTasks: () => [
        { taskId: "task_1", status: "running", createdAt: "2026-01-01T00:00:00.000Z" },
      ],
    });

    const contents = {
      "AGENTS.md": `${"A".repeat(60)}\n`,
      "src/AGENTS.md": `${"B".repeat(60)}\n`,
      "README.md": `${"C".repeat(60)}\n`,
      "src/README.md": `${"D".repeat(60)}\n`,
      "docs/design.md": `${"E".repeat(60)}\n`,
    };
    for (const [relativePath, content] of Object.entries(contents)) {
      await writeWorkspaceFile(fixture.root, relativePath, content);
    }

    const input = { path: "src", files: ["docs/design.md"], maxBytes: 100 };
    const first = await fixture.service.getContext("test", input);

    expect(first.files.map((file) => file.relativePath)).toEqual(["AGENTS.md"]);
    expect(first.totalBytes).toBe(60);
    expect(first.truncated).toBe(true);
    expect(first.nextCursor).toBeDefined();
    expect(first.agentInfo).toHaveLength(1);
    expect(first.tasks).toHaveLength(1);

    if (first.nextCursor !== undefined) {
      expect(JSON.parse(Buffer.from(first.nextCursor, "base64").toString("utf8"))).toEqual({
        v: 1,
        index: 1,
      });
    }

    const seen = first.files.map((file) => file.relativePath);
    let cursor = first.nextCursor;
    let pages = 1;

    while (cursor !== undefined) {
      const page = await fixture.service.getContext("test", { ...input, cursor });
      expect(page.files).toHaveLength(1);
      expect(page.totalBytes).toBeLessThanOrEqual(100);
      expect(page.agentInfo).toBeUndefined();
      expect(page.tasks).toBeUndefined();
      expect(page.truncated).toBe(page.nextCursor !== undefined);
      seen.push(...page.files.map((file) => file.relativePath));
      cursor = page.nextCursor;
      pages += 1;
    }

    expect(seen).toEqual([
      "AGENTS.md",
      "src/AGENTS.md",
      "README.md",
      "src/README.md",
      "docs/design.md",
    ]);
    expect(pages).toBe(5);
  });

  it("uses security.maxContextBytes by default and bounds it by maxOutputBytes", async () => {
    const fixture = await makeFixture({ security: { maxOutputBytes: 1024 } });
    const files = Array.from({ length: 6 }, (_, index) => `docs/file-${index}.md`);
    for (const file of files) {
      await writeWorkspaceFile(fixture.root, file, "x".repeat(200));
    }

    const clampedSecurity = { ...fixture.security, maxContextBytes: 999_999 };
    const clamped = new ContextService({
      workspaceManager: fixture.workspaceManager,
      fileService: fixture.fileService,
      security: clampedSecurity,
    });
    const result = await clamped.getContext("test", {
      files,
      includeInstructions: false,
      includeReadme: false,
    });

    expect(result.files).toHaveLength(5);
    expect(result.totalBytes).toBe(1000);
    expect(result.nextCursor).toBeDefined();
    expect(result.files.every((file) => !file.truncated)).toBe(true);

    const limitedSecurity = { ...fixture.security, maxContextBytes: 70 };
    const limited = new ContextService({
      workspaceManager: fixture.workspaceManager,
      fileService: fixture.fileService,
      security: limitedSecurity,
    });
    const partial = await limited.getContext("test", {
      files,
      includeInstructions: false,
      includeReadme: false,
    });

    expect(partial.files).toHaveLength(1);
    const first = partial.files[0];
    expect(first).toBeDefined();
    if (first === undefined) return;

    expect(first.relativePath).toBe("docs/file-0.md");
    expect(Buffer.byteLength(first.content, "utf8")).toBe(70);
    expect(first.size).toBe(200);
    expect(first.truncated).toBe(true);
    expect(partial.totalBytes).toBe(70);
    expect(partial.nextCursor).toBeDefined();
  });

  it("returns per-file errors for missing, blocked, binary, oversized, and directory paths", async () => {
    const fixture = await makeFixture({ security: { maxFileBytes: 1024 } });
    await seedStandardFiles(fixture.root);
    await writeWorkspaceFile(fixture.root, "large.txt", "z".repeat(2048));

    const result = await fixture.service.getContext("test", {
      includeInstructions: false,
      includeReadme: false,
      files: ["docs/missing.md", ".env", "secrets/key.pem", "binary.bin", "large.txt", "docs"],
    });

    expect(result.files).toEqual([]);
    expect(result.fileErrors.map((error) => [error.path, error.code])).toEqual([
      ["docs/missing.md", "NOT_FOUND"],
      [".env", "PATH_BLOCKED"],
      ["secrets/key.pem", "PATH_BLOCKED"],
      ["binary.bin", "BINARY_FILE"],
      ["large.txt", "FILE_TOO_LARGE"],
      ["docs", "NOT_A_FILE"],
    ]);
    expect(result.truncated).toBe(false);
    expect(result.totalBytes).toBe(0);
    expect(result.nextCursor).toBeUndefined();

    for (const error of result.fileErrors) {
      expect(error.message).not.toContain(fixture.root);
      expect(error.message).not.toContain(fixture.parent);
    }
  });

  it("rejects invalid target, cursor, budget, and explicit file inputs", async () => {
    const fixture = await makeFixture();
    await writeWorkspaceFile(fixture.root, "plain.txt", "plain\n");

    await expect(fixture.service.getContext("test", { path: "../outside" })).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });

    await expect(fixture.service.getContext("test", { path: ".git" })).rejects.toMatchObject({
      code: "PATH_BLOCKED",
    });

    await expect(fixture.service.getContext("test", { path: "plain.txt" })).rejects.toMatchObject({
      code: "NOT_A_DIRECTORY",
    });

    await expect(
      fixture.service.getContext("test", { cursor: "not-a-cursor" }),
    ).rejects.toMatchObject({ code: "INVALID_CURSOR" });

    await expect(fixture.service.getContext("test", { maxBytes: 0 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });

    await expect(
      fixture.service.getContext("test", {
        files: Array.from({ length: 21 }, (_, index) => `f-${index}.txt`),
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    await expect(
      fixture.service.getContext("test", { files: ["bad\nname.txt"] }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    await expect(
      fixture.service.getContext("test", { files: ["bad\0name.txt"] }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    await expect(
      fixture.service.getContext("test", { files: [join(fixture.root, "plain.txt")] }),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });
  });

  it("requires filesystem read permission for the workspace", async () => {
    const fixture = await makeFixture({ read: false });

    await expect(fixture.service.getContext("test", {})).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
  });

  it("returns bounded agent metadata and workspace-filtered task metadata without prompts", async () => {
    const agents: ContextAgentInfo[] = [
      { id: "opencode", name: "OpenCode", mode: "plan", enabled: true, available: true },
      { id: "backup", name: "Backup", mode: "build", enabled: false },
    ];
    const tasks = Array.from({ length: 12 }, (_, index) => ({
      taskId: `task_${index}`,
      status: "running",
      createdAt: `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
      prompt: "must not leak",
    }));
    const getTasks = vi.fn((_workspaceId: string) => tasks as unknown as ContextTask[]);

    const fixture = await makeFixture({ getAgentInfo: () => agents, getTasks });
    const result = await fixture.service.getContext("test", { includeGitStatus: false });

    expect(result.agentInfo).toEqual(agents);
    expect(result.tasks).toHaveLength(10);
    expect(result.tasks?.[0]).toEqual({
      taskId: "task_0",
      status: "running",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(getTasks).toHaveBeenCalledTimes(1);
    expect(getTasks).toHaveBeenCalledWith("test");
    expect(JSON.stringify(result)).not.toContain("must not leak");

    const withoutTasks = await fixture.service.getContext("test", {
      includeGitStatus: false,
      includeTasks: false,
    });
    expect(withoutTasks.tasks).toBeUndefined();
    expect(withoutTasks.agentInfo).toEqual(agents);
    expect(getTasks).toHaveBeenCalledTimes(1);
  });
});

describe("ContextService git integration", () => {
  it("includes Git status for a repository workspace", async () => {
    const fixture = await makeFixture({ initRepo: true, withGitService: true });
    await writeWorkspaceFile(fixture.root, "notes.txt", "hello\n");

    const result = await fixture.service.getContext("test", {
      includeInstructions: false,
      includeReadme: false,
    });

    expect(result.gitError).toBeUndefined();
    expect(result.gitStatus?.branch).toBe("main");
    expect(result.gitStatus?.files.map((file) => file.path)).toContain("notes.txt");
  });

  it("reports a non-repository Git error without failing the context", async () => {
    const fixture = await makeFixture({ withGitService: true });
    await writeWorkspaceFile(fixture.root, "AGENTS.md", "root agents\n");

    const result = await fixture.service.getContext("test", { includeReadme: false });

    expect(result.files.map((file) => file.relativePath)).toEqual(["AGENTS.md"]);
    expect(result.gitStatus).toBeUndefined();
    expect(result.gitError).toMatchObject({ code: "NOT_A_GIT_REPOSITORY" });
    expect(result.gitError?.message).not.toContain(fixture.root);
  });
});
