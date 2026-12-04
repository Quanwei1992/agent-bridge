import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BridgeConfig, parseConfig } from "../../src/config/schema.js";
import { createBridgeServices } from "../../src/mcp/services.js";
import { type RunningBridgeServer, startBridgeServer } from "../../src/mcp/transport.js";
import { runCommand } from "../../src/services/process/run.js";
import { createSilentLogger } from "../../src/shared/logger.js";
import { workspacePermissions } from "../helpers/permissions.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const silentLogger = createSilentLogger();
const tempDirectories: string[] = [];

const FAKE_RUN = String.raw`
const args = process.argv.slice(2);
const prompt = args[args.length - 1] ?? "";
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\n");
emit({ type: "step_start", part: { type: "step-start" } });
emit({ type: "tool_use", part: { tool: "read" } });
emit({ type: "text", part: { type: "text", text: "answer:" + prompt } });
emit({ type: "step_finish", part: { reason: "stop" } });
`;

interface ToolErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: Record<string, unknown>;
  };
}

interface WorkspaceStatusView {
  readonly workspaceId: string;
  readonly available: boolean;
  readonly permissions: {
    readonly filesystem: { readonly move: string; readonly delete: string };
    readonly agent: { readonly plan: string; readonly build: string };
  };
}

interface ContextView {
  readonly workspace?: {
    readonly id: string;
    readonly permissions: {
      readonly filesystem: { readonly move: string };
      readonly agent: { readonly build: string };
    };
  };
  readonly files: Array<{
    readonly relativePath: string;
    readonly content: string;
    readonly sha256: string;
  }>;
  readonly fileErrors: Array<{ readonly path: string; readonly code: string }>;
  readonly gitStatus?: { readonly branch: string };
  readonly truncated: boolean;
}

interface BatchView {
  readonly files: Array<{
    readonly path: string;
    readonly content?: string;
    readonly sha256?: string;
    readonly error?: { readonly code: string };
  }>;
  readonly truncated: boolean;
  readonly totalBytes: number;
}

interface ChangeSetView {
  readonly dryRun: boolean;
  readonly approvalRequired: boolean;
  readonly applied: Array<{
    readonly index: number;
    readonly type: string;
    readonly status: string;
    readonly path: string;
    readonly sourcePath?: string;
    readonly destinationPath?: string;
  }>;
}

interface GitLogView {
  readonly commits: Array<{ readonly hash: string; readonly subject: string }>;
  readonly nextCursor?: string;
}

interface TaskView {
  readonly taskId: string;
  readonly status: "running" | "succeeded" | "failed" | "cancelled";
  readonly output: string;
  readonly error?: { readonly code: string; readonly message: string };
}

type ClientToolResult = Awaited<ReturnType<Client["callTool"]>>;

let parentDirectory: string;
let workspaceRoot: string;
let dataDir: string;
let running: RunningBridgeServer | undefined;
let client: Client | undefined;
let services: ReturnType<typeof createBridgeServices>;

function structured<T>(result: ClientToolResult): T {
  expect(result.isError).toBeFalsy();
  if (result.structuredContent === undefined) throw new Error("expected structured content");
  return result.structuredContent as T;
}

function errorBody(result: ClientToolResult): ToolErrorBody {
  expect(result.isError).toBe(true);
  const first = result.content[0];
  if (first?.type !== "text") throw new Error("expected text error content");
  return JSON.parse(first.text) as ToolErrorBody;
}

function expectError(result: ClientToolResult, code: string): ToolErrorBody {
  const body = errorBody(result);
  expect(body.error.code).toBe(code);
  return body;
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<ClientToolResult> {
  if (client === undefined) throw new Error("MCP client is not connected");
  return client.callTool({ name, arguments: args });
}

async function git(args: readonly string[]): Promise<string> {
  const result = await runCommand("git", ["-C", workspaceRoot, ...args], {
    cwd: workspaceRoot,
    timeoutMs: 10_000,
  });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function waitForTask(taskId: string, timeoutMs = 5_000): Promise<TaskView> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = structured<TaskView>(await call("agent_task_status", { taskId }));
    if (task.status !== "running") return task;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("task did not finish in time");
}

beforeAll(async () => {
  parentDirectory = await makeTempDirectory("agent-bridge-phase1-foundation-");
  tempDirectories.push(parentDirectory);
  workspaceRoot = join(parentDirectory, "workspace");
  dataDir = join(parentDirectory, "data");
  await mkdir(join(workspaceRoot, "docs"), { recursive: true });

  await writeFile(join(workspaceRoot, "AGENTS.md"), "# Root instructions\n", "utf8");
  await writeFile(join(workspaceRoot, "README.md"), "# Project\n", "utf8");
  await writeFile(join(workspaceRoot, "docs", "AGENTS.md"), "# Docs instructions\n", "utf8");
  await writeFile(join(workspaceRoot, "docs", "design.md"), "design context\n", "utf8");
  await writeFile(join(workspaceRoot, "a.txt"), "alpha\n", "utf8");
  await writeFile(join(workspaceRoot, "b.txt"), "beta\n", "utf8");
  await writeFile(join(workspaceRoot, ".env"), "SECRET=1\n", "utf8");
  await writeFile(join(workspaceRoot, "binary.bin"), Buffer.from([0, 1, 2, 3]));
  await writeFile(join(workspaceRoot, "run"), FAKE_RUN, "utf8");

  await git(["init", "-b", "main"]);
  await git(["config", "user.name", "Phase1 Foundation"]);
  await git(["config", "user.email", "phase1-foundation@example.invalid"]);
  await writeFile(join(workspaceRoot, "tracked.txt"), "one\n", "utf8");
  await git(["add", "-A"]);
  await git(["commit", "-m", "first commit"]);
  await writeFile(join(workspaceRoot, "tracked.txt"), "two\n", "utf8");
  await git(["add", "tracked.txt"]);
  await git(["commit", "-m", "second commit"]);
  await git(["branch", "feature"]);

  const parsed = parseConfig({
    version: 6,
    agents: {
      opencode: {
        enabled: true,
        command: process.execPath,
        model: "",
        mode: "plan",
        timeoutMs: 10_000,
        maxOutputBytes: 65_536,
        maxConcurrent: 1,
      },
    },
    workspaces: [
      {
        id: "foundation",
        path: workspaceRoot,
        permissions: workspacePermissions({
          filesystem: { write: "allow", copy: "allow", move: "approval", delete: "approval" },
          agent: { plan: "allow", build: "approval" },
        }),
      },
    ],
  });
  const config: BridgeConfig = { ...parsed, server: { ...parsed.server, port: 0 } };
  services = createBridgeServices(config, silentLogger, undefined, { dataDir });
  running = await startBridgeServer({ config, env: {}, logger: silentLogger, services });

  client = new Client(
    { name: "agent-bridge-phase1-foundation-test", version: "0.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(running.mcpUrl)));
}, 60_000);

afterAll(async () => {
  if (client !== undefined) await client.close().catch(() => undefined);
  if (running !== undefined) await running.close().catch(() => undefined);
  await cleanupTempDirectories(tempDirectories);
}, 60_000);

describe("Phase 1 foundation tools", () => {
  it("reports live workspace status and v5 permissions", async () => {
    const status = structured<WorkspaceStatusView>(
      await call("workspace_status", { workspaceId: "foundation", includeTasks: true }),
    );
    expect(status).toMatchObject({
      workspaceId: "foundation",
      available: true,
      permissions: {
        filesystem: { move: "approval", delete: "approval" },
        agent: { plan: "allow", build: "approval" },
      },
    });
    expect(JSON.stringify(status)).not.toContain(workspaceRoot);
  });

  it("collects bounded workspace context without absolute paths", async () => {
    const context = structured<ContextView>(
      await call("workspace_context", {
        workspaceId: "foundation",
        path: "docs",
        files: ["docs/design.md", ".env", "missing.md"],
        includeGitStatus: true,
      }),
    );

    expect(context.workspace?.id).toBe("foundation");
    expect(context.workspace?.permissions.filesystem.move).toBe("approval");
    expect(context.workspace?.permissions.agent.build).toBe("approval");
    expect(context.files.map((file) => file.relativePath)).toEqual(
      expect.arrayContaining(["AGENTS.md", "README.md", "docs/AGENTS.md", "docs/design.md"]),
    );
    expect(context.gitStatus?.branch).toBe("main");
    expect(context.fileErrors.map((error) => error.code)).toEqual(
      expect.arrayContaining(["PATH_BLOCKED", "NOT_FOUND"]),
    );
    expect(context.truncated).toBe(false);
    expect(JSON.stringify(context)).not.toContain(workspaceRoot);
  });

  it("reads a bounded batch with per-file errors and hashes", async () => {
    const batch = structured<BatchView>(
      await call("file_read_batch", {
        workspaceId: "foundation",
        files: [
          { path: "a.txt" },
          { path: "b.txt" },
          { path: "missing.txt" },
          { path: ".env" },
          { path: "binary.bin" },
        ],
        maxBytes: 1_000,
      }),
    );

    const byPath = new Map(batch.files.map((file) => [file.path, file]));
    expect(byPath.get("a.txt")?.content).toBe("alpha");
    expect(byPath.get("a.txt")?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(byPath.get("missing.txt")?.error?.code).toBe("NOT_FOUND");
    expect(byPath.get(".env")?.error?.code).toBe("PATH_BLOCKED");
    expect(byPath.get("binary.bin")?.error?.code).toBe("BINARY_FILE");
    expect(batch.truncated).toBe(false);
    expect(batch.totalBytes).toBeGreaterThan(0);
  });

  it("supports dry-run, write, copy and approval-gated move/delete", async () => {
    const dryRun = structured<ChangeSetView>(
      await call("file_apply_changes", {
        workspaceId: "foundation",
        dryRun: true,
        changes: [{ type: "write", path: "dry-created.txt", content: "dry\n" }],
      }),
    );
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.approvalRequired).toBe(false);
    expect(await exists(join(workspaceRoot, "dry-created.txt"))).toBe(false);

    const applied = structured<ChangeSetView>(
      await call("file_apply_changes", {
        workspaceId: "foundation",
        changes: [
          { type: "write", path: "created.txt", content: "created\n" },
          { type: "copy", source: "b.txt", destination: "copied.txt" },
        ],
      }),
    );
    expect(applied.applied.map((entry) => entry.status)).toEqual(["applied", "applied"]);
    expect(await readFile(join(workspaceRoot, "created.txt"), "utf8")).toBe("created\n");
    expect(await readFile(join(workspaceRoot, "copied.txt"), "utf8")).toBe("beta\n");

    const moveDryRun = structured<ChangeSetView>(
      await call("file_apply_changes", {
        workspaceId: "foundation",
        dryRun: true,
        changes: [
          {
            type: "move",
            source: "a.txt",
            destination: "moved.txt",
            expectedHash: await hash("a.txt"),
          },
        ],
      }),
    );
    expect(moveDryRun.approvalRequired).toBe(true);
    expect(await exists(join(workspaceRoot, "a.txt"))).toBe(true);

    const moveRequired = expectError(
      await call("file_apply_changes", {
        workspaceId: "foundation",
        changes: [
          {
            type: "move",
            source: "a.txt",
            destination: "moved.txt",
            expectedHash: await hash("a.txt"),
          },
        ],
      }),
      "APPROVAL_REQUIRED",
    );
    const moveApprovalId = moveRequired.error.details?.approvalId;
    expect(typeof moveApprovalId).toBe("string");
    if (typeof moveApprovalId !== "string") throw new Error("missing approval id");
    await services.approvalService.approve(moveApprovalId);

    const moved = structured<ChangeSetView>(
      await call("file_apply_changes", {
        workspaceId: "foundation",
        approvalId: moveApprovalId,
        changes: [
          {
            type: "move",
            source: "a.txt",
            destination: "moved.txt",
            expectedHash: await hash("a.txt"),
          },
        ],
      }),
    );
    expect(moved.applied[0]?.status).toBe("applied");
    expect(await exists(join(workspaceRoot, "a.txt"))).toBe(false);
    expect(await readFile(join(workspaceRoot, "moved.txt"), "utf8")).toBe("alpha\n");

    const deleteRequired = expectError(
      await call("file_apply_changes", {
        workspaceId: "foundation",
        changes: [{ type: "delete", path: "moved.txt", expectedHash: await hash("moved.txt") }],
      }),
      "APPROVAL_REQUIRED",
    );
    const deleteApprovalId = deleteRequired.error.details?.approvalId;
    expect(typeof deleteApprovalId).toBe("string");
    if (typeof deleteApprovalId !== "string") throw new Error("missing delete approval id");
    await services.approvalService.approve(deleteApprovalId);

    const deleted = structured<ChangeSetView>(
      await call("file_apply_changes", {
        workspaceId: "foundation",
        approvalId: deleteApprovalId,
        changes: [{ type: "delete", path: "moved.txt", expectedHash: await hash("moved.txt") }],
      }),
    );
    expect(deleted.applied[0]?.status).toBe("applied");
    expect(await exists(join(workspaceRoot, "moved.txt"))).toBe(false);
  }, 30_000);

  it("reads Git history through show, branch list, ref diff and cursor pagination", async () => {
    const log = structured<GitLogView>(
      await call("git_log", { workspaceId: "foundation", maxCount: 1 }),
    );
    expect(log.commits).toHaveLength(1);
    expect(log.commits[0]?.subject).toBe("second commit");
    expect(log.nextCursor).toBeTruthy();

    const next = structured<GitLogView>(
      await call("git_log", { workspaceId: "foundation", maxCount: 1, cursor: log.nextCursor }),
    );
    expect(next.commits[0]?.subject).toBe("first commit");

    const shown = structured<{ content: string; sha256: string; ref: string }>(
      await call("git_show", { workspaceId: "foundation", ref: "HEAD", path: "tracked.txt" }),
    );
    expect(shown.content).toBe("two\n");
    expect(shown.sha256).toMatch(/^[a-f0-9]{64}$/);

    const branches = structured<{ branches: Array<{ name: string }>; tags: unknown[] }>(
      await call("git_branch_list", { workspaceId: "foundation" }),
    );
    expect(branches.branches.map((branch) => branch.name)).toEqual(
      expect.arrayContaining(["main", "feature"]),
    );

    const all = structured<GitLogView>(
      await call("git_log", { workspaceId: "foundation", maxCount: 10 }),
    );
    const newer = all.commits[0]?.hash;
    const older = all.commits[1]?.hash;
    if (newer === undefined || older === undefined) throw new Error("expected two commits");
    const diff = structured<{ diff: string }>(
      await call("git_diff", { workspaceId: "foundation", from: older, to: newer }),
    );
    expect(diff.diff).toContain("-one");
    expect(diff.diff).toContain("+two");
  }, 30_000);

  it("requires approval for build mode and then runs the task", async () => {
    const required = expectError(
      await call("agent_run", {
        workspaceId: "foundation",
        prompt: "build approval",
        mode: "build",
      }),
      "APPROVAL_REQUIRED",
    );
    const approvalId = required.error.details?.approvalId;
    expect(typeof approvalId).toBe("string");
    if (typeof approvalId !== "string") throw new Error("missing build approval id");
    await services.approvalService.approve(approvalId);

    const submitted = structured<TaskView>(
      await call("agent_run", {
        workspaceId: "foundation",
        prompt: "build approval",
        mode: "build",
        approvalId,
      }),
    );
    expect(submitted.taskId).toMatch(/^task_/);
    const finished = await waitForTask(submitted.taskId);
    expect(finished.status).toBe("succeeded");
    expect(finished.output).toContain("answer:build approval");
  }, 30_000);
});

async function hash(relativePath: string): Promise<string> {
  const content = await readFile(join(workspaceRoot, relativePath));
  return createHash("sha256").update(content).digest("hex");
}
