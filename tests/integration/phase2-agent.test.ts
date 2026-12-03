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
  emit({
    type: "text",
    part: {
      type: "text",
      text:
        "answer:" + prompt +
        " cwd=" + process.cwd() +
        " token=" + (process.env.AGENT_BRIDGE_HTTP_TOKEN ?? "unset")
    }
  });
  emit({ type: "step_finish", part: { reason: "stop" } });
}
`;

interface AgentListResult {
  readonly agents: Array<{
    readonly id: string;
    readonly name: string;
    readonly mode: string;
    readonly enabled: boolean;
  }>;
}

interface TaskView {
  readonly taskId: string;
  readonly agentId: string;
  readonly workspaceId: string;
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
  readonly output: string;
  readonly toolsUsed: string[];
  readonly cancelRequested: boolean;
  readonly error?: { readonly code: string; readonly message: string };
}

interface ToolErrorBody {
  readonly error: { readonly code: string; readonly message: string };
}

type ClientToolResult = Awaited<ReturnType<Client["callTool"]>>;

let parentDirectory: string;
let workspaceRoot: string;
let lockedRoot: string;
let running: RunningBridgeServer | undefined;
let client: Client | undefined;

function structured<T>(result: ClientToolResult): T {
  expect(result.isError).toBeFalsy();
  if (result.structuredContent === undefined) throw new Error("expected structured content");
  return result.structuredContent as T;
}

function expectToolError(result: ClientToolResult, code: string): void {
  expect(result.isError).toBe(true);
  const first = result.content[0];
  if (first?.type !== "text") throw new Error("expected a text error block");
  const body = JSON.parse(first.text) as ToolErrorBody;
  expect(body.error.code).toBe(code);
  expect(JSON.stringify(result)).not.toMatch(/[A-Za-z]:[\\/]/);
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<ClientToolResult> {
  if (client === undefined) throw new Error("MCP client is not connected");
  return client.callTool({ name, arguments: args });
}

async function waitForTask(
  taskId: string,
  expected: TaskView["status"],
  timeoutMs = 5_000,
): Promise<TaskView> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = structured<TaskView>(await call("agent_task_status", { taskId }));
    if (task.status === expected) return task;
    if (
      task.status !== "queued" &&
      task.status !== "running" &&
      task.status !== "awaiting_approval" &&
      task.status !== "cancelling"
    ) {
      throw new Error(`task ended as ${task.status}: ${task.error?.code ?? "no error"}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("task did not reach the expected state");
}

beforeAll(async () => {
  parentDirectory = await makeTempDirectory("agent-bridge-phase1-agent-http-");
  tempDirectories.push(parentDirectory);
  workspaceRoot = join(parentDirectory, "workspace");
  lockedRoot = join(parentDirectory, "locked");
  await mkdir(workspaceRoot, { recursive: true });
  await mkdir(lockedRoot, { recursive: true });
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
        id: "agent",
        path: workspaceRoot,
        permissions: workspacePermissions({ agent: { plan: "allow" } }),
      },
      {
        id: "locked",
        path: lockedRoot,
        permissions: workspacePermissions(),
      },
    ],
  });

  const config: BridgeConfig = { ...parsed, server: { ...parsed.server, port: 0 } };
  running = await startBridgeServer({
    config,
    env: {},
    logger: silentLogger,
    services: createBridgeServices(config, silentLogger, undefined, {
      dataDir: join(parentDirectory, "data"),
    }),
  });

  client = new Client(
    { name: "agent-bridge-phase2-test", version: "0.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(running.mcpUrl)));
}, 60_000);

afterAll(async () => {
  if (client !== undefined) await client.close().catch(() => undefined);
  if (running !== undefined) await running.close().catch(() => undefined);
  await cleanupTempDirectories(tempDirectories);
}, 60_000);

describe("Phase 2 OpenCode agent tools", () => {
  it("lists the enabled OpenCode adapter without secrets", async () => {
    const list = structured<AgentListResult>(await call("agent_list"));
    expect(list.agents).toHaveLength(1);
    expect(list.agents[0]).toMatchObject({
      id: "opencode",
      name: "OpenCode",
      mode: "plan",
      enabled: true,
    });
    expect(JSON.stringify(list)).not.toContain(workspaceRoot);
  });

  it("runs a task and returns bounded, path-redacted output", async () => {
    const submitted = structured<TaskView>(
      await call("agent_run", { workspaceId: "agent", prompt: "hello agent" }),
    );
    expect(submitted.taskId).toMatch(/^task_[0-9a-f-]{36}$/);
    expect(submitted.status).toBe("running");

    const finished = await waitForTask(submitted.taskId, "succeeded");
    expect(finished.output).toContain("answer:hello agent");
    expect(finished.output).toContain("<workspace>");
    expect(finished.output).toContain("token=unset");
    expect(finished.output).not.toContain(workspaceRoot);
    expect(finished.toolsUsed).toEqual(["read"]);
    expect(finished).not.toHaveProperty("prompt");
  });

  it("denies a workspace without agent.plan", async () => {
    expectToolError(
      await call("agent_run", { workspaceId: "locked", prompt: "hello" }),
      "PERMISSION_DENIED",
    );
  });

  it("cancels a running task", async () => {
    const submitted = structured<TaskView>(
      await call("agent_run", { workspaceId: "agent", prompt: "SLEEP" }),
    );
    expect(submitted.status).toBe("running");

    const cancelled = structured<TaskView>(
      await call("agent_task_cancel", { taskId: submitted.taskId }),
    );
    expect(cancelled.cancelRequested).toBe(true);

    const finished = await waitForTask(submitted.taskId, "cancelled");
    expect(finished.cancelRequested).toBe(true);
  });

  it("rejects unknown task ids", async () => {
    expectToolError(
      await call("agent_task_status", {
        taskId: "task_00000000-0000-0000-0000-000000000000",
      }),
      "TASK_NOT_FOUND",
    );
  });
});
