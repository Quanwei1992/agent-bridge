import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalService } from "../../src/approval/service.js";
import { parseConfig } from "../../src/config/schema.js";
import { WorkspaceManager } from "../../src/core/workspace/index.js";
import { DesktopHandoffService } from "../../src/desktop/handoff-service.js";
import { FileHandoffStore } from "../../src/desktop/handoff-store.js";
import type {
  DesktopGateway,
  NativeInboxItem,
  NativeMessage,
  NativeSessionInfo,
} from "../../src/desktop/types.js";
import { FileService } from "../../src/services/filesystem/file-service.js";
import { BridgeError } from "../../src/shared/errors.js";
import { workspacePermissions } from "../helpers/permissions.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const directories: string[] = [];

afterEach(async () => {
  await cleanupTempDirectories(directories);
});

class FakeGateway implements DesktopGateway {
  readonly sessions = new Map<string, NativeSessionInfo>();
  readonly inbox = new Map<string, NativeInboxItem[]>();
  readonly messages = new Map<string, NativeMessage[]>();
  readonly enqueued: Array<{ sessionId: string; messageId: string; text: string }> = [];
  probeCalls = 0;

  constructor(private readonly root: string) {}

  async probe() {
    this.probeCalls += 1;
    return {
      configured: true,
      available: true,
      serverConnected: true,
      version: "2.4.4",
      stale: false,
      capabilities: {
        nativeSessionCreate: "supported" as const,
        nativeSessionRead: "supported" as const,
        queuedInput: "supported" as const,
        composerDraftExistingSession: "unsupported" as const,
        composerDraftNewSession: "partial" as const,
        desktopOpen: "partial" as const,
        desktopOpenConfirmed: "unsupported" as const,
      },
      warnings: [],
      checkedAt: new Date().toISOString(),
    };
  }

  async resolveProject(directory: string) {
    return { id: "project-1", canonical: directory };
  }

  async listProjects() {
    return [{ id: "project-1", canonical: this.root }];
  }

  async createSession(input: {
    readonly id: string;
    readonly title: string;
    readonly directory: string;
  }): Promise<NativeSessionInfo> {
    const now = Date.now();
    const session: NativeSessionInfo = {
      id: input.id,
      title: input.title,
      projectID: "project-1",
      directory: input.directory,
      time: { created: now, updated: now, busy: now, idle: now + 1 },
    };
    this.sessions.set(session.id, session);
    this.messages.set(session.id, [
      {
        id: "msg_assistant",
        type: "assistant",
        createdAt: new Date(now).toISOString(),
        text: `Read ${this.root} and finished.`,
        tools: ["read"],
      },
    ]);
    return session;
  }

  async getSession(sessionId: string): Promise<NativeSessionInfo> {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      throw new BridgeError("Not found.", { code: "NATIVE_SESSION_NOT_FOUND" });
    }
    return session;
  }

  async listMessages(sessionId: string) {
    return { messages: this.messages.get(sessionId) ?? [] };
  }

  async listInbox(sessionId: string) {
    return this.inbox.get(sessionId) ?? [];
  }

  async enqueuePrompt(
    sessionId: string,
    input: { readonly messageId: string; readonly text: string },
  ): Promise<NativeInboxItem> {
    const item: NativeInboxItem = {
      id: input.messageId,
      type: "user",
      delivery: "queue",
      createdAt: new Date().toISOString(),
      text: input.text,
    };
    this.enqueued.push({ sessionId, messageId: input.messageId, text: input.text });
    this.inbox.set(sessionId, [...(this.inbox.get(sessionId) ?? []), item]);
    return item;
  }
}

interface Harness {
  readonly root: string;
  readonly dataDir: string;
  readonly config: ReturnType<typeof parseConfig>;
  readonly gateway: FakeGateway;
  readonly service: DesktopHandoffService;
  readonly approvalService: ApprovalService;
  readonly launched: string[];
}

async function harness(
  desktopOverrides: Record<string, unknown> = {},
  permissionOverrides: Record<string, unknown> = {},
): Promise<Harness> {
  const root = await makeTempDirectory("agent-bridge-phase1-desktop-service-");
  const dataDir = await makeTempDirectory("agent-bridge-phase1-desktop-data-");
  directories.push(root, dataDir);
  const config = parseConfig({
    version: 6,
    agents: {
      opencode: {
        enabled: true,
        desktop: {
          enabled: true,
          command: "fake-opencode",
          ...desktopOverrides,
        },
      },
    },
    workspaces: [
      {
        id: "demo",
        path: root,
        permissions: workspacePermissions({
          filesystem: {
            read: "allow",
            write: "allow",
            copy: "deny",
            move: "deny",
            delete: "deny",
          },
          desktop: { create: "allow", draft: "allow", open: "allow", read: "allow" },
          ...permissionOverrides,
        }),
      },
    ],
  });

  const workspaceManager = new WorkspaceManager(config);
  const approvalService = new ApprovalService({ dataDir });
  const fileService = new FileService({
    workspaceManager,
    security: config.security,
    approvals: approvalService,
    approvalsEnabled: true,
  });
  const gateway = new FakeGateway(root);
  const launched: string[] = [];
  const service = new DesktopHandoffService({
    workspaceManager,
    fileService,
    approvalService,
    approvalsEnabled: true,
    desktop: config.agents.opencode.desktop,
    gateway,
    store: new FileHandoffStore({ dataDir }),
    detectDesktop: () => ({ command: "fake-opencode", source: "configured" }),
    launch: async (url) => {
      launched.push(url);
      return { launched: true };
    },
  });

  return { root, dataDir, config, gateway, service, approvalService, launched };
}

describe("DesktopHandoffService", () => {
  it("probes status and maps the workspace to a Desktop project", async () => {
    const h = await harness();
    const status = await h.service.status("demo");
    expect(status.available).toBe(true);
    expect(status.server.connected).toBe(true);
    expect(status.server.version).toBe("2.4.4");
    expect(status.workspace?.projectMatched).toBe(true);
    expect(status.capabilities.queuedInput).toBe("supported");
    expect(status.capabilities.composerDraftExistingSession).toBe("unsupported");
    expect(status.strategy.preferred).toBe("native_queue");
    expect(status.strategy.navigationConfirmation).toBe(false);
  });

  it("creates a native session, queues input and requests navigation without inference", async () => {
    const h = await harness();
    const result = await h.service.handoff({
      workspaceId: "demo",
      title: "TD-04 设计交接",
      content: "# 计划\n\n请审查。",
      openInDesktop: true,
    });

    expect(result.status).toBe("partially_completed");
    expect(result.handoffKind).toBe("native_queue");
    expect(result.nativeSessionId).toMatch(/^ses/);
    expect(result.steps.sessionCreated).toBe(true);
    expect(result.steps.queuedInputWritten).toBe(true);
    expect(result.steps.desktopNavigationRequested).toBe(true);
    expect(result.steps.desktopOpened).toBe(false);
    expect(result.steps.executionTriggered).toBe(false);
    expect(h.gateway.sessions.size).toBe(1);
    expect(h.gateway.enqueued).toHaveLength(1);
    expect(h.gateway.enqueued[0]?.text).toBe("# 计划\n\n请审查。");
    expect(h.launched[0]).toContain("opencode://session/");
    expect(h.launched[0]).toContain(result.nativeSessionId);
  });

  it("replays the same idempotency key without creating another session", async () => {
    const h = await harness();
    const input = {
      workspaceId: "demo",
      title: "Same handoff",
      content: "Same content",
      idempotencyKey: "handoff-1",
    };
    const first = await h.service.handoff(input);
    const second = await h.service.handoff(input);

    expect(second.handoffId).toBe(first.handoffId);
    expect(h.gateway.sessions.size).toBe(1);
    expect(h.gateway.enqueued).toHaveLength(1);

    await expect(
      h.service.handoff({ ...input, content: "Different content" }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("queues input for an existing session and refuses in-place draft overwrite", async () => {
    const h = await harness();
    const created = await h.service.createSession({ workspaceId: "demo", title: "Existing" });

    const write = await h.service.setDraft({
      workspaceId: "demo",
      nativeSessionId: created.nativeSessionId,
      content: "Queued content",
      contentType: "prompt",
      overwriteDraft: false,
    });
    expect(write.writeMode).toBe("queued_input");
    expect(write.draftWritten).toBe(false);
    expect(write.queuedInputId).toMatch(/^msg_/);
    expect(write.status).toBe("partially_completed");

    const overwrite = await h.service.setDraft({
      workspaceId: "demo",
      nativeSessionId: created.nativeSessionId,
      content: "Overwrite",
      contentType: "prompt",
      overwriteDraft: true,
    });
    expect(overwrite.status).toBe("unsupported");
    expect(overwrite.draftWritten).toBe(false);
  });

  it("writes a Markdown fallback when a composer draft is unavailable", async () => {
    const h = await harness({ allowComposerDraftLink: false });
    const result = await h.service.handoff({
      workspaceId: "demo",
      title: "Fallback",
      content: "中文内容\n\n```ts\nconst x = 1;\n```",
      strategy: "desktop_draft",
      openInDesktop: true,
    });

    expect(result.status).toBe("partially_completed");
    expect(result.handoffKind).toBe("file");
    expect(result.fallback?.type).toBe("file");
    const path = join(h.root, result.fallback?.path ?? "");
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toContain("中文内容");
    expect(readFileSync(path, "utf8")).toContain("const x = 1;");
  });

  it("returns bounded assistant text and inbox counts without queue text", async () => {
    const h = await harness();
    const handoff = await h.service.handoff({
      workspaceId: "demo",
      title: "Info",
      content: "private handoff content",
      openInDesktop: false,
    });

    const info = await h.service.info({
      workspaceId: "demo",
      nativeSessionId: handoff.nativeSessionId,
      includeMessages: true,
    });
    expect(info.status).toBe("idle");
    expect(info.inbox.count).toBe(1);
    expect(JSON.stringify(info.inbox)).not.toContain("private handoff content");
    expect(info.messages?.[0]?.text).toContain("<workspace>");
    expect(info.messages?.[0]?.tools).toEqual(["read"]);
    expect(info.executionTriggered).toBe(false);
  });

  it("reports a never-run native session as idle and untimed data as unknown", async () => {
    const h = await harness();
    const created = await h.service.createSession({ workspaceId: "demo", title: "Status" });
    const session = h.gateway.sessions.get(created.nativeSessionId);
    if (session === undefined) throw new Error("fake session was not created");

    h.gateway.sessions.set(created.nativeSessionId, {
      ...session,
      time: { created: 1, updated: 2 },
    });
    const idle = await h.service.info({
      workspaceId: "demo",
      nativeSessionId: created.nativeSessionId,
    });
    expect(idle.status).toBe("idle");

    h.gateway.sessions.set(created.nativeSessionId, { ...session, time: {} });
    const unknown = await h.service.info({
      workspaceId: "demo",
      nativeSessionId: created.nativeSessionId,
    });
    expect(unknown.status).toBe("unknown");
  });

  it("reports navigation as requested but not confirmed", async () => {
    const h = await harness();
    const created = await h.service.createSession({ workspaceId: "demo", title: "Open" });
    const opened = await h.service.openSessionForWorkspace({
      workspaceId: "demo",
      nativeSessionId: created.nativeSessionId,
    });
    expect(opened.navigationRequested).toBe(true);
    expect(opened.desktopOpened).toBe(false);
    expect(opened.confirmed).toBe(false);
    expect(h.launched).toHaveLength(1);
  });

  it("denies a workspace without desktop permission", async () => {
    const h = await harness(
      {},
      { desktop: { create: "deny", draft: "deny", open: "deny", read: "deny" } },
    );
    await expect(
      h.service.handoff({
        workspaceId: "demo",
        title: "Denied",
        content: "No",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(h.gateway.sessions.size).toBe(0);
  });

  it("requires and consumes a local approval before side effects", async () => {
    const h = await harness(
      {},
      { desktop: { create: "approval", draft: "approval", open: "approval", read: "allow" } },
    );
    let request: string | undefined;
    try {
      await h.service.handoff({
        workspaceId: "demo",
        title: "Approved",
        content: "Approval content",
      });
    } catch (error) {
      expect(error).toBeInstanceOf(BridgeError);
      const approvalId = (error as BridgeError).details?.approvalId;
      request = typeof approvalId === "string" ? approvalId : undefined;
      expect((error as BridgeError).code).toBe("APPROVAL_REQUIRED");
    }
    expect(typeof request).toBe("string");
    expect(h.gateway.sessions.size).toBe(0);

    await h.approvalService.approve(request as string);
    const result = await h.service.handoff({
      workspaceId: "demo",
      title: "Approved",
      content: "Approval content",
      approvalId: request as string,
    });
    expect(result.status).toBe("partially_completed");
    expect(h.gateway.sessions.size).toBe(1);
  });
});
