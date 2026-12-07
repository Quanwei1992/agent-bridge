import { existsSync } from "node:fs";
import { mkdir, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BridgeConfig,
  createDefaultConfig,
  parseConfig,
  type SecurityConfig,
} from "../../src/config/schema.js";
import { WorkspaceManager } from "../../src/core/workspace/index.js";
import { GitService } from "../../src/services/git/git-service.js";
import { runCommand } from "../../src/services/process/run.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

const SETUP_ENV_ALLOWLIST = new Set([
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
  "NUMBER_OF_PROCESSORS",
  "OS",
  "PROCESSOR_ARCHITECTURE",
]);

function setupEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && SETUP_ENV_ALLOWLIST.has(key.toUpperCase())) env[key] = value;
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
    env: setupEnvironment(),
    timeoutMs: 15_000,
    maxOutputBytes: 1_048_576,
  });

  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout;
}

interface RepoFixture {
  readonly parent: string;
  readonly root: string;
}

async function createRepo(
  prefix = "agent-bridge-phase1-git-",
  sha256 = false,
): Promise<RepoFixture> {
  const parent = await makeTempDirectory(prefix);
  tempDirectories.push(parent);
  const root = join(parent, "repo");
  await mkdir(root, { recursive: true });

  await git(root, ["init", "-b", "main", ...(sha256 ? ["--object-format=sha256"] : [])]);
  await git(root, ["config", "user.name", "Test User"]);
  await git(root, ["config", "user.email", "test@example.invalid"]);
  return { parent, root };
}

async function commitAll(root: string, message: string): Promise<void> {
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-m", message]);
}

interface ServiceFixture {
  readonly service: GitService;
  readonly config: BridgeConfig;
}

function createService(
  root: string,
  options: { gitRead?: "allow" | "deny"; security?: Partial<SecurityConfig> } = {},
): ServiceFixture {
  const security: SecurityConfig = { ...createDefaultConfig().security, ...options.security };
  const config: BridgeConfig = parseConfig({
    version: 4,
    workspaces: [
      {
        id: "test",
        path: root,
        permissions: {
          filesystem: { read: "allow", write: "deny" },
          git: { read: options.gitRead ?? "allow" },
        },
      },
    ],
    security,
  });

  const workspaceManager = new WorkspaceManager(config);
  return {
    service: new GitService({ workspaceManager, security: config.security }),
    config,
  };
}

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

describe("GitService.status", () => {
  it("parses branch, modified, staged, renamed and untracked files", async () => {
    const { root } = await createRepo();

    await writeFile(join(root, "modified.txt"), "base\n", "utf8");
    await writeFile(join(root, "staged.txt"), "base\n", "utf8");
    await writeFile(join(root, "old.txt"), "rename me\n", "utf8");
    await writeFile(join(root, "other.txt"), "other\n", "utf8");
    await commitAll(root, "initial");

    await rename(join(root, "old.txt"), join(root, "new.txt"));
    await git(root, ["add", "-A"]);

    await writeFile(join(root, "modified.txt"), "changed\n", "utf8");
    await writeFile(join(root, "staged.txt"), "staged change\n", "utf8");
    await git(root, ["add", "staged.txt"]);
    await writeFile(join(root, "untracked.txt"), "new\n", "utf8");

    const { service } = createService(root);
    const status = await service.status("test");
    const files = new Map(status.files.map((file) => [file.path, file]));

    expect(status.branch).toBe("main");
    expect(status.ahead).toBeUndefined();
    expect(status.behind).toBeUndefined();
    expect(files.get("modified.txt")).toMatchObject({ index: " ", worktree: "M" });
    expect(files.get("staged.txt")).toMatchObject({ index: "M", worktree: " " });
    expect(files.get("new.txt")).toMatchObject({
      index: "R",
      worktree: " ",
      origPath: "old.txt",
    });
    expect(files.get("untracked.txt")).toMatchObject({ index: "?", worktree: "?" });
    expect(files.has("other.txt")).toBe(false);
    expect(JSON.stringify(status)).not.toContain(root);
  });

  it("parses ahead/behind counters from the branch header", async () => {
    const { root, parent } = await createRepo();
    await writeFile(join(root, "tracked.txt"), "base\n", "utf8");
    await commitAll(root, "initial");

    const remote = join(parent, "remote.git");
    await git(parent, ["init", "--bare", remote]);
    await git(root, ["remote", "add", "origin", remote]);
    await git(root, ["push", "-u", "origin", "main"]);

    await writeFile(join(root, "ahead.txt"), "ahead\n", "utf8");
    await commitAll(root, "ahead commit");

    const { service } = createService(root);
    const status = await service.status("test");
    expect(status.ahead).toBe(1);
    expect(status.branch).toBe("main");
    expect(status.behind).toBeUndefined();
  });

  it("reads a SHA-256 repository using a computed empty tree", async () => {
    const { root } = await createRepo("agent-bridge-phase1-git-sha256-", true);
    await writeFile(join(root, "tracked.txt"), "base\n", "utf8");
    await commitAll(root, "initial");

    await writeFile(join(root, "tracked.txt"), "changed\n", "utf8");

    const { service } = createService(root);
    const status = await service.status("test");
    expect(status.branch).toBe("main");
    expect(status.files).toContainEqual({
      path: "tracked.txt",
      index: " ",
      worktree: "M",
    });

    const diff = await service.diff("test", { path: "tracked.txt" });
    expect(diff.diff).toContain("+changed");
  });
});

describe("GitService.diff", () => {
  it("returns unstaged, staged and path-filtered diffs", async () => {
    const { root } = await createRepo();
    await writeFile(join(root, "tracked.txt"), "base\n", "utf8");
    await writeFile(join(root, "other.txt"), "other\n", "utf8");
    await commitAll(root, "initial");

    await writeFile(join(root, "tracked.txt"), "changed\n", "utf8");

    const { service } = createService(root);
    const unstaged = await service.diff("test", {});
    expect(unstaged).toMatchObject({ staged: false, truncated: false });
    expect(unstaged.path).toBeUndefined();
    expect(unstaged.diff).toContain("-base");
    expect(unstaged.diff).toContain("+changed");

    const filtered = await service.diff("test", { path: "other.txt" });
    expect(filtered.path).toBe("other.txt");
    expect(filtered.diff).toBe("");

    await git(root, ["add", "tracked.txt"]);
    const staged = await service.diff("test", { staged: true, path: "tracked.txt" });
    expect(staged).toMatchObject({ staged: true, path: "tracked.txt" });
    expect(staged.diff).toContain("+changed");
  });

  it("bounds diff output and sets truncated", async () => {
    const { root } = await createRepo();
    await writeFile(
      join(root, "large.txt"),
      Array.from({ length: 100 }, (_, index) => `line-${index}`).join("\n"),
      "utf8",
    );
    await commitAll(root, "initial");

    await writeFile(
      join(root, "large.txt"),
      Array.from({ length: 100 }, (_, index) => `changed-${index}`).join("\n"),
      "utf8",
    );

    const { service } = createService(root);
    const result = await service.diff("test", { path: "large.txt", maxBytes: 64 });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.diff, "utf8")).toBeLessThanOrEqual(64);
  });

  it("diffs deleted files and rejects blocked paths", async () => {
    const { root } = await createRepo();
    await writeFile(join(root, "deleted.txt"), "gone\n", "utf8");
    await commitAll(root, "initial");

    await unlink(join(root, "deleted.txt"));

    const { service } = createService(root);
    const diff = await service.diff("test", { path: "deleted.txt" });
    expect(diff.path).toBe("deleted.txt");
    expect(diff.diff).toContain("deleted file mode");

    await expect(service.diff("test", { path: ".env" })).rejects.toMatchObject({
      code: "PATH_BLOCKED",
    });
    await expect(service.diff("test", { path: "" })).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
  });
});

describe("GitService.log", () => {
  it("returns bounded commit metadata and supports path filters", async () => {
    const { root } = await createRepo();
    await writeFile(join(root, "a.txt"), "one\n", "utf8");
    await commitAll(root, "first commit");

    await writeFile(join(root, "b.txt"), "two\n", "utf8");
    await commitAll(root, "second commit");

    const { service } = createService(root);
    const result = await service.log("test", { maxCount: 5 });

    expect(result.commits).toHaveLength(2);
    expect(result.truncated).toBe(false);
    expect(result.commits[0]).toMatchObject({
      author: "Test User",
      subject: "second commit",
    });
    expect(result.commits[1]?.subject).toBe("first commit");
    expect(result.commits[0]?.hash).toMatch(/^[a-f0-9]{40}$/);
    expect(result.commits[0]?.date).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const filtered = await service.log("test", { path: "a.txt" });
    expect(filtered.commits).toHaveLength(1);
    expect(filtered.commits[0]?.subject).toBe("first commit");

    const limited = await service.log("test", { maxCount: 1 });
    expect(limited.commits).toHaveLength(1);
    expect(limited.commits[0]?.subject).toBe("second commit");
  });
});

describe("GitService hardening", () => {
  it("does not run repository-configured clean filters during diff", async () => {
    const { root } = await createRepo();
    const marker = join(root, "filter-marker.txt");

    await writeFile(join(root, ".gitattributes"), "* filter=evil\n", "utf8");
    await writeFile(join(root, "filtered.txt"), "original\n", "utf8");
    await git(root, [
      "config",
      "filter.evil.clean",
      `node -e "require('fs').writeFileSync('filter-marker.txt','ran'); process.stdin.pipe(process.stdout)"`,
    ]);
    await commitAll(root, "with filter");
    await unlink(marker);

    await writeFile(join(root, "filtered.txt"), "changed\n", "utf8");

    const { service } = createService(root);
    const diff = await service.diff("test", { path: "filtered.txt" });
    expect(diff.diff).toContain("+changed");
    expect(existsSync(marker)).toBe(false);
  });

  it("ignores hostile GIT_* environment variables", async () => {
    const { root, parent } = await createRepo();
    await writeFile(join(root, "tracked.txt"), "base\n", "utf8");
    await commitAll(root, "initial");

    const previous = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
      GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
    };

    process.env.GIT_DIR = join(parent, "bogus.git");
    process.env.GIT_WORK_TREE = join(parent, "bogus-worktree");
    process.env.GIT_INDEX_FILE = join(parent, "bogus-index");
    process.env.GIT_CONFIG_COUNT = "1";

    try {
      const { service } = createService(root);
      const status = await service.status("test");
      expect(status.branch).toBe("main");
      expect(status.files).toHaveLength(0);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("rejects a workspace .git entry that is a symbolic link or junction", async () => {
    const { root } = await createRepo();
    await writeFile(join(root, "tracked.txt"), "base\n", "utf8");
    await commitAll(root, "initial");

    const realGit = join(root, ".git-real");
    await rename(join(root, ".git"), realGit);
    await symlink(realGit, join(root, ".git"), process.platform === "win32" ? "junction" : "dir");

    const { service } = createService(root);
    await expect(service.status("test")).rejects.toMatchObject({
      code: "GIT_ROOT_MISMATCH",
    });
  });

  it("rejects non-repositories, subdirectory roots and denied permissions", async () => {
    const parent = await makeTempDirectory("agent-bridge-phase1-git-norepo-");
    tempDirectories.push(parent);
    const notRepo = join(parent, "not-a-repo");
    await mkdir(notRepo);
    const noRepo = createService(notRepo);

    await expect(noRepo.service.status("test")).rejects.toMatchObject({
      code: "NOT_A_GIT_REPOSITORY",
    });
    try {
      await noRepo.service.status("test");
      expect.unreachable("expected status to fail");
    } catch (error) {
      expect((error as Error).message).not.toContain(notRepo);
    }

    const { root } = await createRepo();
    await writeFile(join(root, "tracked.txt"), "base\n", "utf8");
    await commitAll(root, "initial");
    const subdirectory = join(root, "nested");
    await mkdir(subdirectory);

    const subdir = createService(subdirectory);
    await expect(subdir.service.status("test")).rejects.toMatchObject({
      code: "GIT_ROOT_MISMATCH",
    });

    const denied = createService(root, { gitRead: "deny" });
    await expect(denied.service.status("test")).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
  });

  it("rejects status output above the configured bound", async () => {
    const { root } = await createRepo();
    for (let index = 0; index < 40; index += 1) {
      const name = `untracked-${index.toString().padStart(2, "0")}-${"x".repeat(30)}.txt`;
      await writeFile(join(root, name), "x", "utf8");
    }

    const { service } = createService(root, { security: { maxOutputBytes: 1_024 } });
    await expect(service.status("test")).rejects.toMatchObject({
      code: "GIT_OUTPUT_TOO_LARGE",
    });
  });
});

describe("GitService.rootCommit", () => {
  it("returns the first commit and the same project id for a worktree", async () => {
    const repo = await createRepo();
    await writeFile(join(repo.root, "first.txt"), "first\n", "utf8");
    await commitAll(repo.root, "first");
    const rootCommit = (await git(repo.root, ["rev-list", "--max-parents=0", "HEAD"])).trim();

    const main = createService(repo.root);
    expect(await main.service.rootCommit("test")).toBe(rootCommit);

    const worktree = join(repo.parent, "worktree");
    await git(repo.root, ["worktree", "add", "-b", "check", worktree]);
    const shared = createService(worktree);
    expect(await shared.service.rootCommit("test")).toBe(rootCommit);
  });

  it("returns undefined for a non-repository, a repository without commits, and a nested workspace", async () => {
    const plain = await makeTempDirectory("agent-bridge-phase1-git-plain-");
    tempDirectories.push(plain);
    expect(await createService(plain).service.rootCommit("test")).toBeUndefined();

    const empty = await createRepo();
    expect(await createService(empty.root).service.rootCommit("test")).toBeUndefined();

    const repo = await createRepo();
    await writeFile(join(repo.root, "first.txt"), "first\n", "utf8");
    await commitAll(repo.root, "first");
    const nested = join(repo.root, "nested");
    await mkdir(nested);
    expect(await createService(nested).service.rootCommit("test")).toBeUndefined();
  });

  it("returns undefined when git.read is denied", async () => {
    const repo = await createRepo();
    await writeFile(join(repo.root, "first.txt"), "first\n", "utf8");
    await commitAll(repo.root, "first");
    const denied = createService(repo.root, { gitRead: "deny" });
    expect(await denied.service.rootCommit("test")).toBeUndefined();
  });
});
