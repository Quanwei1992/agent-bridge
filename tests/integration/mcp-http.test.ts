import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BridgeConfig } from "../../src/config/schema.js";
import { createDefaultConfig } from "../../src/config/schema.js";
import {
  type RunningBridgeServer,
  startBridgeServer,
  TOKEN_HEADER,
} from "../../src/mcp/transport.js";
import { createSilentLogger } from "../../src/shared/logger.js";
import { CAPABILITIES, VERSION } from "../../src/shared/version.js";
import { httpRequest } from "../helpers/http.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const TOKEN = "phase0-integration-token-42";
const silentLogger = createSilentLogger();
let dataDir: string;

beforeAll(async () => {
  dataDir = await makeTempDirectory("agent-bridge-phase1-mcp-data-");
});

afterAll(async () => {
  await cleanupTempDirectories([dataDir]);
});

const READ_ONLY_TOOLS = [
  "bridge_health",
  "workspace_list",
  "workspace_info",
  "workspace_tree",
  "workspace_status",
  "workspace_context",
  "file_read",
  "file_read_batch",
  "file_find",
  "file_search",
  "file_stat",
  "git_status",
  "git_diff",
  "git_log",
  "git_show",
  "git_branch_list",
  "agent_list",
  "agent_task_status",
  "task_list",
  "task_logs",
  "task_result",
] as const;

const WRITE_TOOLS = [
  "file_write",
  "file_patch",
  "file_apply_changes",
  "agent_run",
  "agent_task_cancel",
  "task_cancel",
] as const;

const EXPECTED_TOOL_NAMES = [...READ_ONLY_TOOLS, ...WRITE_TOOLS];

function testConfig(port = 0): BridgeConfig {
  const config = createDefaultConfig();
  return { ...config, server: { ...config.server, port } };
}

function initializeBody(id = 1): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "agent-bridge-integration-test", version: "0.0.0" },
    },
  });
}

function mcpHeaders(host: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Host: host,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...extra,
  };
}

function localHost(port: number): string {
  return `127.0.0.1:${port}`;
}

async function expectBridgeTools(client: Client): Promise<void> {
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name).sort()).toEqual([...EXPECTED_TOOL_NAMES].sort());

  const tool = tools.find((candidate) => candidate.name === "bridge_health");
  expect(tool).toBeDefined();
  expect(tool?.inputSchema).toEqual({ type: "object", properties: {} });
  expect(tool?.outputSchema).toMatchObject({ type: "object" });
  expect(tool?.annotations).toMatchObject({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });

  for (const name of READ_ONLY_TOOLS) {
    const candidate = tools.find((entry) => entry.name === name);
    expect(candidate?.annotations, name).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  }

  const listTool = tools.find((candidate) => candidate.name === "workspace_list");
  expect(listTool?.inputSchema).toEqual({ type: "object", properties: {} });
  expect(listTool?.outputSchema).toMatchObject({ type: "object" });

  for (const name of WRITE_TOOLS) {
    const candidate = tools.find((entry) => entry.name === name);
    if (name === "agent_run") {
      expect(candidate?.annotations, name).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      });
      continue;
    }
    if (name === "agent_task_cancel" || name === "task_cancel") {
      expect(candidate?.annotations, name).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      continue;
    }
    expect(candidate?.annotations, name).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });
  }

  const result = await client.callTool({ name: "bridge_health", arguments: {} });
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toMatchObject({
    status: "ok",
    name: "agent-bridge",
    version: VERSION,
    transport: "streamable-http",
    protocol: { modern: "2026-07-28", legacy: "stateless" },
    tunnel: { enabled: false, state: "disabled" },
    capabilities: CAPABILITIES,
  });

  const [first] = result.content;
  if (first?.type !== "text") throw new Error("expected a text content block");
  expect(JSON.parse(first.text)).toEqual(result.structuredContent);
}

describe("Streamable HTTP server", () => {
  let running: RunningBridgeServer;

  beforeAll(async () => {
    running = await startBridgeServer({
      config: testConfig(),
      env: {},
      logger: silentLogger,
      dataDir,
    });
  });

  afterAll(async () => {
    await running.close();
  });

  it("serves a modern (auto-negotiating) MCP client", async () => {
    const client = new Client(
      { name: "agent-bridge-modern-test", version: "0.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(new URL(running.mcpUrl));

    try {
      await client.connect(transport);
      expect(client.getProtocolEra()).toBe("modern");
      expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
      await expectBridgeTools(client);
    } finally {
      await client.close().catch(() => undefined);
    }
  });

  it("serves a legacy MCP client", async () => {
    const client = new Client({ name: "agent-bridge-legacy-test", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(running.mcpUrl));

    try {
      await client.connect(transport);
      expect(client.getProtocolEra()).toBe("legacy");
      expect(client.getNegotiatedProtocolVersion()).not.toBe("2026-07-28");
      await expectBridgeTools(client);
    } finally {
      await client.close().catch(() => undefined);
    }
  });

  it("rejects a bad Host on /mcp", async () => {
    const response = await httpRequest(running.mcpUrl, {
      method: "POST",
      headers: mcpHeaders("evil.example.test"),
      body: initializeBody(),
    });

    expect(response.status).toBe(403);
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("rejects a bad Origin on /mcp", async () => {
    const response = await httpRequest(running.mcpUrl, {
      method: "POST",
      headers: mcpHeaders(localHost(running.port), { Origin: "https://evil.example.test" }),
      body: initializeBody(),
    });

    expect(response.status).toBe(403);
  });

  it("serves the JSON health snapshot on /health", async () => {
    const response = await httpRequest(running.healthUrl);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();

    const body = JSON.parse(response.body);
    expect(body).toMatchObject({
      status: "ok",
      name: "agent-bridge",
      version: VERSION,
      transport: "streamable-http",
      capabilities: CAPABILITIES,
    });
  });

  it("rejects a bad Host on /health", async () => {
    const response = await httpRequest(running.healthUrl, {
      headers: { Host: "evil.example.test" },
    });
    expect(response.status).toBe(403);
  });

  it("rejects unsupported methods on /health", async () => {
    const response = await httpRequest(running.healthUrl, { method: "POST" });
    expect(response.status).toBe(405);
    expect(response.headers.allow).toContain("GET");
  });

  it("returns 404 for unknown paths", async () => {
    const response = await httpRequest(`${running.urls.base}/unknown`);
    expect(response.status).toBe(404);
    expect(JSON.parse(response.body)).toEqual({
      error: "not_found",
      message: "Not found.",
    });
  });

  it("closes the listener gracefully", async () => {
    const local = await startBridgeServer({
      config: testConfig(),
      env: {},
      logger: silentLogger,
      dataDir,
    });

    const before = await httpRequest(local.healthUrl);
    expect(before.status).toBe(200);

    await expect(local.close()).resolves.toBeUndefined();
    await expect(httpRequest(local.healthUrl, { timeoutMs: 1_000 })).rejects.toThrow();
  });
});

describe("token-protected Streamable HTTP server", () => {
  let running: RunningBridgeServer;

  beforeAll(async () => {
    running = await startBridgeServer({
      config: testConfig(),
      env: { AGENT_BRIDGE_HTTP_TOKEN: TOKEN },
      logger: silentLogger,
      dataDir,
    });
  });

  afterAll(async () => {
    await running.close();
  });

  it("returns 401 when the token header is missing on a local Host", async () => {
    const response = await httpRequest(running.mcpUrl, {
      method: "POST",
      headers: mcpHeaders(localHost(running.port)),
      body: initializeBody(),
    });

    expect(response.status).toBe(401);
    expect(response.body).not.toContain(TOKEN);
    expect(JSON.parse(response.body)).toMatchObject({ error: "unauthorized" });
  });

  it("returns 401 for a wrong token", async () => {
    const response = await httpRequest(running.mcpUrl, {
      method: "POST",
      headers: mcpHeaders(localHost(running.port), { [TOKEN_HEADER]: "wrong-token" }),
      body: initializeBody(),
    });

    expect(response.status).toBe(401);
    expect(response.body).not.toContain(TOKEN);
  });

  it("accepts the correct token with a valid local Host", async () => {
    const response = await httpRequest(running.mcpUrl, {
      method: "POST",
      headers: mcpHeaders(localHost(running.port), { [TOKEN_HEADER]: TOKEN }),
      body: initializeBody(),
    });

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
    expect(response.body).toContain("agent-bridge");
  });

  it("still rejects a public Host even with the correct token", async () => {
    const response = await httpRequest(running.mcpUrl, {
      method: "POST",
      headers: mcpHeaders("bridge.example.test", {
        [TOKEN_HEADER]: TOKEN,
        Origin: "https://bridge.example.test",
      }),
      body: initializeBody(),
    });

    expect(response.status).toBe(403);
  });

  it("still rejects a bad Origin even with the correct token", async () => {
    const response = await httpRequest(running.mcpUrl, {
      method: "POST",
      headers: mcpHeaders(localHost(running.port), {
        [TOKEN_HEADER]: TOKEN,
        Origin: "https://evil.example.test",
      }),
      body: initializeBody(),
    });

    expect(response.status).toBe(403);
  });

  it("keeps /health token-free but guarded", async () => {
    const healthy = await httpRequest(running.healthUrl);
    expect(healthy.status).toBe(200);

    const badHost = await httpRequest(running.healthUrl, {
      headers: { Host: "evil.example.test", [TOKEN_HEADER]: TOKEN },
    });
    expect(badHost.status).toBe(403);
  });
});
