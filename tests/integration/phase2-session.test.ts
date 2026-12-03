import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BridgeConfig, parseConfig } from "../../src/config/schema.js";
import { createBridgeServices } from "../../src/mcp/services.js";
import { type RunningBridgeServer, startBridgeServer } from "../../src/mcp/transport.js";
import { createSilentLogger } from "../../src/shared/logger.js";
import { workspacePermissions } from "../helpers/permissions.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const silentLogger = createSilentLogger();
const tempDirectories: string[] = [];

const FAKE_RUN = String.raw`
const args = process.argv.slice(2);
const prompt = args[args.length - 1] ?? "";
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\n");
if (prompt.includes("SLEEP")) {
  setInterval(() => {}, 1000);
} else {
  emit({ type: "step_start", part: { type: "step-start" } });
  emit({ type: "tool_use", part: { tool: "read" } });
  emit({ type: "text", part: { type: "text", text: "answer:" + prompt } });
  emit({ type: "step_finish", part: { reason: "stop" } });
}
`;

interface SessionView {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly agentId: string;
  readonly title: string;
  readonly mode: string;
  readonly status: string;
  readonly currentTaskId?: string;
  readonly taskCount?: number;
  readonly currentTask?: TaskView;
}

interface TaskView {
  readonly taskId: string;
  readonly status:
    | "queued"
    | "running"
    | "awaiting_approval"
    | "cancelling"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "timed_out"
    | "interrupted";
  readonly sessionId?: string;
  readonly output: string;
  readonly toolsUsed: string[];
  readonly error?: { readonly code: string; readonly message: string };
}

interface ToolErrorBody {
  readonly error: { readonly code: string; readonly message: string };
}

type ClientToolResult = Awaited<ReturnType<Client["callTool"]>>;

let parentDirectory: string;
let workspaceRoot: string;
let dataDir: string;
let config: BridgeConfig;
let running: RunningBridgeServer | undefined;
let client: Client | undefined;

function structured<T>(result: ClientToolResult): T {
  expect(result.isError).toBeFalsy();
  if (result.structuredContent === undefined) throw new Error("expected structured content");
  return result.structuredContent as T;
}

function expectError(result: ClientToolResult, code: string): void {
  expect(result.isError).toBe(true);
  const first = result.content[0];
  if (first?.type !== "text") throw new Error("expected text error");
  const body = JSON.parse(first.text) as ToolErrorBody;
  expect(body.error.code).toBe(code);
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<ClientToolResult> {
  if (client === undefined) throw new Error("MCP client is not connected");
  return client.callTool({ name, arguments: args });
}

async function waitForTask(taskId: string, timeoutMs = 5_000): Promise<TaskView> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = structured<TaskView>(await call("task_result", { taskId }));
    if (task.status !== "queued" && task.status !== "running" && task.status !== "cancelling") {
      return task;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("task did not finish in time");
}

async function startServer(): Promise<void> {
  const services = createBridgeServices(config, silentLogger, undefined, { dataDir });
  running = await startBridgeServer({ config, env: {}, logger: silentLogger, services });
  client = new Client(
    { name: "agent-bridge-phase2-session-test", version: "0.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(running.mcpUrl)));
}

beforeAll(async () => {
  parentDirectory = await makeTempDirectory("agent-bridge-phase1-phase2-session-");
  tempDirectories.push(parentDirectory);
  workspaceRoot = join(parentDirectory, "workspace");
  dataDir = join(parentDirectory, "data");
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(workspaceRoot, "run"), FAKE_RUN, "utf8");

  const parsed = parseConfig({
    version: 5,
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
        id: "session",
        path: workspaceRoot,
        permissions: workspacePermissions({ agent: { plan: "allow" } }),
      },
    ],
  });
  config = { ...parsed, server: { ...parsed.server, port: 0 } };
  await startServer();
}, 60_000);

afterAll(async () => {
  if (client !== undefined) await client.close().catch(() => undefined);
  if (running !== undefined) await running.close().catch(() => undefined);
  await cleanupTempDirectories(tempDirectories);
}, 60_000);

describe("Phase 2 sessions", () => {
  it("creates a session, prompts it, reads messages and results, and keeps the native id private", async () => {
    const created = structured<SessionView>(
      await call("agent_session_create", {
        workspaceId: "session",
        title: "Phase 2 session",
        mode: "plan",
      }),
    );
    expect(created.sessionId).toMatch(/^ags_/);
    expect(created.status).toBe("active");
    expect(JSON.stringify(created)).not.toContain("ses_");

    const submitted = structured<TaskView>(
      await call("agent_session_prompt", {
        sessionId: created.sessionId,
        prompt: "hello session",
      }),
    );
    expect(submitted.sessionId).toBe(created.sessionId);
    expect(["queued", "running"]).toContain(submitted.status);

    const finished = await waitForTask(submitted.taskId);
    expect(finished.status).toBe("succeeded");
    expect(finished.output).toContain("answer:hello session");

    const info = structured<SessionView>(
      await call("agent_session_info", {
        sessionId: created.sessionId,
      }),
    );
    expect(info.sessionId).toBe(created.sessionId);
    expect(info.taskCount).toBe(1);
    expect(JSON.stringify(info)).not.toContain("ses_");

    const messages = structured<{ messages: TaskView[] }>(
      await call("agent_session_messages", { sessionId: created.sessionId }),
    );
    expect(messages.messages.map((message) => message.taskId)).toContain(submitted.taskId);
    expect(JSON.stringify(messages)).not.toContain('"prompt"');
    expect(JSON.stringify(messages)).not.toContain("ses_");

    const page = structured<{ tasks: Array<{ taskId: string; output?: string }> }>(
      await call("task_list", { workspaceId: "session" }),
    );
    const summary = page.tasks.find((task) => task.taskId === submitted.taskId);
    expect(summary).toBeDefined();
    expect(summary?.output).toBeUndefined();

    const logs = structured<{ entries: Array<{ type: string }> }>(
      await call("task_logs", { taskId: submitted.taskId }),
    );
    expect(logs.entries.some((entry) => entry.type === "text")).toBe(true);

    const result = structured<{ taskId: string; output: string }>(
      await call("task_result", { taskId: submitted.taskId }),
    );
    expect(result.taskId).toBe(submitted.taskId);
    expect(result.output).toContain("answer:hello session");

    const closed = structured<SessionView>(
      await call("agent_session_close", { sessionId: created.sessionId }),
    );
    expect(closed.status).toBe("closed");
  }, 30_000);

  it("rejects a second prompt while a task is active", async () => {
    const created = structured<SessionView>(
      await call("agent_session_create", { workspaceId: "session", title: "Busy session" }),
    );
    const first = structured<TaskView>(
      await call("agent_session_prompt", { sessionId: created.sessionId, prompt: "SLEEP" }),
    );
    expectError(
      await call("agent_session_prompt", {
        sessionId: created.sessionId,
        prompt: "second",
      }),
      "SESSION_BUSY",
    );
    structured<TaskView>(await call("task_cancel", { taskId: first.taskId }));
    const cancelled = await waitForTask(first.taskId);
    expect(cancelled.status).toBe("cancelled");
    const closed = structured<SessionView>(
      await call("agent_session_close", { sessionId: created.sessionId }),
    );
    expect(closed.status).toBe("closed");
  }, 30_000);

  it("persists sessions and tasks across a server restart", async () => {
    const created = structured<SessionView>(
      await call("agent_session_create", { workspaceId: "session", title: "Persistent session" }),
    );
    const submitted = structured<TaskView>(
      await call("agent_session_prompt", { sessionId: created.sessionId, prompt: "persist me" }),
    );
    await waitForTask(submitted.taskId);

    if (client !== undefined) await client.close();
    if (running !== undefined) await running.close();
    client = undefined;
    running = undefined;

    await startServer();

    const sessions = structured<{ sessions: SessionView[] }>(await call("agent_session_list"));
    expect(sessions.sessions.some((session) => session.sessionId === created.sessionId)).toBe(true);
    const info = structured<SessionView>(
      await call("agent_session_info", { sessionId: created.sessionId }),
    );
    expect(info.taskCount).toBe(1);
    expect(JSON.stringify(info)).not.toContain("ses_");

    const result = structured<{ output: string; status: string }>(
      await call("task_result", { taskId: submitted.taskId }),
    );
    expect(result.status).toBe("succeeded");
    expect(result.output).toContain("answer:persist me");
  }, 30_000);
});
