import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const endpoint = process.env.AGENT_BRIDGE_URL ?? "http://127.0.0.1:8765/mcp";
const token = process.env.AGENT_BRIDGE_HTTP_TOKEN ?? process.env.AGENT_BRIDGE_TOKEN;

const client = new Client({ name: "agent-bridge-example", version: "0.2.0" });
const transport = new StreamableHTTPClientTransport(
  new URL(endpoint),
  token === undefined ? undefined : { requestInit: { headers: { "X-Agent-Bridge-Token": token } } },
);

async function main(): Promise<void> {
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: "bridge_health", arguments: {} });
    process.stdout.write(
      `${JSON.stringify(result.structuredContent ?? result.content, null, 2)}\n`,
    );
  } finally {
    await client.close().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `agent-bridge example failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
