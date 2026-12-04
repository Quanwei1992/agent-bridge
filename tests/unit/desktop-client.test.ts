import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { OpenCodeServerClient } from "../../src/desktop/client.js";
import type { OpenCodeServiceDescriptor } from "../../src/desktop/discovery.js";

interface SessionRecord {
  id: string;
  title: string;
  directory: string;
  created: number;
  busy: number;
  idle: number;
}

const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(
          chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString("utf8")),
        );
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

async function fakeServer(): Promise<{
  url: string;
  descriptor: OpenCodeServiceDescriptor;
  requests: unknown[];
}> {
  const sessions = new Map<string, SessionRecord>();
  const requests: unknown[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const auth = req.headers.authorization;
      if (auth !== `Basic ${Buffer.from("opencode:pw").toString("base64")}`) {
        send(res, 401, { error: "unauthorized" });
        return;
      }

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
        const directory = url.searchParams.get("location[directory]") ?? "";
        send(res, 200, { directory, project: { id: "p1", canonical: directory } });
        return;
      }
      if (req.method === "POST" && path === "/api/session") {
        const body = (await readBody(req)) as Record<string, unknown>;
        requests.push(body);
        const id = String(body.id);
        const now = Date.now();
        const session: SessionRecord = {
          id,
          title: String(body.title ?? ""),
          directory: String((body.location as Record<string, unknown>)?.directory ?? ""),
          created: now,
          busy: now,
          idle: now + 1,
        };
        sessions.set(id, session);
        send(res, 200, {
          data: {
            id,
            title: session.title,
            projectID: "p1",
            location: { directory: session.directory },
            time: {
              created: session.created,
              updated: now,
              busy: session.busy,
              idle: session.idle,
            },
          },
        });
        return;
      }
      const sessionMatch = /^\/api\/session\/([^/]+)$/.exec(path);
      if (req.method === "GET" && sessionMatch !== null) {
        const session = sessions.get(decodeURIComponent(sessionMatch[1] ?? ""));
        if (session === undefined) {
          send(res, 404, { error: "not found" });
          return;
        }
        send(res, 200, {
          data: {
            id: session.id,
            title: session.title,
            projectID: "p1",
            location: { directory: session.directory },
            time: {
              created: session.created,
              updated: session.created,
              busy: session.busy,
              idle: session.idle,
            },
          },
        });
        return;
      }
      const promptMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(path);
      if (req.method === "POST" && promptMatch !== null) {
        const session = sessions.get(decodeURIComponent(promptMatch[1] ?? ""));
        const body = (await readBody(req)) as Record<string, unknown>;
        requests.push(body);
        if (session === undefined) {
          send(res, 404, { error: "not found" });
          return;
        }
        if (body.resume !== false || body.delivery !== "queue") {
          send(res, 400, { error: "unexpected prompt semantics" });
          return;
        }
        send(res, 200, {
          data: {
            id: body.id,
            sessionID: session.id,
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
        send(res, 200, { data: [] });
        return;
      }
      const messageMatch = /^\/api\/session\/([^/]+)\/message$/.exec(path);
      if (req.method === "GET" && messageMatch !== null) {
        send(res, 200, {
          data: [
            {
              id: "msg_assistant",
              type: "assistant",
              time: { created: 1_700_000_000_000 },
              content: [
                { type: "text", text: "done" },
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
      send(res, 404, { error: "not found" });
    })().catch(() => send(res, 500, { error: "internal" }));
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  const url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    requests,
    descriptor: {
      id: "fake",
      version: "2.4.4",
      url,
      pid: 1234,
      password: "pw",
      source: "discovery",
    },
  };
}

describe("OpenCodeServerClient", () => {
  it("probes, creates a session and queues input with resume=false", async () => {
    const fake = await fakeServer();
    const client = new OpenCodeServerClient({ discover: () => fake.descriptor });

    const probe = await client.probe();
    expect(probe.available).toBe(true);
    expect(probe.capabilities.nativeSessionCreate).toBe("supported");
    expect(probe.capabilities.queuedInput).toBe("supported");
    expect(probe.capabilities.composerDraftExistingSession).toBe("unsupported");
    expect(probe.capabilities.desktopOpenConfirmed).toBe("unsupported");

    const project = await client.resolveProject("C:\\projects\\demo");
    expect(project).toEqual({ id: "p1", canonical: "C:\\projects\\demo" });

    const session = await client.createSession({
      id: "ses_0123456789abcdefghijklmnop",
      title: "Handoff",
      directory: "C:\\projects\\demo",
    });
    expect(session.id).toBe("ses_0123456789abcdefghijklmnop");
    expect(session.title).toBe("Handoff");

    const item = await client.enqueuePrompt(session.id, {
      messageId: "msg_01234567-89ab-cdef-0123-456789abcdef",
      text: "Queued content",
    });
    expect(item.delivery).toBe("queue");
    expect(item.text).toBe("Queued content");

    const messages = await client.listMessages(session.id);
    expect(messages.messages[0]?.type).toBe("assistant");
    expect(messages.messages[0]?.text).toBe("done");
    expect(messages.messages[0]?.tools).toEqual(["read"]);
  });

  it("maps authentication failures without exposing the password", async () => {
    const fake = await fakeServer();
    const client = new OpenCodeServerClient({
      discover: () => ({ ...fake.descriptor, password: "wrong" }),
    });
    const probe = await client.probe();
    expect(probe.available).toBe(false);
    expect(probe.errorCode).toBe("DESKTOP_AUTH_FAILED");
    expect(JSON.stringify(probe)).not.toContain("wrong");
  });
});
