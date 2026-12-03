import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const endpoint = process.env.AGENT_BRIDGE_URL ?? "http://127.0.0.1:8765/mcp";
const token = process.env.AGENT_BRIDGE_HTTP_TOKEN ?? process.env.AGENT_BRIDGE_TOKEN;
const workspaceId = process.env.AGENT_BRIDGE_WORKSPACE_ID ?? "demo";
const prompt =
  process.env.AGENT_BRIDGE_PROMPT ?? "Inspect this workspace and summarize the project layout.";

const client = new Client({ name: "agent-bridge-agent-example", version: "0.2.0" });
const transport = new StreamableHTTPClientTransport(
  new URL(endpoint),
  token === undefined ? undefined : { requestInit: { headers: { "X-Agent-Bridge-Token": token } } },
);

interface TaskView {
  readonly taskId: string;
  readonly status: "running" | "succeeded" | "failed" | "cancelled";
  readonly output: string;
  readonly outputTruncated: boolean;
  readonly toolsUsed: readonly string[];
  readonly error?: { readonly code: string; readonly message: string };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  try {
    await client.connect(transport);

    const submitted = await client.callTool({
      name: "agent_run",
      arguments: { workspaceId, prompt },
    });
    if (submitted.isError) throw new Error(JSON.stringify(submitted.content));
    const task = submitted.structuredContent as TaskView | undefined;
    if (task === undefined) throw new Error("agent_run returned no structured content");

    let current = task;
    const deadline = Date.now() + 10 * 60 * 1000;
    while (current.status === "running" && Date.now() < deadline) {
      await sleep(1_000);
      const result = await client.callTool({
        name: "agent_task_status",
        arguments: { taskId: task.taskId },
      });
      if (result.isError) throw new Error(JSON.stringify(result.content));
      current = result.structuredContent as TaskView;
    }

    process.stdout.write(`${JSON.stringify(current, null, 2)}\n`);
    if (current.status !== "succeeded") process.exitCode = 1;
  } finally {
    await client.close().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `agent-bridge agent example failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
