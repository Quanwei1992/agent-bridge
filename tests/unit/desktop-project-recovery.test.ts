import { mkdir } from "node:fs/promises";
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
  NativeProjectInfo,
  NativeSessionInfo,
} from "../../src/desktop/types.js";
import { FileService } from "../../src/services/filesystem/file-service.js";
import { BridgeError } from "../../src/shared/errors.js";
import { workspacePermissions } from "../helpers/permissions.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const WINDOWS = process.platform === "win32";
const directories: string[] = [];

afterEach(async () => {
  await cleanupTempDirectories(directories);
});

class IdentityGateway implements DesktopGateway {
  readonly sessions = new Map<string, NativeSessionInfo>();
  readonly inbox = new Map<string, NativeInboxItem[]>();
  readonly enqueued: Array<{ sessionId: string; text: string }> = [];
  readonly createdDirectories: string[] = [];
  location?: NativeProjectInfo;
  projects: NativeProjectInfo[] = [];
  createProjectId = "project-1";
  createDirectory?: string;
  listProjectsError?: BridgeError;
  createCalls = 0;
  reReadCalls = 0;

  async probe() {
    return {
      configured: true,
      available: true,
      serverConnected: true,
      version: "2.4.5",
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

  async resolveProject(): Promise<NativeProjectInfo | undefined> {
    return this.location;
  }

  async listProjects(): Promise<readonly NativeProjectInfo[]> {
    if (this.listProjectsError !== undefined) throw this.listProjectsError;
    return this.projects;
  }

  async createSession(input: {
    readonly id: string;
    readonly title: string;
    readonly directory: string;
  }): Promise<NativeSessionInfo> {
    this.createCalls += 1;
    this.createdDirectories.push(input.directory);
    const existing = this.sessions.get(input.id);
    if (existing !== undefined) return existing;

    const session: NativeSessionInfo = {
      id: input.id,
      title: input.title,
      projectID: this.createProjectId,
      directory: this.createDirectory ?? input.directory,
      time: { created: 1, updated: 2 },
    };
    this.sessions.set(session.id, session);
    return session;
  }

  async getSession(sessionId: string): Promise<NativeSessionInfo> {
    this.reReadCalls += 1;
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      throw new BridgeError("Not found.", { code: "NATIVE_SESSION_NOT_FOUND" });
    }
    return session;
  }

  async listMessages() {
    return { messages: [] };
  }

  async listInbox(sessionId: string): Promise<readonly NativeInboxItem[]> {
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
    this.enqueued.push({ sessionId, text: input.text });
    this.inbox.set(sessionId, [...(this.inbox.get(sessionId) ?? []), item]);
    return item;
  }
}

interface Harness {
  readonly root: string;
  readonly gateway: IdentityGateway;
  readonly service: DesktopHandoffService;
}

async function harness(
  options: {
    readonly root?: string;
    readonly extraWorkspaces?: readonly { readonly id: string; readonly path: string }[];
    readonly rootCommit?: string;
  } = {},
): Promise<Harness> {
  const root = options.root ?? (await makeTempDirectory("agent-bridge-phase1-identity-root-"));
  const dataDir = await makeTempDirectory("agent-bridge-phase1-identity-data-");
  directories.push(dataDir);
  if (options.root === undefined) directories.push(root);

  const desktopPermissions = {
    desktop: { create: "allow", draft: "allow", open: "allow", read: "allow" },
  } as const;
  const config = parseConfig({
    version: 6,
    agents: {
      opencode: {
        enabled: true,
        desktop: { enabled: true, command: "fake-opencode" },
      },
    },
    workspaces: [
      { id: "demo", path: root, permissions: workspacePermissions(desktopPermissions) },
      ...(options.extraWorkspaces ?? []).map((workspace) => ({
        id: workspace.id,
        path: workspace.path,
        permissions: workspacePermissions(desktopPermissions),
      })),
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
  const gateway = new IdentityGateway();
  const service = new DesktopHandoffService({
    workspaceManager,
    fileService,
    approvalService,
    approvalsEnabled: true,
    desktop: config.agents.opencode.desktop,
    gateway,
    store: new FileHandoffStore({ dataDir }),
    detectDesktop: () => ({ command: "fake-opencode", source: "configured" }),
    launch: async () => ({ launched: true }),
    ...(options.rootCommit === undefined
      ? {}
      : { resolveRootCommit: async () => options.rootCommit }),
  });

  return { root, gateway, service };
}

async function expectMismatch(
  action: Promise<unknown>,
): Promise<{ code: string; details: Record<string, unknown> }> {
  try {
    await action;
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError);
    const bridgeError = error as BridgeError;
    return {
      code: bridgeError.code,
      details: (bridgeError.details ?? {}) as Record<string, unknown>,
    };
  }
  throw new Error("expected the handoff to fail");
}

describe("Desktop project identity recovery", () => {
  it("recovers the authoritative project after a non-Git project gets its first commit", async () => {
    const h = await harness();
    h.gateway.location = { id: "old-project", canonical: h.root, updatedAt: 1_000 };
    h.gateway.projects = [
      { id: "old-project", canonical: h.root, updatedAt: 1_000 },
      { id: "new-project", canonical: h.root, updatedAt: 2_000 },
    ];
    h.gateway.createProjectId = "new-project";

    const result = await h.service.handoff({
      workspaceId: "demo",
      title: "After git init",
      content: "Plan after the first commit.",
      openInDesktop: false,
    });

    expect(result.status).toBe("partially_completed");
    expect(result.steps.sessionCreated).toBe(true);
    expect(result.steps.queuedInputWritten).toBe(true);
    expect(result.warnings.join(" ")).toContain("different project id");
    expect(h.gateway.enqueued).toHaveLength(1);
    expect(h.gateway.sessions.get(result.nativeSessionId ?? "")?.projectID).toBe("new-project");
  });

  it("blocks the queued prompt when the project root is outside the workspace", async () => {
    const otherRoot = await makeTempDirectory("agent-bridge-phase1-identity-other-");
    directories.push(otherRoot);
    const h = await harness();
    h.gateway.location = { id: "project-1", canonical: h.root };
    h.gateway.projects = [
      { id: "project-1", canonical: h.root },
      { id: "other", canonical: otherRoot },
    ];
    h.gateway.createProjectId = "other";

    const failure = await expectMismatch(
      h.service.handoff({
        workspaceId: "demo",
        title: "Wrong project",
        content: "Must not be queued.",
        openInDesktop: false,
      }),
    );

    expect(failure.code).toBe("DESKTOP_WORKSPACE_MISMATCH");
    expect(failure.details).toMatchObject({
      errorCode: "DESKTOP_WORKSPACE_MISMATCH",
      workspaceId: "demo",
      expectedProjectId: "project-1",
      actualProjectId: "other",
      expectedDirectory: "<workspace>",
      actualDirectory: "<workspace>",
      mismatch: "project",
      projectResolutionSource: "location",
      recoveryAttempted: true,
      recoveryResult: "unresolved",
    });
    expect(failure.details.nativeSessionId).toMatch(/^ses/);
    expect(JSON.stringify(failure.details)).not.toContain(h.root);
    expect(h.gateway.enqueued).toHaveLength(0);
  });

  it("blocks the queued prompt when the session directory is another workspace", async () => {
    const otherRoot = await makeTempDirectory("agent-bridge-phase1-identity-other-");
    directories.push(otherRoot);
    const h = await harness();
    h.gateway.location = { id: "project-1", canonical: h.root };
    h.gateway.projects = [{ id: "project-1", canonical: h.root }];
    h.gateway.createDirectory = otherRoot;

    const failure = await expectMismatch(
      h.service.handoff({
        workspaceId: "demo",
        title: "Wrong directory",
        content: "Must not be queued.",
        openInDesktop: false,
      }),
    );

    expect(failure.details).toMatchObject({
      expectedDirectory: "<workspace>",
      actualDirectory: "<external>",
      mismatch: "directory",
      recoveryResult: "unresolved",
    });
    expect(failure.details.nativeSessionId).toMatch(/^ses/);
    expect(h.gateway.enqueued).toHaveLength(0);
  });

  it("accepts a workspace that is a subdirectory of the OpenCode project root", async () => {
    const repoRoot = await makeTempDirectory("agent-bridge-phase1-identity-repo-");
    const workspace = join(repoRoot, "packages", "app");
    await mkdir(workspace, { recursive: true });
    directories.push(repoRoot);
    const h = await harness({ root: workspace });

    h.gateway.location = { id: "repo-project", canonical: repoRoot };
    h.gateway.projects = [{ id: "repo-project", canonical: repoRoot, vcs: "git" }];
    h.gateway.createProjectId = "repo-project";

    const result = await h.service.handoff({
      workspaceId: "demo",
      title: "Nested workspace",
      content: "Queue in the nested workspace.",
      openInDesktop: false,
    });

    expect(result.status).toBe("partially_completed");
    expect(result.warnings.join(" ")).toContain("parent of the workspace root");
    expect(h.gateway.createdDirectories).toEqual([workspace]);
    expect(h.gateway.enqueued).toHaveLength(1);
  });

  it("accepts a Git worktree that shares the main repository project", async () => {
    const base = await makeTempDirectory("agent-bridge-phase1-identity-worktree-");
    const repoRoot = join(base, "repo");
    const workspace = join(base, "wt");
    await mkdir(repoRoot, { recursive: true });
    await mkdir(workspace, { recursive: true });
    directories.push(base);
    const rootCommit = "a".repeat(40);
    const h = await harness({ root: workspace, rootCommit });

    h.gateway.location = { id: rootCommit, canonical: repoRoot };
    h.gateway.projects = [{ id: rootCommit, canonical: repoRoot, vcs: "git" }];
    h.gateway.createProjectId = rootCommit;

    const status = await h.service.status("demo");
    expect(status.workspace).toMatchObject({
      workspaceId: "demo",
      projectMatched: true,
      projectId: rootCommit,
    });
    expect(status.warnings.join(" ")).toContain("Git worktree");

    const result = await h.service.handoff({
      workspaceId: "demo",
      title: "Worktree",
      content: "Queue in a Git worktree.",
      openInDesktop: false,
    });

    expect(result.status).toBe("partially_completed");
    expect(result.warnings.join(" ")).toContain("Git worktree");
    expect(h.gateway.createdDirectories).toEqual([workspace]);
    expect(h.gateway.enqueued).toHaveLength(1);
  });

  it("rejects an unrelated sibling project when the root commit does not match", async () => {
    const base = await makeTempDirectory("agent-bridge-phase1-identity-worktree-");
    const repoRoot = join(base, "repo");
    const workspace = join(base, "wt");
    await mkdir(repoRoot, { recursive: true });
    await mkdir(workspace, { recursive: true });
    directories.push(base);
    const h = await harness({ root: workspace, rootCommit: "b".repeat(40) });

    h.gateway.location = { id: "a".repeat(40), canonical: repoRoot };
    h.gateway.projects = [{ id: "a".repeat(40), canonical: repoRoot, vcs: "git" }];
    h.gateway.createProjectId = "a".repeat(40);

    await expect(
      h.service.handoff({
        workspaceId: "demo",
        title: "Wrong sibling",
        content: "Must not be queued.",
        openInDesktop: false,
      }),
    ).rejects.toMatchObject({ code: "DESKTOP_PROJECT_NOT_FOUND" });
    expect(h.gateway.sessions.size).toBe(0);
    expect(h.gateway.enqueued).toHaveLength(0);
  });

  it("matches Windows path format differences and trailing separators", async () => {
    const h = await harness();
    h.gateway.location = { id: "project-1", canonical: h.root };
    h.gateway.projects = [{ id: "project-1", canonical: h.root }];
    h.gateway.createDirectory = WINDOWS
      ? `${h.root.toUpperCase().replaceAll("\\", "/")}/`
      : `${h.root}/`;

    const result = await h.service.handoff({
      workspaceId: "demo",
      title: "Path formats",
      content: "Queue despite formatting differences.",
      openInDesktop: false,
    });

    expect(result.status).toBe("partially_completed");
    expect(h.gateway.enqueued).toHaveLength(1);
  });

  it("fails closed when the project list is unavailable and the project id changed", async () => {
    const h = await harness();
    h.gateway.location = { id: "old-project", canonical: h.root };
    h.gateway.listProjectsError = new BridgeError("Missing project list.", {
      code: "DESKTOP_NOT_FOUND",
    });
    h.gateway.createProjectId = "new-project";

    const failure = await expectMismatch(
      h.service.handoff({
        workspaceId: "demo",
        title: "Unverifiable",
        content: "Must not be queued.",
        openInDesktop: false,
      }),
    );

    expect(failure.code).toBe("DESKTOP_WORKSPACE_MISMATCH");
    expect(failure.details).toMatchObject({
      expectedProjectId: "old-project",
      actualProjectId: "new-project",
      recoveryAttempted: true,
      recoveryResult: "unresolved",
    });
    expect(h.gateway.enqueued).toHaveLength(0);
  });

  it("reuses the created session id when an unverifiable handoff is retried", async () => {
    const h = await harness();
    h.gateway.location = { id: "old-project", canonical: h.root };
    h.gateway.listProjectsError = new BridgeError("Missing project list.", {
      code: "DESKTOP_NOT_FOUND",
    });
    h.gateway.createProjectId = "new-project";

    await expectMismatch(
      h.service.handoff({
        workspaceId: "demo",
        title: "Retry",
        content: "Retry after the project list is readable.",
        idempotencyKey: "retry-key",
        openInDesktop: false,
      }),
    );
    expect(h.gateway.sessions.size).toBe(1);

    h.gateway.listProjectsError = undefined;
    h.gateway.projects = [
      { id: "old-project", canonical: h.root, updatedAt: 1_000 },
      { id: "new-project", canonical: h.root, updatedAt: 2_000 },
    ];
    const result = await h.service.handoff({
      workspaceId: "demo",
      title: "Retry",
      content: "Retry after the project list is readable.",
      idempotencyKey: "retry-key",
      openInDesktop: false,
    });

    expect(result.status).toBe("partially_completed");
    expect(h.gateway.createCalls).toBe(2);
    expect(h.gateway.sessions.size).toBe(1);
    expect(h.gateway.enqueued).toHaveLength(1);
  });

  it("replays a completed handoff without a second session or queue write", async () => {
    const h = await harness();
    h.gateway.location = { id: "old-project", canonical: h.root };
    h.gateway.projects = [
      { id: "old-project", canonical: h.root, updatedAt: 1_000 },
      { id: "new-project", canonical: h.root, updatedAt: 2_000 },
    ];
    h.gateway.createProjectId = "new-project";

    const input = {
      workspaceId: "demo",
      title: "Idempotent",
      content: "Only once.",
      idempotencyKey: "handoff-key",
      openInDesktop: false,
    };
    const first = await h.service.handoff(input);
    const second = await h.service.handoff(input);

    expect(second.handoffId).toBe(first.handoffId);
    expect(second.nativeSessionId).toBe(first.nativeSessionId);
    expect(h.gateway.sessions.size).toBe(1);
    expect(h.gateway.enqueued).toHaveLength(1);
  });

  it("creates each session in its own workspace when several projects are open", async () => {
    const otherRoot = await makeTempDirectory("agent-bridge-phase1-identity-multi-");
    directories.push(otherRoot);
    const h = await harness({
      extraWorkspaces: [{ id: "other", path: otherRoot }],
    });
    h.gateway.projects = [
      { id: "project-demo", canonical: h.root },
      { id: "project-other", canonical: otherRoot },
    ];
    h.gateway.location = { id: "project-demo", canonical: h.root };
    h.gateway.createProjectId = "project-demo";

    const first = await h.service.handoff({
      workspaceId: "demo",
      title: "Demo project",
      content: "First workspace.",
      openInDesktop: false,
    });

    h.gateway.location = { id: "project-other", canonical: otherRoot };
    h.gateway.createProjectId = "project-other";
    const second = await h.service.handoff({
      workspaceId: "other",
      title: "Other project",
      content: "Second workspace.",
      openInDesktop: false,
    });

    expect(first.nativeSessionId).not.toBe(second.nativeSessionId);
    expect(h.gateway.createdDirectories).toEqual([h.root, otherRoot]);
    expect(h.gateway.sessions.get(second.nativeSessionId ?? "")?.projectID).toBe("project-other");
  });

  it("reports a stale project hint in desktop status", async () => {
    const h = await harness();
    h.gateway.location = { id: "old-project", canonical: h.root, updatedAt: 1_000 };
    h.gateway.projects = [
      { id: "old-project", canonical: h.root, updatedAt: 1_000 },
      { id: "new-project", canonical: h.root, updatedAt: 2_000 },
    ];

    const status = await h.service.status("demo");
    expect(status.workspace).toMatchObject({
      workspaceId: "demo",
      projectMatched: true,
      projectId: "new-project",
      projectHintId: "old-project",
      projectSource: "project-list",
      projectStale: true,
      projectAmbiguous: true,
    });
    expect(status.warnings.join(" ")).toContain("older project record");
  });
});
