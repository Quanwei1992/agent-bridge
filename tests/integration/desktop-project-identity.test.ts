import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/schema.js";
import { type RunningBridgeServer, startBridgeServer } from "../../src/mcp/transport.js";
import { createSilentLogger } from "../../src/shared/logger.js";
import { workspacePermissions } from "../helpers/permissions.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const WINDOWS = process.platform === "win32";
const directories: string[] = [];
const servers: Array<ReturnType<typeof createServer>> = [];

interface FakeProject {
  readonly id: string;
  readonly canonical: string;
  readonly updatedAt?: number;
}

interface FakeSession {
  readonly id: string;
  readonly title: string;
  readonly projectID: string;
  readonly directory: string;
}

interface FakeState {
  canonical: string;
  locationProjectId: string;
  authoritativeProjectId: string;
  projects: FakeProject[];
  sessionDirectory?: string;
  sessions: Map<string, FakeSession>;
  prompts: Array<{ sessionId: string; body: Record<string, unknown> }>;
}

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

async function startFakeOpenCode(state: FakeState): Promise<string> {
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;

      if (req.method === "GET" && path === "/api/info") {
        send(res, 200, { version: "2.4.5", pid: 4321 });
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
        send(res, 200, {
          directory: state.canonical,
          project: {
            id: state.locationProjectId,
            directory: state.canonical,
            canonical: state.canonical,
          },
        });
        return;
      }
      if (req.method === "GET" && path === "/api/project") {
        send(
          res,
          200,
          state.projects.map((project) => ({
            id: project.id,
            canonical: project.canonical,
            time: { created: 1, updated: project.updatedAt ?? 1 },
            sandboxes: [],
          })),
        );
        return;
      }
      if (req.method === "POST" && path === "/api/session") {
        const body = await readBody(req);
        const id = String(body.id);
        const existing = state.sessions.get(id);
        if (existing !== undefined) {
          send(res, 200, { data: sessionPayload(existing) });
          return;
        }
        const location = (body.location ?? {}) as Record<string, unknown>;
        const session: FakeSession = {
          id,
          title: String(body.title ?? ""),
          projectID: state.authoritativeProjectId,
          directory: state.sessionDirectory ?? String(location.directory ?? ""),
        };
        state.sessions.set(id, session);
        send(res, 200, { data: sessionPayload(session) });
        return;
      }
      const sessionMatch = /^\/api\/session\/([^/]+)$/.exec(path);
      if (req.method === "GET" && sessionMatch !== null) {
        const session = state.sessions.get(decodeURIComponent(sessionMatch[1] ?? ""));
        if (session === undefined) {
          send(res, 404, { error: "not found" });
          return;
        }
        send(res, 200, { data: sessionPayload(session) });
        return;
      }
      const promptMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(path);
      if (req.method === "POST" && promptMatch !== null) {
        const sessionId = decodeURIComponent(promptMatch[1] ?? "");
        const body = await readBody(req);
        state.prompts.push({ sessionId, body });
        send(res, 200, {
          data: {
            id: body.id,
            sessionID: sessionId,
            time: { created: Date.now() },
            type: "user",
            payload: { text: body.text },
            delivery: "queue",
          },
        });
        return;
      }
      const inboxMatch = /^\/api\/session\/([^/]+)\/inbox$/.exec(path);
      if (req.method === "GET" && inboxMatch !== null) {
        const sessionId = decodeURIComponent(inboxMatch[1] ?? "");
        send(res, 200, {
          data: state.prompts
            .filter((prompt) => prompt.sessionId === sessionId)
            .map((prompt) => ({
              id: prompt.body.id,
              sessionID: sessionId,
              time: { created: 1 },
              type: "user",
              payload: { text: prompt.body.text },
              delivery: "queue",
            })),
        });
        return;
      }
      const messageMatch = /^\/api\/session\/([^/]+)\/message$/.exec(path);
      if (req.method === "GET" && messageMatch !== null) {
        send(res, 200, { data: [], cursor: { previous: null, next: null } });
        return;
      }

      send(res, 404, { error: "not found" });
    })().catch(() => send(res, 500, { error: "internal" }));
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  return `http://127.0.0.1:${address.port}`;
}

function sessionPayload(session: FakeSession): unknown {
  return {
    id: session.id,
    title: session.title,
    projectID: session.projectID,
    location: { directory: session.directory },
    time: { created: 1, updated: 2 },
  };
}

async function callTool(
  url: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean | undefined; structured?: Record<string, unknown>; text?: string }> {
  const client = new Client({ name: "desktop-identity-test", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  try {
    await client.connect(transport);
    const result = await client.callTool({ name, arguments: args });
    return {
      isError: result.isError,
      ...(result.structuredContent === undefined
        ? {}
        : { structured: result.structuredContent as Record<string, unknown> }),
      ...(result.content?.[0]?.type === "text" ? { text: result.content[0].text } : {}),
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

describe("Desktop project identity over MCP", () => {
  let running: RunningBridgeServer;
  let workspace: string;
  let otherRoot: string;
  let state: FakeState;

  beforeAll(async () => {
    workspace = await makeTempDirectory("agent-bridge-phase1-identity-mcp-workspace-");
    otherRoot = await makeTempDirectory("agent-bridge-phase1-identity-mcp-other-");
    const dataDir = await makeTempDirectory("agent-bridge-phase1-identity-mcp-data-");
    const stateHome = await makeTempDirectory("agent-bridge-phase1-identity-mcp-state-");
    directories.push(workspace, otherRoot, dataDir, stateHome);

    state = {
      canonical: workspace,
      locationProjectId: "project-old",
      authoritativeProjectId: "project-new",
      projects: [
        { id: "project-old", canonical: workspace, updatedAt: 1_000 },
        { id: "project-new", canonical: workspace, updatedAt: 2_000 },
      ],
      sessions: new Map(),
      prompts: [],
    };
    const openCodeUrl = await startFakeOpenCode(state);

    const stateDirectory = join(stateHome, "opencode");
    mkdirSync(stateDirectory, { recursive: true });
    writeFileSync(
      join(stateDirectory, "service.json"),
      JSON.stringify({
        id: "fake-service",
        version: "2.4.5",
        url: openCodeUrl,
        pid: 4321,
        password: "desktop-password",
      }),
      "utf8",
    );

    const config = parseConfig({
      version: 6,
      agents: {
        opencode: {
          enabled: false,
          desktop: {
            enabled: true,
            command: "fake-opencode",
            maxHandoffsPerMinute: 50,
          },
        },
      },
      workspaces: [
        {
          id: "demo",
          path: workspace,
          permissions: workspacePermissions({
            filesystem: { read: "allow", write: "deny" },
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

  beforeEach(() => {
    state.locationProjectId = "project-old";
    state.authoritativeProjectId = "project-new";
    state.projects = [
      { id: "project-old", canonical: workspace, updatedAt: 1_000 },
      { id: "project-new", canonical: workspace, updatedAt: 2_000 },
    ];
    state.sessionDirectory = undefined;
    state.sessions.clear();
    state.prompts.length = 0;
  });

  afterAll(async () => {
    await running.close();
    for (const server of servers) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    servers.length = 0;
    await cleanupTempDirectories(directories);
  });

  it("reports a stale duplicate project hint without claiming a mismatch", async () => {
    const status = await callTool(running.mcpUrl, "agent_desktop_status", {
      workspaceId: "demo",
    });
    expect(status.isError).toBeFalsy();
    expect(status.structured).toMatchObject({
      available: true,
      server: { version: "2.4.5", connected: true },
      workspace: {
        workspaceId: "demo",
        projectMatched: true,
        projectId: "project-new",
        projectHintId: "project-old",
        projectSource: "project-list",
        projectStale: true,
        projectAmbiguous: true,
      },
    });
    expect(JSON.stringify(status.structured)).toContain("older project record");
  });

  it("creates the session in the authoritative project after a Git identity change", async () => {
    const result = await callTool(running.mcpUrl, "agent_native_session_handoff", {
      workspaceId: "demo",
      title: "Identity change",
      content: "Queue after the first commit.",
      openInDesktop: false,
      idempotencyKey: "identity-change-1",
    });

    expect(result.isError).toBeFalsy();
    expect(result.structured).toMatchObject({
      status: "partially_completed",
      steps: {
        sessionCreated: true,
        queuedInputWritten: true,
        executionTriggered: false,
      },
    });
    const sessionId = String(result.structured?.nativeSessionId ?? "");
    expect(sessionId).toMatch(/^ses/);
    expect(state.sessions.get(sessionId)?.projectID).toBe("project-new");
    expect(state.prompts).toHaveLength(1);
    expect(state.prompts[0]?.sessionId).toBe(sessionId);
    expect(state.prompts[0]?.body.resume).toBe(false);
    expect(state.prompts[0]?.body.delivery).toBe("queue");
    expect(JSON.stringify(result.structured)).toContain("different project id");
  });

  it("blocks input and preserves the session id when the session lands in another project", async () => {
    state.authoritativeProjectId = "project-other";
    state.projects = [
      { id: "project-old", canonical: workspace, updatedAt: 1_000 },
      { id: "project-other", canonical: otherRoot, updatedAt: 2_000 },
    ];

    const result = await callTool(running.mcpUrl, "agent_native_session_handoff", {
      workspaceId: "demo",
      title: "Wrong project",
      content: "This must not be queued.",
      openInDesktop: false,
      idempotencyKey: "wrong-project-1",
    });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.text ?? "{}") as {
      error?: { code?: string; details?: Record<string, unknown> };
    };
    expect(payload.error?.code).toBe("DESKTOP_WORKSPACE_MISMATCH");
    expect(payload.error?.details).toMatchObject({
      errorCode: "DESKTOP_WORKSPACE_MISMATCH",
      workspaceId: "demo",
      expectedProjectId: "project-old",
      actualProjectId: "project-other",
      expectedDirectory: "<workspace>",
      actualDirectory: "<workspace>",
      mismatch: "project",
      recoveryAttempted: true,
      recoveryResult: "unresolved",
    });
    const nativeSessionId = String(payload.error?.details?.nativeSessionId ?? "");
    expect(nativeSessionId).toMatch(/^ses/);
    expect(state.sessions.has(nativeSessionId)).toBe(true);
    expect(state.prompts).toHaveLength(0);
    expect(JSON.stringify(payload)).not.toContain(workspace);
  });

  it("matches a Windows path reported with different case and separators", async () => {
    state.locationProjectId = "project-new";
    state.projects = [{ id: "project-new", canonical: workspace, updatedAt: 1_000 }];
    state.sessionDirectory = WINDOWS
      ? `${workspace.toUpperCase().replaceAll("\\", "/")}/`
      : `${workspace}/`;

    const result = await callTool(running.mcpUrl, "agent_native_session_handoff", {
      workspaceId: "demo",
      title: "Path formats",
      content: "Queue despite path formatting.",
      openInDesktop: false,
      idempotencyKey: "path-formats-1",
    });

    expect(result.isError).toBeFalsy();
    expect(state.prompts).toHaveLength(1);
  });

  it("handles a non-Git project and then its first commit", async () => {
    state.locationProjectId = "project-directory";
    state.authoritativeProjectId = "project-directory";
    state.projects = [{ id: "project-directory", canonical: workspace, updatedAt: 1_000 }];

    const first = await callTool(running.mcpUrl, "agent_native_session_handoff", {
      workspaceId: "demo",
      title: "Before commit",
      content: "Queue before the repository exists.",
      openInDesktop: false,
      idempotencyKey: "before-commit-1",
    });
    expect(first.isError).toBeFalsy();
    expect(state.prompts).toHaveLength(1);

    state.locationProjectId = "project-directory";
    state.authoritativeProjectId = "project-commit";
    state.projects = [
      { id: "project-directory", canonical: workspace, updatedAt: 1_000 },
      { id: "project-commit", canonical: workspace, updatedAt: 2_000 },
    ];

    const second = await callTool(running.mcpUrl, "agent_native_session_handoff", {
      workspaceId: "demo",
      title: "After commit",
      content: "Queue after the first commit exists.",
      openInDesktop: false,
      idempotencyKey: "after-commit-1",
    });
    expect(second.isError).toBeFalsy();
    expect(state.prompts).toHaveLength(2);
    expect(state.sessions.get(String(second.structured?.nativeSessionId ?? ""))?.projectID).toBe(
      "project-commit",
    );
  });

  it("replays the same idempotency key without another session or prompt", async () => {
    const args = {
      workspaceId: "demo",
      title: "Replay",
      content: "Only once.",
      openInDesktop: false,
      idempotencyKey: "replay-1",
    };
    const first = await callTool(running.mcpUrl, "agent_native_session_handoff", args);
    const second = await callTool(running.mcpUrl, "agent_native_session_handoff", args);

    expect(first.isError).toBeFalsy();
    expect(second.isError).toBeFalsy();
    expect(second.structured?.handoffId).toBe(first.structured?.handoffId);
    expect(second.structured?.nativeSessionId).toBe(first.structured?.nativeSessionId);
    expect(state.sessions.size).toBe(1);
    expect(state.prompts).toHaveLength(1);
  });
});
