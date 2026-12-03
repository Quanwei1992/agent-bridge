import { createHash } from "node:crypto";
import { mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BridgeConfig, parseConfig } from "../../src/config/schema.js";
import { createBridgeServices } from "../../src/mcp/services.js";
import { type RunningBridgeServer, startBridgeServer } from "../../src/mcp/transport.js";
import { runCommand } from "../../src/services/process/run.js";
import { createSilentLogger } from "../../src/shared/logger.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const silentLogger = createSilentLogger();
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

async function commitAll(root: string, message: string): Promise<void> {
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-m", message]);
}

function hashOf(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

interface PermissionsView {
  readonly filesystem: { readonly read: string; readonly write: string };
  readonly git: { readonly read: string };
  readonly agent: { readonly run: string };
}

interface WorkspaceSummaryView {
  readonly id: string;
  readonly name: string;
  readonly rootLabel: string;
  readonly permissions: PermissionsView;
  readonly available: boolean;
  readonly unavailableReason?: string;
}

interface WorkspaceListResult {
  readonly workspaces: WorkspaceSummaryView[];
}

interface TreeEntryView {
  readonly path: string;
  readonly name: string;
  readonly type: "file" | "directory" | "symlink";
  readonly size?: number;
}

interface TreeResult {
  readonly workspaceId: string;
  readonly path: string;
  readonly entries: TreeEntryView[];
  readonly truncated: boolean;
}

interface ReadResult {
  readonly workspaceId: string;
  readonly path: string;
  readonly content: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly truncated: boolean;
  readonly sha256: string;
}

interface WriteResult {
  readonly workspaceId: string;
  readonly path: string;
  readonly created: boolean;
  readonly bytesWritten: number;
  readonly sha256: string;
}

interface PatchResult {
  readonly workspaceId: string;
  readonly path: string;
  readonly bytesWritten: number;
  readonly sha256: string;
  readonly editsApplied: number;
  readonly changed: boolean;
}

interface FindResult {
  readonly workspaceId: string;
  readonly path: string;
  readonly pattern: string;
  readonly results: Array<{ readonly path: string; readonly size: number; readonly mtime: string }>;
  readonly truncated: boolean;
  readonly scannedEntries: number;
}

interface SearchResult {
  readonly workspaceId: string;
  readonly path: string;
  readonly query: string;
  readonly results: Array<{
    readonly path: string;
    readonly line: number;
    readonly column: number;
    readonly preview: string;
  }>;
  readonly truncated: boolean;
  readonly scannedFiles: number;
}

interface StatResult {
  readonly workspaceId: string;
  readonly path: string;
  readonly type: "file" | "directory";
  readonly size: number;
  readonly mtime: string;
  readonly mode: number;
  readonly sha256?: string;
}

interface GitStatusResult {
  readonly workspaceId: string;
  readonly branch: string;
  readonly ahead?: number;
  readonly behind?: number;
  readonly files: Array<{
    readonly path: string;
    readonly index: string;
    readonly worktree: string;
    readonly origPath?: string;
  }>;
}

interface GitDiffResult {
  readonly workspaceId: string;
  readonly path?: string;
  readonly staged: boolean;
  readonly diff: string;
  readonly truncated: boolean;
}

interface GitLogResult {
  readonly workspaceId: string;
  readonly path?: string;
  readonly commits: Array<{
    readonly hash: string;
    readonly author: string;
    readonly date: string;
    readonly subject: string;
  }>;
  readonly truncated: boolean;
}

interface ToolErrorBody {
  readonly error: { readonly code: string; readonly message: string };
}

type ClientToolResult = Awaited<ReturnType<Client["callTool"]>>;

let parentDirectory: string;
let writableRoot: string;
let readonlyRoot: string;
let repoRoot: string;
let outsideRoot: string;
let running: RunningBridgeServer | undefined;
let client: Client | undefined;

function forbiddenPaths(): string[] {
  return [parentDirectory, writableRoot, readonlyRoot, repoRoot, outsideRoot].filter(
    (value) => value !== undefined && value.length > 0,
  );
}

function structured<T>(result: ClientToolResult): T {
  expect(result.isError).toBeFalsy();
  if (result.structuredContent === undefined) {
    throw new Error("expected structured content");
  }
  return result.structuredContent as T;
}

function errorBody(result: ClientToolResult): ToolErrorBody {
  expect(result.isError).toBe(true);
  const first = result.content[0];
  if (first?.type !== "text") throw new Error("expected a text error block");
  return JSON.parse(first.text) as ToolErrorBody;
}

function expectToolError(result: ClientToolResult, code: string): void {
  const body = errorBody(result);
  expect(body.error.code).toBe(code);
  expect(body.error.message.length).toBeGreaterThan(0);

  const serialized = result.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n");
  for (const forbidden of forbiddenPaths()) {
    expect(serialized).not.toContain(forbidden);
  }
  expect(serialized).not.toMatch(/[A-Za-z]:[\\/]/);
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<ClientToolResult> {
  if (client === undefined) throw new Error("MCP client is not connected");
  return client.callTool({ name, arguments: args });
}

beforeAll(async () => {
  parentDirectory = await makeTempDirectory("agent-bridge-phase1-mcp-");
  tempDirectories.push(parentDirectory);

  writableRoot = join(parentDirectory, "workspace");
  readonlyRoot = join(parentDirectory, "readonly");
  repoRoot = join(parentDirectory, "repo");
  outsideRoot = join(parentDirectory, "outside");

  await mkdir(writableRoot, { recursive: true });
  await mkdir(readonlyRoot, { recursive: true });
  await mkdir(repoRoot, { recursive: true });
  await mkdir(outsideRoot, { recursive: true });
  await mkdir(join(writableRoot, "src"), { recursive: true });
  await mkdir(join(writableRoot, "docs"), { recursive: true });
  await mkdir(join(writableRoot, "node_modules", "pkg"), { recursive: true });
  await mkdir(join(repoRoot, "sub"), { recursive: true });

  await writeFile(
    join(writableRoot, "hello.txt"),
    "line one\nline two\nline three\nline four\n",
    "utf8",
  );
  await writeFile(join(writableRoot, "search.txt"), "Alpha Marker\nbeta marker\n", "utf8");
  await writeFile(join(writableRoot, "patch.txt"), "hello world\nhello again\n", "utf8");
  await writeFile(join(writableRoot, "ambiguous.txt"), "foo foo\n", "utf8");
  await writeFile(join(writableRoot, "src", "a.ts"), "export const a = 1;\n", "utf8");
  await writeFile(join(writableRoot, "src", "b.ts"), "export const b = 2;\n", "utf8");
  await writeFile(join(writableRoot, "docs", "readme.md"), "docs marker\n", "utf8");
  await writeFile(
    join(writableRoot, "node_modules", "pkg", "ignored.ts"),
    "marker ignored\n",
    "utf8",
  );
  await writeFile(join(writableRoot, ".env"), "SECRET=value\n", "utf8");
  await writeFile(join(writableRoot, "secret.pem"), "not a real key\n", "utf8");
  await writeFile(join(outsideRoot, "outside.txt"), "outside secret\n", "utf8");
  await writeFile(join(readonlyRoot, "readme.txt"), "read only\n", "utf8");

  await symlink(
    outsideRoot,
    join(writableRoot, "linked"),
    process.platform === "win32" ? "junction" : "dir",
  );

  await git(repoRoot, ["init", "-b", "main"]);
  await git(repoRoot, ["config", "user.name", "Phase1 Test"]);
  await git(repoRoot, ["config", "user.email", "phase1@example.invalid"]);

  await writeFile(join(repoRoot, "tracked.txt"), "base\n", "utf8");
  await writeFile(join(repoRoot, "staged.txt"), "base\n", "utf8");
  await writeFile(join(repoRoot, "other.txt"), "other\n", "utf8");
  await writeFile(join(repoRoot, "old.txt"), "rename me\n", "utf8");
  await commitAll(repoRoot, "initial");

  await writeFile(join(repoRoot, "second.txt"), "two\n", "utf8");
  await commitAll(repoRoot, "second commit");

  await rename(join(repoRoot, "old.txt"), join(repoRoot, "new.txt"));
  await git(repoRoot, ["add", "-A"]);

  await writeFile(join(repoRoot, "tracked.txt"), "changed\n", "utf8");
  await writeFile(join(repoRoot, "staged.txt"), "staged change\n", "utf8");
  await git(repoRoot, ["add", "staged.txt"]);
  await writeFile(join(repoRoot, "untracked.txt"), "new\n", "utf8");

  const parsedConfig = parseConfig({
    version: 4,
    workspaces: [
      {
        id: "writable",
        name: "Writable Workspace",
        path: writableRoot,
        permissions: {
          filesystem: { read: "allow", write: "allow" },
          git: { read: "allow" },
          agent: { run: "deny" },
        },
      },
      {
        id: "readonly",
        path: readonlyRoot,
        permissions: {
          filesystem: { read: "allow", write: "deny" },
          git: { read: "allow" },
          agent: { run: "deny" },
        },
      },
      {
        id: "repo",
        path: repoRoot,
        permissions: {
          filesystem: { read: "allow", write: "deny" },
          git: { read: "allow" },
          agent: { run: "deny" },
        },
      },
      {
        id: "sub",
        path: join(repoRoot, "sub"),
        permissions: {
          filesystem: { read: "allow", write: "deny" },
          git: { read: "allow" },
          agent: { run: "deny" },
        },
      },
      {
        id: "missing",
        path: join(parentDirectory, "missing"),
        permissions: {
          filesystem: { read: "allow", write: "deny" },
          git: { read: "allow" },
          agent: { run: "deny" },
        },
      },
    ],
  });

  const config: BridgeConfig = {
    ...parsedConfig,
    server: { ...parsedConfig.server, port: 0 },
  };
  const services = createBridgeServices(config, silentLogger);

  running = await startBridgeServer({ config, env: {}, logger: silentLogger, services });
  client = new Client(
    { name: "agent-bridge-phase1-tools-test", version: "0.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(running.mcpUrl)));
}, 60_000);

afterAll(async () => {
  if (client !== undefined) await client.close().catch(() => undefined);
  if (running !== undefined) await running.close().catch(() => undefined);
  await cleanupTempDirectories(tempDirectories);
}, 60_000);

describe("Phase 1 workspace tools", () => {
  it("returns safe workspace summaries without absolute roots", async () => {
    const list = structured<WorkspaceListResult>(await call("workspace_list"));
    const byId = new Map(list.workspaces.map((workspace) => [workspace.id, workspace]));

    expect([...byId.keys()].sort()).toEqual(["missing", "readonly", "repo", "sub", "writable"]);
    expect(byId.get("writable")).toMatchObject({
      id: "writable",
      name: "Writable Workspace",
      rootLabel: "workspace",
      available: true,
      permissions: {
        filesystem: { read: "allow", write: "allow" },
        git: { read: "allow" },
        agent: { run: "deny" },
      },
    });
    expect(byId.get("missing")).toMatchObject({
      id: "missing",
      available: false,
    });
    expect(byId.get("missing")?.unavailableReason).toBeTruthy();

    const serialized = JSON.stringify(list);
    for (const forbidden of forbiddenPaths()) {
      expect(serialized).not.toContain(forbidden);
    }

    const info = structured<WorkspaceSummaryView>(
      await call("workspace_info", { workspaceId: "writable" }),
    );
    expect(info).toMatchObject({ id: "writable", available: true });
    expect(JSON.stringify(info)).not.toContain(writableRoot);

    expectToolError(
      await call("workspace_info", { workspaceId: "not-registered" }),
      "WORKSPACE_NOT_FOUND",
    );
  });

  it("returns a relative, bounded tree and never follows links", async () => {
    const tree = structured<TreeResult>(
      await call("workspace_tree", { workspaceId: "writable", depth: 2, maxEntries: 100 }),
    );

    expect(tree.workspaceId).toBe("writable");
    expect(tree.path).toBe(".");
    const paths = tree.entries.map((entry) => entry.path);
    expect(paths).toContain("src");
    expect(paths).toContain("src/a.ts");
    expect(paths).toContain("linked");
    expect(paths).not.toContain(".env");
    expect(paths).not.toContain("secret.pem");
    expect(paths).not.toContain("node_modules");
    expect(paths.some((path) => path.startsWith("linked/"))).toBe(false);

    const linked = tree.entries.find((entry) => entry.path === "linked");
    expect(linked).toMatchObject({ type: "symlink" });
    expect(linked).not.toHaveProperty("size");

    const serialized = JSON.stringify(tree);
    for (const forbidden of forbiddenPaths()) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});

describe("Phase 1 file read, write and patch tools", () => {
  it("reads line ranges and returns full-file stat hashes", async () => {
    const content = "line one\nline two\nline three\nline four\n";
    const stat = structured<StatResult>(
      await call("file_stat", { workspaceId: "writable", path: "hello.txt" }),
    );
    expect(stat).toMatchObject({
      workspaceId: "writable",
      path: "hello.txt",
      type: "file",
      size: Buffer.byteLength(content, "utf8"),
      sha256: hashOf(content),
    });
    expect(stat.mtime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(stat.mode).toBeGreaterThan(0);

    const partial = structured<ReadResult>(
      await call("file_read", {
        workspaceId: "writable",
        path: "hello.txt",
        startLine: 2,
        maxLines: 2,
      }),
    );
    expect(partial).toMatchObject({
      workspaceId: "writable",
      path: "hello.txt",
      content: "line two\nline three",
      startLine: 2,
      endLine: 3,
      totalLines: 4,
      truncated: true,
      sha256: hashOf(content),
    });

    const withoutHash = structured<StatResult>(
      await call("file_stat", {
        workspaceId: "writable",
        path: "hello.txt",
        includeHash: false,
      }),
    );
    expect(withoutHash.sha256).toBeUndefined();
  });

  it("enforces expectedHash for overwrites and supports createParents", async () => {
    const created = structured<WriteResult>(
      await call("file_write", {
        workspaceId: "writable",
        path: "created.txt",
        content: "first content",
      }),
    );
    expect(created).toMatchObject({
      workspaceId: "writable",
      path: "created.txt",
      created: true,
      bytesWritten: 13,
      sha256: hashOf("first content"),
    });

    expectToolError(
      await call("file_write", {
        workspaceId: "writable",
        path: "created.txt",
        content: "without hash",
      }),
      "HASH_REQUIRED",
    );
    expectToolError(
      await call("file_write", {
        workspaceId: "writable",
        path: "created.txt",
        content: "wrong hash",
        expectedHash: "0".repeat(64),
      }),
      "HASH_MISMATCH",
    );

    const overwritten = structured<WriteResult>(
      await call("file_write", {
        workspaceId: "writable",
        path: "created.txt",
        content: "second content",
        expectedHash: created.sha256,
      }),
    );
    expect(overwritten).toMatchObject({
      created: false,
      bytesWritten: 14,
      sha256: hashOf("second content"),
    });

    expectToolError(
      await call("file_write", {
        workspaceId: "writable",
        path: "nested/deep/file.txt",
        content: "nested",
      }),
      "NOT_FOUND",
    );

    const nested = structured<WriteResult>(
      await call("file_write", {
        workspaceId: "writable",
        path: "nested/deep/file.txt",
        content: "nested",
        createParents: true,
      }),
    );
    expect(nested.created).toBe(true);
    const nestedRead = structured<ReadResult>(
      await call("file_read", { workspaceId: "writable", path: "nested/deep/file.txt" }),
    );
    expect(nestedRead.content).toBe("nested");
  });

  it("applies literal patches and reports ambiguity and hash conflicts", async () => {
    const content = "hello world\nhello again\n";
    const stat = structured<StatResult>(
      await call("file_stat", { workspaceId: "writable", path: "patch.txt" }),
    );
    expect(stat.sha256).toBe(hashOf(content));

    const patched = structured<PatchResult>(
      await call("file_patch", {
        workspaceId: "writable",
        path: "patch.txt",
        expectedHash: stat.sha256,
        edits: [
          { oldText: "hello", newText: "hi", replaceAll: true },
          { oldText: "again", newText: "later" },
        ],
      }),
    );
    expect(patched).toMatchObject({
      editsApplied: 2,
      changed: true,
      sha256: hashOf("hi world\nhi later\n"),
    });

    const patchedContent = structured<ReadResult>(
      await call("file_read", { workspaceId: "writable", path: "patch.txt" }),
    );
    expect(patchedContent.content).toBe("hi world\nhi later");

    const ambiguous = structured<StatResult>(
      await call("file_stat", { workspaceId: "writable", path: "ambiguous.txt" }),
    );
    expectToolError(
      await call("file_patch", {
        workspaceId: "writable",
        path: "ambiguous.txt",
        expectedHash: ambiguous.sha256,
        edits: [{ oldText: "foo", newText: "bar" }],
      }),
      "PATCH_AMBIGUOUS",
    );
    expectToolError(
      await call("file_patch", {
        workspaceId: "writable",
        path: "ambiguous.txt",
        expectedHash: ambiguous.sha256,
        edits: [{ oldText: "missing", newText: "bar" }],
      }),
      "PATCH_NOT_APPLIED",
    );
    expectToolError(
      await call("file_patch", {
        workspaceId: "writable",
        path: "patch.txt",
        expectedHash: "0".repeat(64),
        edits: [{ oldText: "hi", newText: "hello", replaceAll: true }],
      }),
      "HASH_MISMATCH",
    );

    const unchanged = structured<ReadResult>(
      await call("file_read", { workspaceId: "writable", path: "patch.txt" }),
    );
    expect(unchanged.content).toBe("hi world\nhi later");
  });

  it("finds globs and literal search matches with bounds", async () => {
    const found = structured<FindResult>(
      await call("file_find", { workspaceId: "writable", pattern: "*.ts" }),
    );
    expect(found.results.map((entry) => entry.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(found.truncated).toBe(false);

    const limited = structured<FindResult>(
      await call("file_find", { workspaceId: "writable", pattern: "*.ts", maxResults: 1 }),
    );
    expect(limited.results).toHaveLength(1);
    expect(limited.truncated).toBe(true);

    const searched = structured<SearchResult>(
      await call("file_search", { workspaceId: "writable", query: "marker" }),
    );
    expect(searched.results).toEqual(
      expect.arrayContaining([
        { path: "search.txt", line: 1, column: 7, preview: "Alpha Marker" },
        { path: "search.txt", line: 2, column: 6, preview: "beta marker" },
        { path: "docs/readme.md", line: 1, column: 6, preview: "docs marker" },
      ]),
    );
    expect(searched.results.some((entry) => entry.path.includes("node_modules"))).toBe(false);

    const caseSensitive = structured<SearchResult>(
      await call("file_search", {
        workspaceId: "writable",
        query: "marker",
        caseSensitive: true,
      }),
    );
    expect(caseSensitive.results).toEqual(
      expect.arrayContaining([
        { path: "search.txt", line: 2, column: 6, preview: "beta marker" },
        { path: "docs/readme.md", line: 1, column: 6, preview: "docs marker" },
      ]),
    );
    expect(
      caseSensitive.results.some((entry) => entry.line === 1 && entry.path === "search.txt"),
    ).toBe(false);

    const searchLimited = structured<SearchResult>(
      await call("file_search", { workspaceId: "writable", query: "marker", maxResults: 1 }),
    );
    expect(searchLimited.results).toHaveLength(1);
    expect(searchLimited.truncated).toBe(true);
  });
});

describe("Phase 1 path safety", () => {
  it("blocks secret and Git metadata paths", async () => {
    expectToolError(
      await call("file_read", { workspaceId: "writable", path: ".env" }),
      "PATH_BLOCKED",
    );
    expectToolError(
      await call("file_read", { workspaceId: "writable", path: "secret.pem" }),
      "PATH_BLOCKED",
    );
    expectToolError(
      await call("file_write", { workspaceId: "writable", path: ".env", content: "x" }),
      "PATH_BLOCKED",
    );
    expectToolError(
      await call("file_read", { workspaceId: "repo", path: ".git/config" }),
      "PATH_BLOCKED",
    );
    expectToolError(await call("file_stat", { workspaceId: "repo", path: ".git" }), "PATH_BLOCKED");
  });

  it("rejects traversal, absolute, drive and UNC paths", async () => {
    expectToolError(
      await call("file_read", { workspaceId: "writable", path: "../outside.txt" }),
      "PATH_OUTSIDE_WORKSPACE",
    );
    expectToolError(
      await call("file_read", { workspaceId: "writable", path: "src/../../outside.txt" }),
      "PATH_OUTSIDE_WORKSPACE",
    );
    expectToolError(
      await call("file_read", {
        workspaceId: "writable",
        path: join(outsideRoot, "outside.txt"),
      }),
      "INVALID_PATH",
    );
    expectToolError(
      await call("file_read", { workspaceId: "writable", path: "C:\\Windows\\win.ini" }),
      "INVALID_PATH",
    );
    expectToolError(
      await call("file_read", { workspaceId: "writable", path: "\\\\server\\share\\secret.txt" }),
      "INVALID_PATH",
    );
    expectToolError(
      await call("file_read", { workspaceId: "writable", path: "/etc/passwd" }),
      "INVALID_PATH",
    );
  });

  it("rejects symlink and junction escapes", async () => {
    expectToolError(
      await call("file_read", { workspaceId: "writable", path: "linked/outside.txt" }),
      "SYMLINK_NOT_ALLOWED",
    );
    expectToolError(
      await call("file_stat", { workspaceId: "writable", path: "linked" }),
      "SYMLINK_NOT_ALLOWED",
    );
    expectToolError(
      await call("file_write", {
        workspaceId: "writable",
        path: "linked/new.txt",
        content: "escape",
      }),
      "SYMLINK_NOT_ALLOWED",
    );
  });

  it("denies writes to read-only workspaces", async () => {
    const read = structured<ReadResult>(
      await call("file_read", { workspaceId: "readonly", path: "readme.txt" }),
    );
    expect(read.content).toBe("read only");

    expectToolError(
      await call("file_write", {
        workspaceId: "readonly",
        path: "readme.txt",
        content: "changed",
      }),
      "PERMISSION_DENIED",
    );
    expectToolError(
      await call("file_patch", {
        workspaceId: "readonly",
        path: "readme.txt",
        expectedHash: hashOf("read only\n"),
        edits: [{ oldText: "read only", newText: "changed" }],
      }),
      "PERMISSION_DENIED",
    );
  });

  it("reports unavailable workspaces without leaking their path", async () => {
    expectToolError(
      await call("workspace_tree", { workspaceId: "missing" }),
      "WORKSPACE_UNAVAILABLE",
    );
    expectToolError(
      await call("file_read", { workspaceId: "missing", path: "file.txt" }),
      "WORKSPACE_UNAVAILABLE",
    );
    expectToolError(await call("git_status", { workspaceId: "missing" }), "WORKSPACE_UNAVAILABLE");
  });
});

describe("Phase 1 Git tools", () => {
  it("reports status without absolute repository paths", async () => {
    const status = structured<GitStatusResult>(await call("git_status", { workspaceId: "repo" }));
    const files = new Map(status.files.map((file) => [file.path, file]));

    expect(status.branch).toBe("main");
    expect(status.ahead).toBeUndefined();
    expect(status.behind).toBeUndefined();
    expect(files.get("tracked.txt")).toMatchObject({ index: " ", worktree: "M" });
    expect(files.get("staged.txt")).toMatchObject({ index: "M", worktree: " " });
    expect(files.get("new.txt")).toMatchObject({
      index: "R",
      worktree: " ",
      origPath: "old.txt",
    });
    expect(files.get("untracked.txt")).toMatchObject({ index: "?", worktree: "?" });
    expect(files.has("other.txt")).toBe(false);

    const serialized = JSON.stringify(status);
    for (const forbidden of forbiddenPaths()) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("returns unstaged, staged and path-filtered diffs", async () => {
    const unstaged = structured<GitDiffResult>(
      await call("git_diff", { workspaceId: "repo", path: "tracked.txt" }),
    );
    expect(unstaged).toMatchObject({ staged: false, path: "tracked.txt", truncated: false });
    expect(unstaged.diff).toContain("-base");
    expect(unstaged.diff).toContain("+changed");

    const staged = structured<GitDiffResult>(
      await call("git_diff", { workspaceId: "repo", path: "staged.txt", staged: true }),
    );
    expect(staged).toMatchObject({ staged: true, path: "staged.txt" });
    expect(staged.diff).toContain("+staged change");

    const bounded = structured<GitDiffResult>(
      await call("git_diff", { workspaceId: "repo", maxBytes: 1_024 }),
    );
    expect(bounded.staged).toBe(false);
    expect(bounded.truncated).toBe(false);
  });

  it("returns bounded logs and path filters", async () => {
    const log = structured<GitLogResult>(await call("git_log", { workspaceId: "repo" }));
    expect(log.commits).toHaveLength(2);
    expect(log.truncated).toBe(false);
    expect(log.commits[0]).toMatchObject({ author: "Phase1 Test", subject: "second commit" });
    expect(log.commits[1]?.subject).toBe("initial");
    expect(log.commits[0]?.hash).toMatch(/^[a-f0-9]{40}$/);
    expect(log.commits[0]?.date).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const filtered = structured<GitLogResult>(
      await call("git_log", { workspaceId: "repo", path: "second.txt" }),
    );
    expect(filtered.commits).toHaveLength(1);
    expect(filtered.commits[0]?.subject).toBe("second commit");

    const limited = structured<GitLogResult>(
      await call("git_log", { workspaceId: "repo", maxCount: 1 }),
    );
    expect(limited.commits).toHaveLength(1);
    expect(limited.commits[0]?.subject).toBe("second commit");

    const serialized = JSON.stringify(log);
    for (const forbidden of forbiddenPaths()) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("rejects workspaces below a repository root", async () => {
    expectToolError(await call("git_status", { workspaceId: "sub" }), "GIT_ROOT_MISMATCH");
    expectToolError(await call("git_diff", { workspaceId: "sub" }), "GIT_ROOT_MISMATCH");
    expectToolError(await call("git_log", { workspaceId: "sub" }), "GIT_ROOT_MISMATCH");
  });

  it("rejects non-repositories and blocked Git paths", async () => {
    expectToolError(await call("git_status", { workspaceId: "writable" }), "NOT_A_GIT_REPOSITORY");
    expectToolError(await call("git_diff", { workspaceId: "repo", path: ".env" }), "PATH_BLOCKED");
    expectToolError(
      await call("git_log", { workspaceId: "repo", path: "C:\\outside.txt" }),
      "INVALID_PATH",
    );
  });
});
