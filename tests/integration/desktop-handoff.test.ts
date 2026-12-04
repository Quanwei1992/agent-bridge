import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/schema.js";
import { type RunningBridgeServer, startBridgeServer } from "../../src/mcp/transport.js";
import { createSilentLogger } from "../../src/shared/logger.js";
import { workspacePermissions } from "../helpers/permissions.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const directories: string[] = [];
const prompts: Array<Record<string, unknown>> = [];
let fakeServer: ReturnType<typeof createServer> | undefined;

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function startFakeOpenCode(directory: string): Promise<string> {
  const sessions = new Map<string, string>();
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;
      if (req.method === "GET" && path === "/api/info") {
        send(res, 200, { version: "2.4.4", pid: 1234 });
        return;
      }
      if (req.method === "GET" && path === "/openapi.json") {
        send(res, 200, {
          paths: {
            "/api/session": { post: {} },
            "/api/session/{sessionID}": { get: {} },
            "/api/session/{sessionID}/message": { get: {} },
            "/api/session/{sessionID}/inbox": { get: {} },
            "/api/session/{sessionID}/prompt": {
              post: {
                requestBody: {
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        properties: { resume: { type: "boolean" }, delivery: { type: "string" } },
                      },
                    },
                  },
                },
              },
            },
          },
        });
        return;
      }
      if (req.method === "GET" && path === "/api/location") {
        send(res, 200, { directory, project: { id: "p1", canonical: directory } });
        return;
      }
      if (req.method === "POST" && path === "/api/session") {
        const body = await readBody(req);
        const id = String(body.id);
        sessions.set(id, String(body.title ?? ""));
        send(res, 200, {
          data: {
            id,
            title: body.title,
            projectID: "p1",
            location: { directory },
            time: {
              created: Date.now(),
              updated: Date.now(),
              busy: Date.now(),
              idle: Date.now() + 1,
            },
          },
        });
        return;
      }
      if (req.method === "POST" && path.endsWith("/prompt")) {
        const body = await readBody(req);
        prompts.push(body);
        send(res, 200, {
          data: {
            id: body.id,
            sessionID: path.split("/")[3],
            time: { created: Date.now() },
            type: "user",
            payload: { text: body.text },
            delivery: "queue",
          },
        });
        return;
      }
      if (req.method === "GET" && path.endsWith("/inbox")) {
        send(res, 200, {
          data: prompts.map((prompt) => ({
            id: prompt.id,
            sessionID: path.split("/")[3],
            time: { created: Date.now() },
            type: "user",
            payload: { text: prompt.text },
            delivery: "queue",
          })),
        });
        return;
      }
      if (req.method === "GET" && path.endsWith("/message")) {
        send(res, 200, {
          data: [
            {
              id: "msg_assistant",
              type: "assistant",
              time: { created: Date.now() },
              content: [
                { type: "text", text: `Read ${directory} and finished.` },
                {
                  type: "tool",
                  id: "tool_1",
                  name: "read",
                  executed: true,
                  state: {},
                  time: { created: 1 },
                },
              ],
            },
          ],
          cursor: { previous: null, next: null },
        });
        return;
      }
      if (req.method === "GET" && /^\/api\/session\/[^/]+$/.test(path)) {
        const id = path.split("/")[3] ?? "";
        if (!sessions.has(id)) {
          send(res, 404, { error: "not found" });
          return;
        }
        send(res, 200, {
          data: {
            id,
            title: sessions.get(id),
            projectID: "p1",
            location: { directory },
            time: {
              created: Date.now(),
              updated: Date.now(),
              busy: Date.now(),
              idle: Date.now() + 1,
            },
          },
        });
        return;
      }
      send(res, 404, { error: "not found" });
    })().catch(() => send(res, 500, { error: "internal" }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  fakeServer = server;
  return `http://127.0.0.1:${address.port}`;
}

describe("Desktop Handoff over MCP", () => {
  let running: RunningBridgeServer;

  beforeAll(async () => {
    const workspace = await makeTempDirectory("agent-bridge-phase1-desktop-mcp-workspace-");
    const dataDir = await makeTempDirectory("agent-bridge-phase1-desktop-mcp-data-");
    const stateHome = await makeTempDirectory("agent-bridge-phase1-desktop-mcp-state-");
    directories.push(workspace, dataDir, stateHome);
    const openCodeUrl = await startFakeOpenCode(workspace);

    const stateDirectory = join(stateHome, "opencode");
    mkdirSync(stateDirectory, { recursive: true });
    writeFileSync(
      join(stateDirectory, "service.json"),
      JSON.stringify({
        id: "fake-service",
        version: "2.4.4",
        url: openCodeUrl,
        pid: 1234,
        password: "desktop-password",
      }),
      "utf8",
    );

    const config = parseConfig({
      version: 6,
      agents: {
        opencode: {
          enabled: true,
          command: "fake-opencode",
          desktop: {
            enabled: true,
            command: "fake-opencode",
          },
        },
      },
      workspaces: [
        {
          id: "demo",
          path: workspace,
          permissions: workspacePermissions({
            filesystem: {
              read: "allow",
              write: "allow",
              copy: "deny",
              move: "deny",
              delete: "deny",
            },
            desktop: { create: "allow", draft: "allow", open: "allow", read: "allow" },
          }),
        },
      ],
    });

    running = await startBridgeServer({
      config: { ...config, server: { ...config.server, port: 0 } },
      env: { XDG_STATE_HOME: stateHome },
      logger: createSilentLogger(),
      dataDir,
    });
  });

  afterAll(async () => {
    await running.close();
    if (fakeServer !== undefined) {
      await new Promise<void>((resolve) => fakeServer?.close(() => resolve()));
    }
    await cleanupTempDirectories(directories);
  });

  it("registers six desktop tools and reports actual capabilities", async () => {
    const client = new Client({ name: "desktop-handoff-test", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(running.mcpUrl));
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(39);
      const names = tools.map((tool) => tool.name);
      for (const name of [
        "agent_desktop_status",
        "agent_native_session_create",
        "agent_native_session_set_draft",
        "agent_native_session_open",
        "agent_native_session_info",
        "agent_native_session_handoff",
      ]) {
        expect(names).toContain(name);
      }
      expect(tools.find((tool) => tool.name === "agent_desktop_status")?.annotations).toMatchObject(
        {
          readOnlyHint: true,
        },
      );

      const health = await client.callTool({ name: "bridge_health", arguments: {} });
      expect(health.isError).toBeFalsy();
      expect(health.structuredContent).toMatchObject({
        desktopHandoff: {
          configured: true,
          available: true,
          serverConnected: true,
          version: "2.4.4",
        },
      });

      const status = await client.callTool({
        name: "agent_desktop_status",
        arguments: { workspaceId: "demo" },
      });
      expect(status.isError).toBeFalsy();
      expect(status.structuredContent).toMatchObject({
        available: true,
        workspace: { workspaceId: "demo", projectMatched: true },
        capabilities: { queuedInput: "supported", composerDraftExistingSession: "unsupported" },
      });
    } finally {
      await client.close().catch(() => undefined);
    }
  });

  it("performs a native queue handoff and reads the result", async () => {
    prompts.length = 0;
    const client = new Client({ name: "desktop-handoff-test", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(running.mcpUrl));
    try {
      await client.connect(transport);
      const result = await client.callTool({
        name: "agent_native_session_handoff",
        arguments: {
          workspaceId: "demo",
          title: "TD-04 世界状态与实体存储技术设计",
          content:
            "阅读项目现有设计文档，根据已确认的技术方案生成实施计划。\n\n```ts\nconst x = 1;\n```",
          openInDesktop: false,
        },
      });
      expect(result.isError).toBeFalsy();
      const handoff = result.structuredContent as {
        nativeSessionId?: string;
        status: string;
        steps: { executionTriggered: boolean; queuedInputWritten: boolean };
      };
      expect(handoff.status).toBe("partially_completed");
      expect(handoff.nativeSessionId).toMatch(/^ses/);
      expect(handoff.steps.queuedInputWritten).toBe(true);
      expect(handoff.steps.executionTriggered).toBe(false);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.resume).toBe(false);
      expect(prompts[0]?.delivery).toBe("queue");

      const info = await client.callTool({
        name: "agent_native_session_info",
        arguments: {
          workspaceId: "demo",
          nativeSessionId: handoff.nativeSessionId,
          includeMessages: true,
        },
      });
      expect(info.isError).toBeFalsy();
      expect(info.structuredContent).toMatchObject({
        nativeSessionId: handoff.nativeSessionId,
        inbox: { count: 1 },
        project: { id: "p1" },
      });
      expect(JSON.stringify(info.structuredContent)).not.toContain("阅读项目现有设计文档");
    } finally {
      await client.close().catch(() => undefined);
    }
  });
});
