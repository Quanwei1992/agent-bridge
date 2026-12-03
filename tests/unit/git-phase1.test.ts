import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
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
  return gitWithInput(cwd, args, undefined);
}

async function gitWithInput(
  cwd: string,
  args: readonly string[],
  stdin: string | Buffer | undefined,
): Promise<string> {
  const result = await runCommand("git", ["-C", cwd, ...args], {
    cwd,
    env: setupEnvironment(),
    timeoutMs: 15_000,
    maxOutputBytes: 1_048_576,
    ...(stdin === undefined ? {} : { stdin }),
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

async function createRepo(prefix = "agent-bridge-phase1-git-phase1-"): Promise<RepoFixture> {
  const parent = await makeTempDirectory(prefix);
  tempDirectories.push(parent);
  const root = join(parent, "repo");
  await mkdir(root, { recursive: true });

  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.name", "Test User"]);
  await git(root, ["config", "user.email", "test@example.invalid"]);
  await git(root, ["config", "core.autocrlf", "false"]);
  await git(root, ["config", "core.safecrlf", "false"]);
  return { parent, root };
}

async function commitAll(root: string, message: string): Promise<void> {
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-m", message]);
}

async function commitAs(root: string, message: string, author: string): Promise<void> {
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "--allow-empty", "-m", message, `--author=${author}`]);
}

async function revParse(root: string, revision: string): Promise<string> {
  return (await git(root, ["rev-parse", revision])).trim();
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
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

describe("GitService.diff Phase 1 extensions", () => {
  it("diffs resolved commit ranges and combines/dedupes path filters", async () => {
    const { root } = await createRepo();
    await writeFile(join(root, "alpha.txt"), "alpha one\n", "utf8");
    await writeFile(join(root, "beta.txt"), "beta one\n", "utf8");
    await writeFile(join(root, "gamma.txt"), "gamma one\n", "utf8");
    await commitAll(root, "first");
    const first = await revParse(root, "HEAD");
    await git(root, ["branch", "base"]);

    await writeFile(join(root, "alpha.txt"), "alpha two\n", "utf8");
    await writeFile(join(root, "beta.txt"), "beta two\n", "utf8");
    await writeFile(join(root, "gamma.txt"), "gamma two\n", "utf8");
    await commitAll(root, "second");
    const second = await revParse(root, "HEAD");

    const { service } = createService(root);
    const byOid = await service.diff("test", {
      from: first,
      to: second,
      paths: ["alpha.txt", "beta.txt"],
    });
    expect(byOid).toMatchObject({ staged: false, truncated: false });
    expect(byOid.path).toBeUndefined();
    expect(byOid.statOnly).toBeUndefined();
    expect(byOid.diff).toContain("a/alpha.txt");
    expect(byOid.diff).toContain("a/beta.txt");
    expect(byOid.diff).not.toContain("gamma.txt");

    const byRef = await service.diff("test", { from: "base", to: "HEAD" });
    expect(byRef.diff).toContain("alpha one");
    expect(byRef.diff).toContain("alpha two");

    const combined = await service.diff("test", {
      from: first,
      to: second,
      path: "alpha.txt",
      paths: ["beta.txt", "alpha.txt"],
    });
    expect(combined.path).toBe("alpha.txt");
    expect(combined.diff).toContain("a/beta.txt");
    expect(combined.diff.split("diff --git a/alpha.txt").length - 1).toBe(1);
  });

  it("returns stat-only output for a commit range", async () => {
    const { root } = await createRepo();
    await writeFile(join(root, "alpha.txt"), "alpha one\n", "utf8");
    await writeFile(join(root, "beta.txt"), "beta one\n", "utf8");
    await commitAll(root, "first");
    const first = await revParse(root, "HEAD");

    await writeFile(join(root, "alpha.txt"), "alpha two\n", "utf8");
    await writeFile(join(root, "beta.txt"), "beta two\n", "utf8");
    await commitAll(root, "second");

    const { service } = createService(root);
    const result = await service.diff("test", {
      from: first,
      to: "HEAD",
      statOnly: true,
    });

    expect(result.statOnly).toBe(true);
    expect(result.staged).toBe(false);
    expect(result.truncated).toBe(false);
    expect(result.diff).toMatch(/alpha\.txt\s+\|/);
    expect(result.diff).toMatch(/beta\.txt\s+\|/);
    expect(result.diff).not.toContain("diff --git");
  });

  it("rejects staged ranges, one-sided ranges, invalid refs and unsafe paths", async () => {
    const { root } = await createRepo();
    await writeFile(join(root, "tracked.txt"), "base\n", "utf8");
    await commitAll(root, "first");
    const first = await revParse(root, "HEAD");
    await writeFile(join(root, "tracked.txt"), "changed\n", "utf8");
    await commitAll(root, "second");
    const second = await revParse(root, "HEAD");

    const { service } = createService(root);
    await expect(
      service.diff("test", { staged: true, from: first, to: second }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(service.diff("test", { from: first })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await expect(service.diff("test", { to: second })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });

    await expect(service.diff("test", { from: "-1", to: "HEAD" })).rejects.toMatchObject({
      code: "INVALID_REF",
    });
    await expect(service.diff("test", { from: "HEAD~1..HEAD", to: "HEAD" })).rejects.toMatchObject({
      code: "INVALID_REF",
    });
    await expect(
      service.diff("test", { from: "does-not-exist", to: "HEAD" }),
    ).rejects.toMatchObject({ code: "INVALID_REF" });

    await expect(service.diff("test", { paths: ["../outside.txt"] })).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
    await expect(service.diff("test", { paths: [".env"] })).rejects.toMatchObject({
      code: "PATH_BLOCKED",
    });
    await expect(service.diff("test", { path: "C:\\outside.txt" })).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
    await expect(
      service.diff("test", { paths: Array.from({ length: 21 }, () => "tracked.txt") }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });
});

describe("GitService.show", () => {
  it("shows text at a resolved ref with line ranges and a full-blob hash", async () => {
    const { root } = await createRepo();
    const original = "one\ntwo\nthree\n";
    await writeFile(join(root, "text.txt"), original, "utf8");
    await commitAll(root, "first");
    const first = await revParse(root, "HEAD");

    await writeFile(join(root, "text.txt"), "changed\n", "utf8");
    await commitAll(root, "second");

    const { service } = createService(root);
    const slice = await service.show("test", {
      ref: "HEAD~1",
      path: "text.txt",
      startLine: 2,
      maxLines: 1,
    });

    expect(slice.ref).toBe(first);
    expect(slice.ref).toMatch(/^[a-f0-9]{40}$/);
    expect(slice.path).toBe("text.txt");
    expect(slice.binary).toBe(false);
    expect(slice.content).toBe("two\n");
    expect(slice.startLine).toBe(2);
    expect(slice.endLine).toBe(2);
    expect(slice.totalLines).toBe(3);
    expect(slice.truncated).toBe(true);
    expect(slice.size).toBe(Buffer.byteLength(original, "utf8"));
    expect(slice.sha256).toBe(sha256Hex(original));

    const current = await service.show("test", { ref: "HEAD", path: "text.txt" });
    expect(current.content).toBe("changed\n");
    expect(current.startLine).toBe(1);
    expect(current.endLine).toBe(1);
    expect(current.totalLines).toBe(1);
    expect(current.truncated).toBe(false);
    expect(current.sha256).toBe(sha256Hex("changed\n"));

    const emptyWindow = await service.show("test", {
      ref: "HEAD",
      path: "text.txt",
      startLine: 10,
    });
    expect(emptyWindow.content).toBe("");
    expect(emptyWindow.startLine).toBe(10);
    expect(emptyWindow.endLine).toBe(9);
    expect(emptyWindow.truncated).toBe(false);
  });

  it("preserves CRLF line endings and hashes the blob bytes", async () => {
    const { root } = await createRepo();
    const content = "alpha\r\nbeta\r\n";
    await writeFile(join(root, "crlf.txt"), content, "utf8");
    await commitAll(root, "crlf");

    const { service } = createService(root);
    const result = await service.show("test", { ref: "HEAD", path: "crlf.txt" });

    expect(result.binary).toBe(false);
    expect(result.content).toBe(content);
    expect(result.startLine).toBe(1);
    expect(result.endLine).toBe(2);
    expect(result.totalLines).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.size).toBe(Buffer.byteLength(content, "utf8"));
    expect(result.sha256).toBe(sha256Hex(content));
  });

  it("reports binary blobs without returning content or a partial hash", async () => {
    const { root } = await createRepo();
    const bytes = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0x0a]);
    await writeFile(join(root, "binary.bin"), bytes);
    await commitAll(root, "binary");

    const { service } = createService(root);
    const result = await service.show("test", { ref: "HEAD", path: "binary.bin" });

    expect(result.binary).toBe(true);
    expect(result.content).toBeUndefined();
    expect(result.sha256).toBeUndefined();
    expect(result.size).toBeUndefined();
    expect(result.truncated).toBe(false);
  });

  it("rejects missing, blocked, colon and outside paths", async () => {
    const { root } = await createRepo();
    await writeFile(join(root, "tracked.txt"), "base\n", "utf8");
    await commitAll(root, "first");

    const { service } = createService(root);
    await expect(service.show("test", { ref: "HEAD", path: "missing.txt" })).rejects.toMatchObject({
      code: "GIT_COMMAND_FAILED",
    });
    await expect(service.show("test", { ref: "HEAD", path: ".env" })).rejects.toMatchObject({
      code: "PATH_BLOCKED",
    });
    await expect(
      service.show("test", { ref: "HEAD", path: "nested/a:b.txt" }),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });
    await expect(
      service.show("test", { ref: "HEAD", path: "../outside.txt" }),
    ).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
  });

  it("rejects invalid refs and refuses output above the configured bound", async () => {
    const { root } = await createRepo();
    await writeFile(join(root, "large.txt"), "x".repeat(4_096), "utf8");
    await commitAll(root, "large");

    const { service } = createService(root);
    await expect(service.show("test", { ref: "-1", path: "large.txt" })).rejects.toMatchObject({
      code: "INVALID_REF",
    });
    await expect(
      service.show("test", { ref: "HEAD..HEAD", path: "large.txt" }),
    ).rejects.toMatchObject({ code: "INVALID_REF" });
    await expect(
      service.show("test", { ref: "missing-ref", path: "large.txt" }),
    ).rejects.toMatchObject({ code: "INVALID_REF" });

    const bounded = createService(root, { security: { maxOutputBytes: 1_024 } });
    await expect(
      bounded.service.show("test", { ref: "HEAD", path: "large.txt" }),
    ).rejects.toMatchObject({ code: "GIT_OUTPUT_TOO_LARGE" });
  });
});

describe("GitService.log Phase 1 extensions", () => {
  async function createHistory(): Promise<{ root: string; commits: string[] }> {
    const { root } = await createRepo();
    await writeFile(join(root, "a.txt"), "one\n", "utf8");
    await commitAs(root, "first", "Alice <alice@example.invalid>");
    const first = await revParse(root, "HEAD");
    await git(root, ["tag", "v1"]);

    await writeFile(join(root, "a.txt"), "two\n", "utf8");
    await commitAs(root, "second", "Bob <bob@example.invalid>");
    await git(root, ["branch", "feature"]);

    await writeFile(join(root, "b.txt"), "one\n", "utf8");
    await commitAs(root, "third", "Alice <alice@example.invalid>");
    await writeFile(join(root, "b.txt"), "two\n", "utf8");
    await commitAs(root, "fourth", "Bob <bob@example.invalid>");
    await writeFile(join(root, "b.txt"), "three\n", "utf8");
    await commitAs(root, "fifth", "Alice <alice@example.invalid>");

    return { root, commits: [first] };
  }

  it("preserves GIT_COMMAND_FAILED when the repository has no commits", async () => {
    const { root } = await createRepo();
    const { service } = createService(root);
    await expect(service.log("test", {})).rejects.toMatchObject({
      code: "GIT_COMMAND_FAILED",
    });
  });

  it("paginates with an opaque cursor and stops at the end", async () => {
    const { root } = await createHistory();
    const { service } = createService(root);

    const firstPage = await service.log("test", { maxCount: 2 });
    expect(firstPage.commits.map((commit) => commit.subject)).toEqual(["fifth", "fourth"]);
    expect(firstPage.truncated).toBe(false);
    const firstCursor = firstPage.nextCursor;
    expect(firstCursor).toBeDefined();
    if (firstCursor === undefined) throw new Error("expected a first page cursor");

    const secondPage = await service.log("test", { maxCount: 2, cursor: firstCursor });
    expect(secondPage.commits.map((commit) => commit.subject)).toEqual(["third", "second"]);
    expect(secondPage.truncated).toBe(false);
    const secondCursor = secondPage.nextCursor;
    expect(secondCursor).toBeDefined();
    if (secondCursor === undefined) throw new Error("expected a second page cursor");

    const thirdPage = await service.log("test", { maxCount: 2, cursor: secondCursor });
    expect(thirdPage.commits.map((commit) => commit.subject)).toEqual(["first"]);
    expect(thirdPage.truncated).toBe(false);
    expect(thirdPage.nextCursor).toBeUndefined();
  });

  it("keeps a cursor pinned to the resolved commit when HEAD moves", async () => {
    const { root } = await createHistory();
    const { service } = createService(root);

    const firstPage = await service.log("test", { maxCount: 2 });
    const cursor = firstPage.nextCursor;
    if (cursor === undefined) throw new Error("expected a cursor");

    await writeFile(join(root, "c.txt"), "later\n", "utf8");
    await commitAs(root, "sixth", "Alice <alice@example.invalid>");

    const secondPage = await service.log("test", { maxCount: 2, cursor });
    expect(secondPage.commits.map((commit) => commit.subject)).toEqual(["third", "second"]);
  });

  it("filters by ref and author with literal matching", async () => {
    const { root } = await createHistory();
    const { service } = createService(root);

    const feature = await service.log("test", { ref: "feature", maxCount: 10 });
    expect(feature.commits.map((commit) => commit.subject)).toEqual(["second", "first"]);

    const tag = await service.log("test", { ref: "v1", maxCount: 10 });
    expect(tag.commits.map((commit) => commit.subject)).toEqual(["first"]);

    const alice = await service.log("test", { author: "Alice", maxCount: 10 });
    expect(alice.commits.map((commit) => commit.subject)).toEqual(["fifth", "third", "first"]);

    await writeFile(join(root, "literal.txt"), "literal\n", "utf8");
    await commitAs(root, "special", "Test.User <test.user@example.invalid>");
    await commitAs(root, "similar", "TestXUser <testx.user@example.invalid>");

    const literal = await service.log("test", { author: "Test.User", maxCount: 10 });
    expect(literal.commits.map((commit) => commit.subject)).toEqual(["special"]);
  });

  it("rejects invalid cursors, refs and author filters", async () => {
    const { root } = await createHistory();
    const { service } = createService(root);
    const head = await revParse(root, "HEAD");
    const feature = await revParse(root, "feature");

    await expect(service.log("test", { cursor: "not-base64" })).rejects.toMatchObject({
      code: "INVALID_CURSOR",
    });
    await expect(
      service.log("test", {
        cursor: Buffer.from(JSON.stringify({ v: 1, offset: -1, ref: head }), "utf8").toString(
          "base64",
        ),
      }),
    ).rejects.toMatchObject({ code: "INVALID_CURSOR" });
    await expect(
      service.log("test", {
        cursor: Buffer.from(JSON.stringify({ v: 2, offset: 1, ref: head }), "utf8").toString(
          "base64",
        ),
      }),
    ).rejects.toMatchObject({ code: "INVALID_CURSOR" });

    const page = await service.log("test", { maxCount: 1 });
    const cursor = page.nextCursor;
    if (cursor === undefined) throw new Error("expected a cursor");
    await expect(service.log("test", { cursor, ref: "feature" })).rejects.toMatchObject({
      code: "INVALID_CURSOR",
    });
    expect(feature).not.toBe(head);

    await expect(service.log("test", { ref: "-1" })).rejects.toMatchObject({
      code: "INVALID_REF",
    });
    await expect(service.log("test", { ref: "HEAD..HEAD" })).rejects.toMatchObject({
      code: "INVALID_REF",
    });
    await expect(service.log("test", { ref: "missing-ref" })).rejects.toMatchObject({
      code: "INVALID_REF",
    });

    await expect(service.log("test", { author: "-Alice" })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await expect(service.log("test", { author: "x".repeat(201) })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });
});

describe("GitService.branchList", () => {
  it("returns empty lists for a repository with no commits", async () => {
    const { root } = await createRepo();
    const { service } = createService(root);
    await expect(service.branchList("test")).resolves.toMatchObject({
      branches: [],
      tags: [],
      truncated: false,
    });
  });

  it("lists local branches, remote-tracking branches and tags without URLs", async () => {
    const { root } = await createRepo();
    await writeFile(join(root, "tracked.txt"), "base\n", "utf8");
    await commitAll(root, "initial");
    await git(root, ["branch", "feature"]);
    await git(root, ["tag", "-a", "v1", "-m", "version one"]);
    await git(root, ["remote", "add", "origin", "https://example.invalid/secret.git"]);
    await git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    await git(root, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    await git(root, ["branch", "--set-upstream-to=origin/main", "main"]);

    const tagOid = await revParse(root, "v1");
    const { service } = createService(root);
    const result = await service.branchList("test");

    expect(result.truncated).toBe(false);
    expect(result.branches.map((branch) => branch.name)).toEqual([
      "feature",
      "main",
      "origin/main",
    ]);
    expect(result.branches.map((branch) => branch.type)).toEqual(["branch", "branch", "remote"]);
    expect(result.branches.find((branch) => branch.name === "main")?.upstream).toBe("origin/main");
    expect(result.branches.some((branch) => branch.name.endsWith("/HEAD"))).toBe(false);

    expect(result.tags).toHaveLength(1);
    expect(result.tags[0]).toMatchObject({ name: "v1", oid: tagOid, type: "tag" });

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("example.invalid");
    expect(serialized).not.toContain("https://");
    expect(serialized).not.toContain("secret.git");
  });

  it("caps the result at 500 refs and rejects oversized raw output", async () => {
    const { root } = await createRepo();
    await writeFile(join(root, "tracked.txt"), "base\n", "utf8");
    await commitAll(root, "initial");
    const head = await revParse(root, "HEAD");

    const refs = Array.from(
      { length: 501 },
      (_, index) => `create refs/heads/branch-${index.toString().padStart(4, "0")} ${head}`,
    );
    await gitWithInput(root, ["update-ref", "--stdin"], `${refs.join("\n")}\n`);

    const { service } = createService(root);
    const result = await service.branchList("test");
    expect(result.truncated).toBe(true);
    expect(result.branches).toHaveLength(500);
    expect(result.branches[0]?.name).toBe("branch-0000");
    expect(result.branches[499]?.name).toBe("branch-0499");
    expect(result.tags).toHaveLength(0);

    const bounded = createService(root, { security: { maxOutputBytes: 1_024 } });
    await expect(bounded.service.branchList("test")).rejects.toMatchObject({
      code: "GIT_OUTPUT_TOO_LARGE",
    });
  });
});
