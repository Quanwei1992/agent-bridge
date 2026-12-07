import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { ApprovalService } from "../approval/service.js";
import type { OpenCodeDesktopConfig } from "../config/schema.js";
import {
  assertPermission,
  permissionFor,
  type ResolvedWorkspace,
  type WorkspaceManager,
} from "../core/workspace/index.js";
import type { FileService } from "../services/filesystem/file-service.js";
import { hasControlCharacters } from "../sessions/types.js";
import { BridgeError, errorKind } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { buildNewSessionLink, buildSessionOpenLink, isSafeDesktopDirectory } from "./deep-link.js";
import {
  type DesktopCommandDetection,
  detectDesktopCommand,
  launchDesktopDeepLink,
} from "./launcher.js";
import {
  canonicalizeDesktopPath,
  compareDesktopPaths,
  describeDirectoryForDiagnostics,
  directoryFingerprint,
  type PathRelation,
  type ProjectResolution,
  type ProjectResolutionSource,
  type ProjectScope,
  projectRootMatchesScope,
  projectScope,
  resolveProjectIdentity,
} from "./project-identity.js";
import { capUtf8, sanitizeDesktopText } from "./redact.js";
import type {
  DesktopCapabilities,
  DesktopGateway,
  DesktopProbeResult,
  DesktopStatusResult,
  HandoffKind,
  HandoffRecord,
  HandoffStatus,
  HandoffStore,
  NativeInboxItem,
  NativeMessage,
  NativeProjectInfo,
  NativeSessionHandoffResult,
  NativeSessionInfo,
  NativeSessionInfoResult,
  NativeSessionOpenResult,
  NativeSessionWriteResult,
} from "./types.js";
import {
  HANDOFF_MAX_MESSAGE_BYTES,
  HANDOFF_MAX_MESSAGES,
  HANDOFF_MAX_PAGE_BYTES,
  HANDOFF_TITLE_MAX_LENGTH,
  NATIVE_MESSAGE_ID_PATTERN,
  NATIVE_SESSION_ID_PATTERN,
} from "./types.js";

const PROBE_CACHE_MS = 30_000;
const CONTENT_TYPE_VALUES = ["prompt", "plan"] as const;
const HANDOFF_FILE_PREFIX = ".agent-bridge/handoffs/";

export interface DesktopHandoffServiceOptions {
  readonly workspaceManager: WorkspaceManager;
  readonly fileService: FileService;
  readonly approvalService: ApprovalService;
  readonly approvalsEnabled: boolean;
  readonly desktop: OpenCodeDesktopConfig;
  readonly gateway: DesktopGateway;
  readonly store: HandoffStore;
  readonly logger?: Logger;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
  readonly sensitiveEnvNames?: readonly string[];
  readonly detectDesktop?: (command?: string) => DesktopCommandDetection;
  readonly launch?: (url: string, command: string | undefined) => Promise<{ launched: boolean }>;
  /** Root commit OID resolver; used only to recognize shared Git worktree projects. */
  readonly resolveRootCommit?: (workspaceId: string) => Promise<string | undefined>;
}

interface HandoffRequest {
  readonly workspaceId: string;
  readonly title: string;
  readonly content: string;
  readonly contentType: "prompt" | "plan";
  readonly strategy: "native_queue" | "desktop_draft";
  readonly nativeSessionId?: string;
  readonly openInDesktop: boolean;
  readonly overwriteDraft: boolean;
  readonly idempotencyKey?: string;
  readonly approvalId?: string;
}

interface HandoffAttempt {
  readonly result: NativeSessionHandoffResult;
  readonly record: HandoffRecord;
}

type RecoveryResult =
  | "not-needed"
  | "adopted-created-project"
  | "project-list-unavailable"
  | "unresolved";

interface SessionProjectCheck {
  readonly session: NativeSessionInfo;
  readonly project?: NativeProjectInfo;
  readonly projectScope: ProjectScope;
  readonly directoryScope: PathRelation;
  readonly expectedDirectory: string;
  readonly actualDirectory: string;
  /** True when the match was proven through a shared Git root commit. */
  readonly worktree: boolean;
  readonly expectedProjectId: string;
  readonly expectedProjectSource: ProjectResolutionSource;
  readonly actualProjectSource: "project-list" | "session";
  readonly recoveryAttempted: boolean;
  readonly recoveryResult: RecoveryResult;
  readonly warnings: readonly string[];
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function invalid(message: string): BridgeError {
  return new BridgeError(message, { code: "DESKTOP_INVALID_REQUEST" });
}

function unsupported(message: string): BridgeError {
  return new BridgeError(message, { code: "DESKTOP_UNSUPPORTED" });
}

function unavailable(message: string): BridgeError {
  return new BridgeError(message, { code: "DESKTOP_SERVER_UNAVAILABLE" });
}

function nowIso(now: () => Date): string {
  return now().toISOString();
}

function validateTitle(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > HANDOFF_TITLE_MAX_LENGTH ||
    hasControlCharacters(trimmed)
  ) {
    throw invalid(
      `Handoff title must be 1..${HANDOFF_TITLE_MAX_LENGTH} characters without control characters.`,
    );
  }
  return trimmed;
}

function validateContent(value: string, maxChars: number): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalid("Handoff content must not be empty.");
  }
  if (value.includes("\0")) throw invalid("Handoff content must not contain NUL characters.");
  if (value.length > maxChars) {
    throw invalid(`Handoff content must be at most ${maxChars} characters.`);
  }
  return value;
}

function sessionIsBusy(session: NativeSessionInfo): boolean {
  if (session.outcome !== undefined) return false;
  if (session.time.busy === undefined) return false;
  if (session.time.idle === undefined) return true;
  return session.time.busy > session.time.idle;
}

function sessionStatus(session: NativeSessionInfo): "idle" | "busy" | "retry" | "unknown" {
  if (session.outcome !== undefined) return "idle";
  // OpenCode 2.4.x omits busy/idle until a session has run; a session with
  // creation timing and no busy time has never started, so it is idle.
  if (session.time.busy === undefined) {
    return session.time.created === undefined ? "unknown" : "idle";
  }
  return sessionIsBusy(session) ? "busy" : "idle";
}

function sessionCreatedAt(session: NativeSessionInfo, fallback: string): string {
  return session.time.created === undefined
    ? fallback
    : new Date(session.time.created).toISOString();
}

function stableSessionId(workspaceId: string, titleSha256: string, seed: string): string {
  const suffix = sha256(`desktop-handoff:${workspaceId}:${seed}:${titleSha256}`).slice(0, 26);
  return `ses_${suffix}`;
}

function idempotencyHash(key: string | undefined): string | undefined {
  return key === undefined || key.length === 0 ? undefined : sha256(key);
}

function fallbackInstructions(): string {
  return "OpenCode 2.4.x does not expose a public composer-draft API. Open a session in Desktop, paste the handoff content, choose the agent/model, and send it manually.";
}

export class DesktopHandoffService {
  private readonly workspaceManager: WorkspaceManager;
  private readonly fileService: FileService;
  private readonly approvalService: ApprovalService;
  private readonly approvalsEnabled: boolean;
  private readonly desktop: OpenCodeDesktopConfig;
  private readonly gateway: DesktopGateway;
  private readonly store: HandoffStore;
  private readonly logger?: Logger;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => Date;
  private readonly sensitiveEnvNames: readonly string[];
  private readonly detectDesktop: (command?: string) => DesktopCommandDetection;
  private readonly launch: (
    url: string,
    command: string | undefined,
  ) => Promise<{ launched: boolean }>;
  private readonly resolveRootCommit?: (workspaceId: string) => Promise<string | undefined>;
  private probeCache?: DesktopProbeResult;
  private probeAt = 0;
  private readonly rateBuckets = new Map<string, number[]>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: DesktopHandoffServiceOptions) {
    this.workspaceManager = options.workspaceManager;
    this.fileService = options.fileService;
    this.approvalService = options.approvalService;
    this.approvalsEnabled = options.approvalsEnabled;
    this.desktop = options.desktop;
    this.gateway = options.gateway;
    this.store = options.store;
    this.logger = options.logger;
    this.env = options.env ?? process.env;
    this.now = options.now ?? (() => new Date());
    this.sensitiveEnvNames = options.sensitiveEnvNames ?? [];
    this.detectDesktop =
      options.detectDesktop ?? ((command) => detectDesktopCommand({ command, env: this.env }));
    this.launch =
      options.launch ??
      ((url, command) =>
        launchDesktopDeepLink(url, {
          command,
          timeoutMs: this.desktop.openTimeoutMs,
          env: this.env,
          sensitiveEnvNames: this.sensitiveEnvNames,
        }));
    this.resolveRootCommit = options.resolveRootCommit;
  }

  async initialize(): Promise<void> {
    try {
      const probe = await this.refreshProbe();
      this.logger?.info("desktop handoff probe", {
        available: probe.available,
        version: probe.version,
        warnings: probe.warnings.length,
      });
    } catch (error) {
      this.logger?.warn("desktop handoff probe failed", { reason: errorKind(error) });
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async refreshProbe(): Promise<DesktopProbeResult> {
    const result = await this.gateway.probe();
    this.probeCache = {
      ...result,
      configured: this.desktop.enabled,
    };
    this.probeAt = this.now().getTime();
    return this.probeCache;
  }

  private async ensureProbe(): Promise<DesktopProbeResult> {
    if (
      this.probeCache?.available === true &&
      this.now().getTime() - this.probeAt <= PROBE_CACHE_MS
    ) {
      return this.probeCache;
    }
    return this.refreshProbe();
  }

  healthSnapshot(): DesktopProbeResult {
    if (this.probeCache === undefined) {
      return {
        configured: this.desktop.enabled,
        available: false,
        serverConnected: false,
        stale: true,
        capabilities: {
          nativeSessionCreate: "unverified",
          nativeSessionRead: "unverified",
          queuedInput: "unverified",
          composerDraftExistingSession: "unsupported",
          composerDraftNewSession: "unsupported",
          desktopOpen: "unverified",
          desktopOpenConfirmed: "unsupported",
        },
        warnings: ["Desktop handoff has not been probed yet."],
        checkedAt: nowIso(this.now),
      };
    }

    const stale = this.now().getTime() - this.probeAt > PROBE_CACHE_MS;
    return {
      ...this.probeCache,
      configured: this.desktop.enabled,
      stale,
      ...(this.desktop.enabled ? {} : { available: false }),
    };
  }

  async status(workspaceId?: string): Promise<DesktopStatusResult> {
    const probe = await this.refreshProbe();
    const detection = this.detectDesktop(this.desktop.command);
    const capabilities: DesktopCapabilities = {
      ...probe.capabilities,
      composerDraftNewSession:
        this.desktop.allowComposerDraftLink &&
        probe.capabilities.composerDraftNewSession === "partial"
          ? "partial"
          : "unsupported",
    };

    let workspace: DesktopStatusResult["workspace"];
    let identityWarning: string | undefined;
    if (workspaceId !== undefined) {
      try {
        const resolved = await this.workspaceManager.require(workspaceId);
        const [hint, projects] = await Promise.all([
          this.gateway.resolveProject(resolved.root),
          this.listProjectsBestEffort(),
        ]);
        const resolution = await this.resolveProjectFrom(resolved, hint, projects);
        const matched =
          resolution !== undefined &&
          (resolution.worktree ||
            projectRootMatchesScope(
              projectScope(resolved.root, resolution.current.canonical),
              resolution.current,
            )) &&
          isSafeDesktopDirectory(resolved.root);
        const currentId = resolution?.current.id;
        const hintId = resolution?.project.id;
        workspace = {
          workspaceId,
          projectMatched: matched,
          ...(currentId === undefined || resolution === undefined
            ? {}
            : {
                projectId: currentId,
                projectSource:
                  resolution.current.id === resolution.project.id
                    ? resolution.source
                    : "project-list",
                ...(hintId === undefined || hintId === currentId ? {} : { projectHintId: hintId }),
                projectStale: resolution.stale,
                projectAmbiguous: resolution.ambiguous,
              }),
        };
        if (resolution?.worktree === true) {
          identityWarning =
            "OpenCode maps this Git worktree to the repository project; the session directory is still exactly the workspace root.";
        } else if (resolution?.stale === true) {
          identityWarning =
            "OpenCode returned an older project record for this directory; a handoff re-resolves the authoritative project from the created session.";
        } else if (resolution?.ambiguous === true) {
          identityWarning =
            "OpenCode keeps multiple project records for this directory; a handoff validates the project returned by session creation.";
        }
      } catch {
        workspace = { workspaceId, projectMatched: false };
      }
    }

    const warnings = [...probe.warnings];
    if (identityWarning !== undefined) warnings.push(identityWarning);
    if (!detection.command) {
      warnings.push(
        "OpenCode Desktop executable was not detected; opening the desktop is unavailable.",
      );
    }
    warnings.push(
      "Desktop 'running' reports the OpenCode background service, not whether a window is visible.",
    );

    const preferred: HandoffKind =
      probe.capabilities.queuedInput === "supported"
        ? "native_queue"
        : this.desktop.allowComposerDraftLink
          ? "desktop_draft"
          : "manual";

    return {
      configured: this.desktop.enabled,
      available: probe.available,
      server: {
        discovered: probe.available,
        connected: probe.serverConnected,
        ...(probe.version === undefined ? {} : { version: probe.version }),
        stale: probe.stale,
        ...(probe.errorCode === undefined ? {} : { errorCode: probe.errorCode }),
      },
      desktop: {
        executableDetected: detection.command !== undefined,
        protocolRegistered: "unknown",
        running: probe.serverConnected,
      },
      ...(workspace === undefined ? {} : { workspace }),
      capabilities,
      strategy: {
        preferred,
        editableComposerDraft: false,
        navigationConfirmation: false,
      },
      warnings,
      checkedAt: nowIso(this.now),
    };
  }

  private async requireWorkspace(workspaceId: string): Promise<ResolvedWorkspace> {
    return this.workspaceManager.require(workspaceId);
  }

  private requireDesktopEnabled(): void {
    if (!this.desktop.enabled) {
      throw new BridgeError("Desktop handoff is disabled.", { code: "DESKTOP_DISABLED" });
    }
  }

  private async listProjectsBestEffort(): Promise<readonly NativeProjectInfo[] | undefined> {
    try {
      return await this.gateway.listProjects();
    } catch (error) {
      this.logger?.debug("desktop project list failed", { reason: errorKind(error) });
      return undefined;
    }
  }

  private async resolveProjectFrom(
    workspace: ResolvedWorkspace,
    hint: NativeProjectInfo | undefined,
    projects: readonly NativeProjectInfo[] | undefined,
  ): Promise<ProjectResolution | undefined> {
    const direct = resolveProjectIdentity(projects ?? [], workspace.root, hint);
    if (direct !== undefined) return direct;
    return this.resolveWorktreeProject(workspace, hint, projects);
  }

  private async resolveProjectHint(
    workspace: ResolvedWorkspace,
  ): Promise<ProjectResolution | undefined> {
    const [hint, projects] = await Promise.all([
      this.gateway.resolveProject(workspace.root),
      this.listProjectsBestEffort(),
    ]);
    return this.resolveProjectFrom(workspace, hint, projects);
  }

  /**
   * OpenCode assigns a Git worktree the same project id as its main working
   * tree (the root commit) but reports the main repository's canonical path.
   * The location hint therefore looks unrelated by path. Accept it only when
   * the workspace's own root commit equals the hinted project id.
   */
  private async resolveWorktreeProject(
    workspace: ResolvedWorkspace,
    hint: NativeProjectInfo | undefined,
    projects: readonly NativeProjectInfo[] | undefined,
  ): Promise<ProjectResolution | undefined> {
    if (hint === undefined) return undefined;
    if (permissionFor(workspace, "git", "read") === "deny") return undefined;
    if (this.resolveRootCommit === undefined) return undefined;

    const record = projects?.find((entry) => entry.id === hint.id);
    if (record !== undefined && record.vcs !== undefined && record.vcs !== "git") {
      return undefined;
    }

    let root: string | undefined;
    try {
      root = await this.resolveRootCommit(workspace.id);
    } catch {
      root = undefined;
    }
    if (root === undefined || root.toLowerCase() !== hint.id.toLowerCase()) return undefined;

    const project = record ?? hint;
    return {
      project,
      current: project,
      source: "location",
      scope: "outside",
      candidateCount: 1,
      ambiguous: false,
      stale: false,
      worktree: true,
    };
  }

  private async isWorktreeProject(
    workspace: ResolvedWorkspace,
    project: NativeProjectInfo,
  ): Promise<boolean> {
    if (project.vcs !== "git") return false;
    if (permissionFor(workspace, "git", "read") === "deny") return false;
    if (this.resolveRootCommit === undefined) return false;
    let root: string | undefined;
    try {
      root = await this.resolveRootCommit(workspace.id);
    } catch {
      return false;
    }
    return root !== undefined && root.toLowerCase() === project.id.toLowerCase();
  }

  private async requireProject(workspace: ResolvedWorkspace): Promise<ProjectResolution> {
    const resolution = await this.resolveProjectHint(workspace);
    const current = resolution?.current;
    if (
      resolution === undefined ||
      current === undefined ||
      (!resolution.worktree &&
        !projectRootMatchesScope(projectScope(workspace.root, current.canonical), current))
    ) {
      throw new BridgeError("The workspace could not be mapped to an OpenCode Desktop project.", {
        code: "DESKTOP_PROJECT_NOT_FOUND",
      });
    }
    return resolution;
  }

  private async checkSessionProject(
    workspace: ResolvedWorkspace,
    session: NativeSessionInfo,
    expected: ProjectResolution | undefined,
  ): Promise<SessionProjectCheck> {
    const expectedDirectory = await canonicalizeDesktopPath(workspace.root);
    const actualDirectory = await canonicalizeDesktopPath(session.directory);
    const directoryScope = compareDesktopPaths(actualDirectory, expectedDirectory);
    const warnings: string[] = [];

    let projects = await this.listProjectsBestEffort();
    let project = projects?.find((entry) => entry.id === session.projectID);
    let reResolved = false;
    if (project === undefined && projects !== undefined && projects.length > 0) {
      // One bounded re-resolution: a project record may be written just after
      // the session itself (Git initialisation, first commit, Desktop restart).
      reResolved = true;
      projects = await this.listProjectsBestEffort();
      project = projects?.find((entry) => entry.id === session.projectID);
    }

    const listUnavailable = projects === undefined || projects.length === 0;
    const scope: ProjectScope =
      project === undefined ? "outside" : projectScope(expectedDirectory, project.canonical);
    const directOk = project === undefined ? false : projectRootMatchesScope(scope, project);
    const worktreeOk =
      project === undefined || directOk ? false : await this.isWorktreeProject(workspace, project);
    const projectOk =
      project !== undefined
        ? directOk || worktreeOk
        : listUnavailable && (expected === undefined || session.projectID === expected.project.id);

    const changed = expected !== undefined && expected.project.id !== session.projectID;
    const recoveryAttempted = changed || reResolved;

    let recoveryResult: RecoveryResult;
    if (directoryScope !== "same") {
      recoveryResult = "unresolved";
    } else if (projectOk) {
      if (changed) {
        recoveryResult = "adopted-created-project";
        warnings.push(
          "OpenCode reported a different project id than its location hint; the session was validated against the project list instead.",
        );
      } else if (listUnavailable) {
        recoveryResult = "project-list-unavailable";
        warnings.push(
          "OpenCode did not expose its project list; the project id was verified against the session only.",
        );
      } else {
        recoveryResult = "not-needed";
      }
      if (scope === "ancestor") {
        warnings.push(
          "The OpenCode project root is a parent of the workspace root (for example a Git repository root); the session directory is still exactly the workspace root.",
        );
      } else if (worktreeOk) {
        warnings.push(
          "The workspace is a Git worktree that shares the OpenCode project with its main working tree; the session directory is still exactly the workspace root.",
        );
      }
    } else {
      recoveryResult = "unresolved";
    }

    return {
      session,
      ...(project === undefined ? {} : { project }),
      projectScope: scope,
      directoryScope,
      expectedDirectory,
      actualDirectory,
      worktree: worktreeOk,
      expectedProjectId: expected?.project.id ?? session.projectID,
      expectedProjectSource: expected?.source ?? "project-list",
      actualProjectSource: project === undefined ? "session" : "project-list",
      recoveryAttempted,
      recoveryResult,
      warnings,
    };
  }

  private sessionMismatchError(
    workspace: ResolvedWorkspace,
    check: SessionProjectCheck,
  ): BridgeError {
    return new BridgeError("OpenCode created the session in an unexpected location or project.", {
      code: "DESKTOP_WORKSPACE_MISMATCH",
      details: {
        errorCode: "DESKTOP_WORKSPACE_MISMATCH",
        workspaceId: workspace.id,
        expectedProjectId: check.expectedProjectId,
        actualProjectId: check.session.projectID,
        expectedDirectory: describeDirectoryForDiagnostics(
          check.expectedDirectory,
          check.expectedDirectory,
        ),
        actualDirectory: describeDirectoryForDiagnostics(
          check.actualDirectory,
          check.expectedDirectory,
        ),
        expectedDirectoryFingerprint: directoryFingerprint(check.expectedDirectory),
        actualDirectoryFingerprint: directoryFingerprint(check.actualDirectory),
        nativeSessionId: check.session.id,
        projectResolutionSource: check.expectedProjectSource,
        actualProjectResolutionSource: check.actualProjectSource,
        recoveryAttempted: check.recoveryAttempted,
        recoveryResult: check.recoveryResult,
        mismatch: check.directoryScope === "same" ? "project" : "directory",
      },
    });
  }

  private async requireSession(
    workspace: ResolvedWorkspace,
    nativeSessionId: string,
  ): Promise<SessionProjectCheck> {
    if (!NATIVE_SESSION_ID_PATTERN.test(nativeSessionId)) {
      throw new BridgeError("Native session id is invalid.", { code: "NATIVE_SESSION_NOT_FOUND" });
    }
    const session = await this.gateway.getSession(nativeSessionId);
    const expected = await this.resolveProjectHint(workspace);
    const check = await this.checkSessionProject(workspace, session, expected);

    if (check.directoryScope !== "same") {
      throw new BridgeError("The native session belongs to another workspace.", {
        code: "NATIVE_SESSION_INVALID",
        details: {
          workspaceId: workspace.id,
          expectedProjectId: check.expectedProjectId,
          actualProjectId: check.session.projectID,
          expectedDirectory: describeDirectoryForDiagnostics(
            check.expectedDirectory,
            check.expectedDirectory,
          ),
          actualDirectory: describeDirectoryForDiagnostics(
            check.actualDirectory,
            check.expectedDirectory,
          ),
          nativeSessionId: check.session.id,
          projectResolutionSource: check.expectedProjectSource,
          recoveryAttempted: check.recoveryAttempted,
          recoveryResult: check.recoveryResult,
        },
      });
    }
    if (check.recoveryResult === "unresolved") {
      throw this.sessionMismatchError(workspace, check);
    }
    if (session.parentID !== undefined) {
      throw new BridgeError("Child sessions cannot be used for Desktop handoff.", {
        code: "NATIVE_SESSION_INVALID",
      });
    }
    if (session.time.archived !== undefined) {
      throw new BridgeError("The native session is archived.", {
        code: "NATIVE_SESSION_INVALID",
      });
    }
    return check;
  }

  private requireRead(workspace: ResolvedWorkspace): void {
    assertPermission(workspace, "desktop", "read");
  }

  private async authorize(
    workspace: ResolvedWorkspace,
    actions: readonly ("create" | "draft" | "open")[],
    params: Record<string, unknown>,
    approvalId: string | undefined,
    riskSummary: string,
  ): Promise<void> {
    let needsApproval = false;
    for (const action of actions) {
      const policy = permissionFor(workspace, "desktop", action);
      if (policy === "deny") {
        throw new BridgeError(`Workspace "${workspace.id}" denies desktop.${action}.`, {
          code: "PERMISSION_DENIED",
        });
      }
      if (policy === "approval") needsApproval = true;
    }

    if (!needsApproval) return;

    const paramsHash = this.approvalService.hashParams(params);
    if (!this.approvalsEnabled) {
      throw new BridgeError(
        "Desktop handoff requires local approval, but approvals are unavailable.",
        {
          code: "APPROVAL_REQUIRED",
        },
      );
    }

    if (approvalId === undefined) {
      const request = await this.approvalService.createRequest({
        workspaceId: workspace.id,
        operation: "desktop.handoff",
        target: workspace.id,
        paramsHash,
        riskSummary,
      });
      throw new BridgeError("Desktop handoff requires local approval.", {
        code: "APPROVAL_REQUIRED",
        details: { approvalId: request.approvalId, paramsHash },
      });
    }

    await this.approvalService.consume(approvalId, paramsHash);
  }

  private checkRateLimit(workspaceId: string): void {
    const now = this.now().getTime();
    const bucket = (this.rateBuckets.get(workspaceId) ?? []).filter(
      (timestamp) => now - timestamp < 60_000,
    );
    if (bucket.length >= this.desktop.maxHandoffsPerMinute) {
      const oldest = bucket[0] ?? now;
      throw new BridgeError("Too many desktop handoffs for this workspace; try again shortly.", {
        code: "DESKTOP_RATE_LIMITED",
        details: { retryAfterMs: Math.max(0, 60_000 - (now - oldest)) },
      });
    }
    bucket.push(now);
    this.rateBuckets.set(workspaceId, bucket);
  }

  private findExisting(
    request: HandoffRequest,
    contentSha256: string,
    titleSha256: string,
  ): HandoffRecord | undefined {
    const keyHash = idempotencyHash(request.idempotencyKey);
    const records = this.store.list();
    if (keyHash !== undefined) {
      const existing = records.find(
        (record) =>
          record.workspaceId === request.workspaceId && record.idempotencyKeyHash === keyHash,
      );
      if (existing === undefined) return undefined;
      if (
        existing.contentSha256 !== contentSha256 ||
        existing.titleSha256 !== titleSha256 ||
        existing.strategy !== request.strategy
      ) {
        throw new BridgeError("The idempotency key was reused with different handoff content.", {
          code: "IDEMPOTENCY_CONFLICT",
        });
      }
      return existing;
    }

    const cutoff = this.now().getTime() - 10 * 60_000;
    return records.find(
      (record) =>
        record.workspaceId === request.workspaceId &&
        record.contentSha256 === contentSha256 &&
        record.titleSha256 === titleSha256 &&
        record.strategy === request.strategy &&
        Date.parse(record.createdAt) >= cutoff,
    );
  }

  private resultFromRecord(record: HandoffRecord): NativeSessionHandoffResult {
    return {
      handoffId: record.handoffId,
      workspaceId: record.workspaceId,
      ...(record.nativeSessionId === undefined ? {} : { nativeSessionId: record.nativeSessionId }),
      title: record.title,
      handoffKind: record.strategy,
      status: record.status,
      steps: {
        serverConnected: true,
        workspaceMatched: true,
        sessionCreated: record.steps.sessionCreated,
        queuedInputWritten: record.steps.queuedInputWritten,
        draftWritten: record.steps.draftWritten,
        desktopNavigationRequested: record.steps.desktopNavigationRequested,
        desktopOpened: record.steps.desktopOpened,
        executionTriggered: false,
      },
      warnings: record.warnings,
      ...(record.strategy === "file"
        ? {
            fallback: {
              type: "file" as const,
              path: `${HANDOFF_FILE_PREFIX}${record.handoffId}.md`,
              instructions:
                "Open the Markdown file in OpenCode Desktop and paste it into a session.",
            },
          }
        : record.strategy === "manual"
          ? { fallback: { type: "manual" as const, instructions: fallbackInstructions() } }
          : { fallback: { type: "none" as const } }),
    };
  }

  private record(
    request: HandoffRequest,
    contentSha256: string,
    contentBytes: number,
    titleSha256: string,
    status: HandoffStatus,
    steps: HandoffRecord["steps"],
    warnings: readonly string[],
    extra: { readonly nativeSessionId?: string; readonly messageId?: string } = {},
  ): HandoffRecord {
    const now = nowIso(this.now);
    return {
      handoffId: `hof_${randomUUID()}`,
      workspaceId: request.workspaceId,
      title: request.title,
      contentType: request.contentType,
      strategy: request.strategy,
      ...(extra.nativeSessionId === undefined ? {} : { nativeSessionId: extra.nativeSessionId }),
      ...(extra.messageId === undefined ? {} : { messageId: extra.messageId }),
      contentSha256,
      contentBytes,
      ...(idempotencyHash(request.idempotencyKey) === undefined
        ? {}
        : { idempotencyKeyHash: idempotencyHash(request.idempotencyKey) as string }),
      titleSha256,
      status,
      steps,
      warnings,
      createdAt: now,
      updatedAt: now,
    };
  }

  private async createNativeSession(
    workspace: ResolvedWorkspace,
    title: string,
    nativeSessionId: string,
    probe: DesktopProbeResult,
  ): Promise<{ session: NativeSessionInfo; warnings: readonly string[] }> {
    if (probe.capabilities.nativeSessionCreate !== "supported") {
      throw unsupported(
        "This OpenCode Desktop version does not advertise native session creation.",
      );
    }

    // Resolve the project immediately before creation; never reuse a project id
    // captured by an earlier handoff. OpenCode may change it after `git init`,
    // the first commit, a worktree move or a Desktop restart.
    const expected = await this.requireProject(workspace);
    const directory = await canonicalizeDesktopPath(workspace.root);

    const created = await this.gateway.createSession({
      id: nativeSessionId,
      title,
      directory,
    });

    const warnings: string[] = [];
    let session = created;
    try {
      // Requirement: validate the persisted session, not only the create reply.
      session = await this.gateway.getSession(created.id);
    } catch (error) {
      warnings.push(
        "The created session could not be re-read; validation used the session-creation response.",
      );
      this.logger?.debug("desktop session re-read failed", { reason: errorKind(error) });
    }

    const check = await this.checkSessionProject(workspace, session, expected);
    if (check.directoryScope !== "same" || check.recoveryResult === "unresolved") {
      throw this.sessionMismatchError(workspace, check);
    }

    return { session: check.session, warnings: [...warnings, ...check.warnings] };
  }

  private async enqueuePrompt(
    session: NativeSessionInfo,
    content: string,
  ): Promise<NativeInboxItem> {
    if (sessionIsBusy(session)) {
      throw new BridgeError("The native session is busy; wait for it to become idle.", {
        code: "NATIVE_SESSION_BUSY",
      });
    }
    const messageId = `msg_${randomUUID()}`;
    if (!NATIVE_MESSAGE_ID_PATTERN.test(messageId)) {
      throw invalid("Generated message id is invalid.");
    }
    const item = await this.gateway.enqueuePrompt(session.id, { messageId, text: content });
    if (item.id !== messageId) {
      throw new BridgeError("OpenCode did not accept the queued input id.", {
        code: "DESKTOP_INVALID_RESPONSE",
      });
    }
    if (item.text !== undefined && sha256(item.text) !== sha256(content)) {
      throw new BridgeError("OpenCode queued different content than requested.", {
        code: "DESKTOP_INVALID_RESPONSE",
      });
    }
    return item;
  }

  private async openSession(
    workspace: ResolvedWorkspace,
    nativeSessionId: string,
  ): Promise<NativeSessionOpenResult> {
    const detection = this.detectDesktop(this.desktop.command);
    if (detection.command === undefined) {
      throw new BridgeError("OpenCode Desktop executable was not found.", {
        code: "DESKTOP_COMMAND_NOT_FOUND",
      });
    }
    const url = buildSessionOpenLink(nativeSessionId);
    const result = await this.launch(url, detection.command);
    return {
      nativeSessionId,
      workspaceId: workspace.id,
      navigationRequested: result.launched,
      desktopOpened: false,
      confirmed: false,
      confirmation: "unavailable",
      warnings: [
        "Navigation was requested, but OpenCode 2.4.x does not expose a success acknowledgement.",
        "Confirm visually in Desktop before assuming the session is visible.",
      ],
    };
  }

  private async writeFallbackFile(
    workspace: ResolvedWorkspace,
    handoffId: string,
    content: string,
    contentSha256: string,
  ): Promise<string | undefined> {
    if (permissionFor(workspace, "filesystem", "write") !== "allow") return undefined;
    const path = `${HANDOFF_FILE_PREFIX}${handoffId}.md`;
    try {
      const existing = await this.fileService.stat(workspace.id, { path, includeHash: true });
      if (existing.sha256 === contentSha256) return path;
      return undefined;
    } catch {
      // Missing file is the normal path.
    }

    try {
      await this.fileService.write(workspace.id, {
        path,
        content,
        createParents: true,
        skipApprovalCheck: true,
      });
      return path;
    } catch (error) {
      this.logger?.debug("desktop handoff file fallback failed", { reason: errorKind(error) });
      return undefined;
    }
  }

  private renderFileFallback(request: HandoffRequest, handoffId: string): string {
    return [
      `# ${request.title}`,
      "",
      `- Handoff: ${handoffId}`,
      `- Workspace: ${request.workspaceId}`,
      `- Content-Type: ${request.contentType}`,
      `- Generated: ${nowIso(this.now)}`,
      "",
      "> File fallback: this is not an OpenCode Desktop composer draft.",
      "",
      "---",
      "",
      request.content,
      "",
    ].join("\n");
  }

  private async performHandoff(request: HandoffRequest): Promise<HandoffAttempt> {
    const workspace = await this.requireWorkspace(request.workspaceId);
    this.requireDesktopEnabled();

    if (request.nativeSessionId === undefined) {
      await this.requireProject(workspace);
    } else {
      const check = await this.requireSession(workspace, request.nativeSessionId);
      if (request.strategy === "native_queue" && sessionIsBusy(check.session)) {
        throw new BridgeError("The native session is busy; wait for it to become idle.", {
          code: "NATIVE_SESSION_BUSY",
        });
      }
    }

    const contentSha256 = sha256(request.content);
    const titleSha256 = sha256(request.title);
    const contentBytes = Buffer.byteLength(request.content, "utf8");
    const existing = this.findExisting(request, contentSha256, titleSha256);
    if (existing !== undefined) {
      return { result: this.resultFromRecord(existing), record: existing };
    }

    const actions: ("create" | "draft" | "open")[] = ["draft"];
    if (request.strategy === "native_queue" && request.nativeSessionId === undefined) {
      actions.push("create");
    }
    if (request.openInDesktop) actions.push("open");

    await this.authorize(
      workspace,
      actions,
      {
        operation: "desktop.handoff",
        workspaceId: workspace.id,
        strategy: request.strategy,
        title: request.title,
        contentSha256,
        contentType: request.contentType,
        openInDesktop: request.openInDesktop,
        nativeSessionId: request.nativeSessionId ?? null,
      },
      request.approvalId,
      request.strategy === "desktop_draft"
        ? "Open an editable draft in OpenCode Desktop."
        : "Queue a prompt in OpenCode Desktop.",
    );

    this.checkRateLimit(workspace.id);

    if (request.strategy === "desktop_draft") {
      return this.performDesktopDraft(workspace, request, contentSha256, contentBytes, titleSha256);
    }
    return this.performNativeQueue(workspace, request, contentSha256, contentBytes, titleSha256);
  }

  private async performNativeQueue(
    workspace: ResolvedWorkspace,
    request: HandoffRequest,
    contentSha256: string,
    contentBytes: number,
    titleSha256: string,
  ): Promise<HandoffAttempt> {
    const probe = await this.ensureProbe();
    if (!probe.available || !probe.serverConnected) {
      throw unavailable("OpenCode Desktop server is unavailable.");
    }
    if (probe.capabilities.queuedInput !== "supported") {
      throw unsupported("This OpenCode Desktop version does not support queued input.");
    }

    const session =
      request.nativeSessionId === undefined
        ? await this.createNativeSession(
            workspace,
            request.title,
            stableSessionId(workspace.id, titleSha256, request.idempotencyKey ?? contentSha256),
            probe,
          )
        : await this.requireSession(workspace, request.nativeSessionId);

    const nativeSession = session.session;
    const identityWarnings = session.warnings;

    const item = await this.enqueuePrompt(nativeSession, request.content);
    let navigationRequested = false;
    const warnings = [
      ...identityWarnings,
      "OpenCode 2.4.x does not support writing into an existing session's composer; the content is queued in the session inbox.",
      "The queued item is delivered the next time the session runs; remove it in Desktop if you do not want it.",
      "Navigation was requested but cannot be confirmed by a public API.",
    ];
    if (request.openInDesktop) {
      try {
        const opened = await this.openSession(workspace, nativeSession.id);
        navigationRequested = opened.navigationRequested;
      } catch (error) {
        warnings.push(
          `The queued input was saved, but Desktop navigation failed (${
            error instanceof BridgeError ? error.code : "DESKTOP_LAUNCH_FAILED"
          }).`,
        );
      }
    }
    const record = this.record(
      request,
      contentSha256,
      contentBytes,
      titleSha256,
      "partially_completed",
      {
        sessionCreated: request.nativeSessionId === undefined,
        queuedInputWritten: true,
        draftWritten: false,
        desktopNavigationRequested: navigationRequested,
        desktopOpened: false,
      },
      warnings,
      { nativeSessionId: nativeSession.id, messageId: item.id },
    );
    this.store.write(record);
    return { result: this.resultFromRecord(record), record };
  }

  private async performDesktopDraft(
    workspace: ResolvedWorkspace,
    request: HandoffRequest,
    contentSha256: string,
    contentBytes: number,
    titleSha256: string,
  ): Promise<HandoffAttempt> {
    if (!this.desktop.allowComposerDraftLink) {
      return this.performFallback(
        workspace,
        request,
        contentSha256,
        contentBytes,
        titleSha256,
        "Composer draft deep links are disabled by configuration.",
      );
    }
    if (request.content.length > this.desktop.draftLinkMaxChars) {
      return this.performFallback(
        workspace,
        request,
        contentSha256,
        contentBytes,
        titleSha256,
        "The content exceeds the safe deep-link length; use the native queue or file fallback.",
      );
    }

    const detection = this.detectDesktop(this.desktop.command);
    if (detection.command === undefined) {
      return this.performFallback(
        workspace,
        request,
        contentSha256,
        contentBytes,
        titleSha256,
        "OpenCode Desktop executable was not found.",
      );
    }

    const draftContent = `# ${request.title}\n\n${request.content}`;
    let url: string;
    try {
      url = buildNewSessionLink(workspace.root, draftContent, this.desktop.draftLinkMaxChars);
    } catch (error) {
      return this.performFallback(
        workspace,
        request,
        contentSha256,
        contentBytes,
        titleSha256,
        error instanceof BridgeError ? error.message : "The desktop draft link could not be built.",
      );
    }

    let launched: { launched: boolean };
    try {
      launched = await this.launch(url, detection.command);
    } catch (error) {
      return this.performFallback(
        workspace,
        request,
        contentSha256,
        contentBytes,
        titleSha256,
        error instanceof BridgeError ? error.message : "OpenCode Desktop could not be launched.",
      );
    }

    const warnings = [
      "This opens a new editable Desktop draft, not an existing native session.",
      "The draft has no native session id or title until the user sends it.",
      "The complete prompt is placed in a deep link; Desktop/OS logging may retain it.",
      "Navigation was requested but cannot be confirmed by a public API.",
    ];
    const record = this.record(
      request,
      contentSha256,
      contentBytes,
      titleSha256,
      launched.launched ? "partially_completed" : "failed",
      {
        sessionCreated: false,
        queuedInputWritten: false,
        draftWritten: launched.launched,
        desktopNavigationRequested: launched.launched,
        desktopOpened: false,
      },
      warnings,
    );
    this.store.write(record);
    return { result: this.resultFromRecord(record), record };
  }

  private async performFallback(
    workspace: ResolvedWorkspace,
    request: HandoffRequest,
    contentSha256: string,
    contentBytes: number,
    titleSha256: string,
    reason: string,
  ): Promise<HandoffAttempt> {
    if (permissionFor(workspace, "desktop", "draft") === "deny") {
      throw new BridgeError(`Workspace "${workspace.id}" denies desktop.draft.`, {
        code: "PERMISSION_DENIED",
      });
    }
    const handoffId = `hof_${randomUUID()}`;
    const fileContent = this.renderFileFallback(request, handoffId);
    const path = await this.writeFallbackFile(
      workspace,
      handoffId,
      fileContent,
      sha256(fileContent),
    );
    const warnings = [
      reason,
      "File fallback is not a Desktop composer draft; open the file and paste it into a session.",
    ];
    const strategy: HandoffRecord["strategy"] = path === undefined ? "manual" : "file";
    const record: HandoffRecord = {
      handoffId,
      workspaceId: request.workspaceId,
      title: request.title,
      contentType: request.contentType,
      strategy,
      contentSha256,
      contentBytes,
      ...(idempotencyHash(request.idempotencyKey) === undefined
        ? {}
        : { idempotencyKeyHash: idempotencyHash(request.idempotencyKey) as string }),
      titleSha256,
      status: path === undefined ? "unsupported" : "partially_completed",
      steps: {
        sessionCreated: false,
        queuedInputWritten: false,
        draftWritten: false,
        desktopNavigationRequested: false,
        desktopOpened: false,
      },
      warnings,
      createdAt: nowIso(this.now),
      updatedAt: nowIso(this.now),
    };
    this.store.write(record);
    return { result: this.resultFromRecord(record), record };
  }

  async createSession(input: {
    readonly workspaceId: string;
    readonly title: string;
    readonly idempotencyKey?: string;
    readonly approvalId?: string;
  }): Promise<{
    readonly nativeSessionId: string;
    readonly workspaceId: string;
    readonly title: string;
    readonly createdAt: string;
    readonly executionTriggered: false;
  }> {
    return this.enqueue(async () => {
      const workspace = await this.requireWorkspace(input.workspaceId);
      this.requireDesktopEnabled();
      const title = validateTitle(input.title);
      await this.authorize(
        workspace,
        ["create"],
        {
          operation: "desktop.session.create",
          workspaceId: workspace.id,
          title,
          idempotencyKeyHash: idempotencyHash(input.idempotencyKey) ?? null,
        },
        input.approvalId,
        "Create one native session in OpenCode Desktop.",
      );
      this.checkRateLimit(workspace.id);

      const probe = await this.ensureProbe();
      if (!probe.available || !probe.serverConnected) {
        throw unavailable("OpenCode Desktop server is unavailable.");
      }

      const id = stableSessionId(workspace.id, sha256(title), input.idempotencyKey ?? randomUUID());
      let session: NativeSessionInfo;
      let warnings: readonly string[] = [];
      try {
        const existing = await this.requireSession(workspace, id);
        session = existing.session;
        warnings = existing.warnings;
      } catch (error) {
        if (!(error instanceof BridgeError && error.code === "NATIVE_SESSION_NOT_FOUND"))
          throw error;
        const created = await this.createNativeSession(workspace, title, id, probe);
        session = created.session;
        warnings = created.warnings;
      }

      return {
        nativeSessionId: session.id,
        workspaceId: workspace.id,
        title: session.title ?? title,
        createdAt: sessionCreatedAt(session, nowIso(this.now)),
        warnings,
        executionTriggered: false,
      };
    });
  }

  async setDraft(input: {
    readonly workspaceId: string;
    readonly nativeSessionId?: string;
    readonly content: string;
    readonly contentType: "prompt" | "plan";
    readonly overwriteDraft: boolean;
    readonly idempotencyKey?: string;
    readonly approvalId?: string;
  }): Promise<NativeSessionWriteResult> {
    return this.enqueue(async () => {
      const workspace = await this.requireWorkspace(input.workspaceId);
      this.requireDesktopEnabled();
      const content = validateContent(input.content, this.desktop.contentMaxChars);
      if (input.overwriteDraft && input.nativeSessionId !== undefined) {
        const title =
          input.contentType === "plan" ? "Desktop handoff plan" : "Desktop handoff prompt";
        const warnings = [
          "OpenCode 2.4.x has no public API for reading or overwriting an existing session's composer draft.",
        ];
        const record = this.record(
          {
            workspaceId: workspace.id,
            title,
            content,
            contentType: input.contentType,
            strategy: "native_queue",
            nativeSessionId: input.nativeSessionId,
            openInDesktop: false,
            overwriteDraft: true,
            ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
          },
          sha256(content),
          Buffer.byteLength(content, "utf8"),
          sha256(title),
          "unsupported",
          {
            sessionCreated: false,
            queuedInputWritten: false,
            draftWritten: false,
            desktopNavigationRequested: false,
            desktopOpened: false,
          },
          warnings,
          { nativeSessionId: input.nativeSessionId },
        );
        this.store.write(record);
        return {
          handoffId: record.handoffId,
          nativeSessionId: input.nativeSessionId,
          workspaceId: workspace.id,
          writeMode: "none",
          status: "unsupported",
          draftWritten: false,
          executionTriggered: false,
          warnings,
          fallback: { type: "manual", instructions: fallbackInstructions() },
        };
      }

      if (input.nativeSessionId !== undefined) {
        const attempt = await this.performHandoff({
          workspaceId: workspace.id,
          title: input.contentType === "plan" ? "Desktop handoff plan" : "Desktop handoff prompt",
          content,
          contentType: input.contentType,
          strategy: "native_queue",
          nativeSessionId: input.nativeSessionId,
          openInDesktop: false,
          overwriteDraft: input.overwriteDraft,
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
          ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
        });
        return {
          handoffId: attempt.record.handoffId,
          nativeSessionId: attempt.record.nativeSessionId,
          workspaceId: workspace.id,
          writeMode: "queued_input",
          status: attempt.result.status,
          ...(attempt.record.messageId === undefined
            ? {}
            : { queuedInputId: attempt.record.messageId }),
          draftWritten: false,
          executionTriggered: false,
          warnings: attempt.result.warnings,
          fallback: attempt.result.fallback,
        };
      }

      const attempt = await this.performHandoff({
        workspaceId: workspace.id,
        title: input.contentType === "plan" ? "Desktop handoff plan" : "Desktop handoff prompt",
        content,
        contentType: input.contentType,
        strategy: "desktop_draft",
        openInDesktop: true,
        overwriteDraft: input.overwriteDraft,
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
      });
      return {
        handoffId: attempt.record.handoffId,
        workspaceId: workspace.id,
        writeMode: attempt.result.steps.draftWritten ? "composer_draft" : "none",
        status: attempt.result.status,
        draftWritten: attempt.result.steps.draftWritten,
        executionTriggered: false,
        warnings: attempt.result.warnings,
        fallback: attempt.result.fallback,
      };
    });
  }

  async openSessionForWorkspace(input: {
    readonly workspaceId: string;
    readonly nativeSessionId: string;
    readonly approvalId?: string;
  }): Promise<NativeSessionOpenResult> {
    return this.enqueue(async () => {
      const workspace = await this.requireWorkspace(input.workspaceId);
      this.requireDesktopEnabled();
      await this.requireSession(workspace, input.nativeSessionId);
      await this.authorize(
        workspace,
        ["open"],
        {
          operation: "desktop.session.open",
          workspaceId: workspace.id,
          nativeSessionId: input.nativeSessionId,
        },
        input.approvalId,
        "Open one native session in OpenCode Desktop.",
      );
      return this.openSession(workspace, input.nativeSessionId);
    });
  }

  async handoff(input: {
    readonly workspaceId: string;
    readonly title: string;
    readonly content: string;
    readonly contentType?: "prompt" | "plan";
    readonly strategy?: "native_queue" | "desktop_draft" | "auto";
    readonly nativeSessionId?: string;
    readonly openInDesktop?: boolean;
    readonly overwriteDraft?: boolean;
    readonly idempotencyKey?: string;
    readonly approvalId?: string;
  }): Promise<NativeSessionHandoffResult> {
    return this.enqueue(async () => {
      const workspace = await this.requireWorkspace(input.workspaceId);
      this.requireDesktopEnabled();
      const title = validateTitle(input.title);
      const content = validateContent(input.content, this.desktop.contentMaxChars);
      const contentType = input.contentType ?? "prompt";
      if (!CONTENT_TYPE_VALUES.includes(contentType)) {
        throw invalid("Handoff contentType must be prompt or plan.");
      }

      const strategy: "native_queue" | "desktop_draft" =
        input.strategy === "desktop_draft" ||
        (input.strategy === "auto" &&
          input.nativeSessionId === undefined &&
          this.desktop.allowComposerDraftLink)
          ? "desktop_draft"
          : "native_queue";

      if (strategy === "desktop_draft" && input.nativeSessionId !== undefined) {
        throw invalid("An existing nativeSessionId requires the native_queue strategy.");
      }

      if (input.overwriteDraft && input.nativeSessionId !== undefined) {
        throw unsupported("OpenCode 2.4.x cannot overwrite an existing session's composer draft.");
      }

      const attempt = await this.performHandoff({
        workspaceId: workspace.id,
        title,
        content,
        contentType,
        strategy,
        ...(input.nativeSessionId === undefined ? {} : { nativeSessionId: input.nativeSessionId }),
        openInDesktop: input.openInDesktop ?? true,
        overwriteDraft: input.overwriteDraft ?? false,
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
      });
      return attempt.result;
    });
  }

  async info(input: {
    readonly workspaceId: string;
    readonly nativeSessionId?: string;
    readonly handoffId?: string;
    readonly includeMessages?: boolean;
    readonly limit?: number;
    readonly cursor?: string;
  }): Promise<NativeSessionInfoResult> {
    const workspace = await this.requireWorkspace(input.workspaceId);
    this.requireDesktopEnabled();
    this.requireRead(workspace);

    let nativeSessionId = input.nativeSessionId;
    let handoff: HandoffRecord | undefined;
    if (input.handoffId !== undefined) {
      handoff = this.store.read(input.handoffId);
      if (handoff === undefined) {
        throw new BridgeError("Handoff was not found.", { code: "HANDOFF_NOT_FOUND" });
      }
      if (handoff.workspaceId !== workspace.id) {
        throw new BridgeError("Handoff belongs to another workspace.", {
          code: "HANDOFF_INVALID",
        });
      }
      nativeSessionId ??= handoff.nativeSessionId;
    }

    if (nativeSessionId === undefined) {
      throw new BridgeError("Handoff has no native session yet.", {
        code: "NATIVE_SESSION_NOT_FOUND",
      });
    }

    const check = await this.requireSession(workspace, nativeSessionId);
    const session = check.session;
    const inbox = await this.gateway.listInbox(session.id);
    const limit = Math.min(Math.max(input.limit ?? 20, 1), HANDOFF_MAX_MESSAGES);
    let messages: NativeMessage[] | undefined;
    let nextCursor: string | undefined;
    if (input.includeMessages === true) {
      const page = await this.gateway.listMessages(session.id, {
        limit,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      });
      let remaining = HANDOFF_MAX_PAGE_BYTES;
      messages = [];
      for (const message of page.messages) {
        if (remaining <= 0) break;
        const text =
          message.text === undefined ? "" : sanitizeDesktopText(message.text, workspace.root);
        const capped = capUtf8(text, Math.min(HANDOFF_MAX_MESSAGE_BYTES, remaining));
        remaining -= Buffer.byteLength(capped.text, "utf8");
        messages.push({
          ...message,
          ...(message.text === undefined ? {} : { text: capped.text }),
        });
      }
      nextCursor = page.nextCursor;
    }

    return {
      nativeSessionId: session.id,
      workspaceId: workspace.id,
      title: session.title ?? handoff?.title ?? "OpenCode session",
      status: sessionStatus(session),
      ...(session.outcome === undefined ? {} : { outcome: session.outcome }),
      time: session.time,
      ...(session.agent === undefined ? {} : { agent: session.agent }),
      ...(session.model === undefined ? {} : { model: session.model }),
      project: { id: session.projectID, rootLabel: basename(workspace.root) },
      ...(messages === undefined ? {} : { messages }),
      ...(nextCursor === undefined ? {} : { nextCursor }),
      inbox: {
        count: inbox.length,
        items: inbox.map((item) => ({
          id: item.id,
          type: item.type,
          delivery: item.delivery,
        })),
      },
      executionTriggered: false,
      warnings: [
        "Only bounded assistant text and tool names are returned; tool arguments/output and user prompts are omitted.",
      ],
    };
  }
}
