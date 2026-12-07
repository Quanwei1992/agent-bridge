import type { SessionMode } from "../sessions/types.js";

export const HANDOFF_ID_PATTERN =
  /^hof_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** OpenCode Desktop 2.4.x validates `^ses[A-Za-z0-9._-]+$` (max 256 chars). */
export const NATIVE_SESSION_ID_PATTERN = /^ses[A-Za-z0-9._-]{1,255}$/;
export const NATIVE_MESSAGE_ID_PATTERN = /^msg_[A-Za-z0-9._-]{1,255}$/;
export const HANDOFF_TITLE_MAX_LENGTH = 200;
export const HANDOFF_MAX_MESSAGES = 50;
export const HANDOFF_MAX_MESSAGE_BYTES = 8_192;
export const HANDOFF_MAX_PAGE_BYTES = 65_536;

export type DesktopCapabilityState = "supported" | "partial" | "unsupported" | "unverified";

export interface DesktopCapabilities {
  readonly nativeSessionCreate: DesktopCapabilityState;
  readonly nativeSessionRead: DesktopCapabilityState;
  readonly queuedInput: DesktopCapabilityState;
  readonly composerDraftExistingSession: DesktopCapabilityState;
  readonly composerDraftNewSession: DesktopCapabilityState;
  readonly desktopOpen: DesktopCapabilityState;
  readonly desktopOpenConfirmed: DesktopCapabilityState;
}

export interface DesktopProbeResult {
  readonly configured: boolean;
  readonly available: boolean;
  readonly serverConnected: boolean;
  readonly version?: string;
  readonly stale: boolean;
  readonly errorCode?: string;
  readonly capabilities: DesktopCapabilities;
  readonly warnings: readonly string[];
  readonly checkedAt: string;
}

export interface NativeProjectInfo {
  readonly id: string;
  readonly canonical: string;
  readonly name?: string;
  readonly vcs?: string;
  /** OpenCode `time.updated`; used only to detect stale duplicate records. */
  readonly updatedAt?: number;
}

export interface NativeSessionTime {
  readonly created?: number;
  readonly updated?: number;
  readonly busy?: number;
  readonly idle?: number;
  readonly viewed?: number;
  readonly archived?: number;
}

export interface NativeSessionModel {
  readonly id: string;
  readonly providerID: string;
  readonly variant?: string;
}

export interface NativeSessionInfo {
  readonly id: string;
  readonly title?: string;
  readonly projectID: string;
  readonly directory: string;
  readonly parentID?: string;
  readonly agent?: string;
  readonly model?: NativeSessionModel;
  readonly time: NativeSessionTime;
  readonly outcome?: "succeeded" | "failed" | "interrupted";
}

export interface NativeMessage {
  readonly id: string;
  readonly type: "assistant";
  readonly createdAt: string;
  readonly text?: string;
  readonly tools?: readonly string[];
  readonly finish?: string;
  readonly errorCode?: string;
}

export interface NativeMessagePage {
  readonly messages: readonly NativeMessage[];
  readonly nextCursor?: string;
}

export type NativeInboxDelivery = "steer" | "queue";

export interface NativeInboxItem {
  readonly id: string;
  readonly type: string;
  readonly delivery: NativeInboxDelivery;
  readonly createdAt: string;
  /** Internal only; the MCP layer must never return the queue text. */
  readonly text?: string;
}

export interface NativeSessionStatus {
  readonly status: "idle" | "busy" | "retry" | "unknown";
  readonly outcome?: "succeeded" | "failed" | "interrupted";
}

export interface DesktopGateway {
  probe(): Promise<DesktopProbeResult>;
  resolveProject(directory: string): Promise<NativeProjectInfo | undefined>;
  /** `GET /api/project`; used to validate the project a session was created in. */
  listProjects(): Promise<readonly NativeProjectInfo[]>;
  createSession(input: {
    readonly id: string;
    readonly title: string;
    readonly directory: string;
  }): Promise<NativeSessionInfo>;
  getSession(sessionId: string): Promise<NativeSessionInfo>;
  listMessages(
    sessionId: string,
    query?: { readonly limit?: number; readonly cursor?: string },
  ): Promise<NativeMessagePage>;
  listInbox(sessionId: string): Promise<readonly NativeInboxItem[]>;
  enqueuePrompt(
    sessionId: string,
    input: { readonly messageId: string; readonly text: string },
  ): Promise<NativeInboxItem>;
}

export interface HandoffSteps {
  readonly serverConnected: boolean;
  readonly workspaceMatched: boolean;
  readonly sessionCreated: boolean;
  readonly queuedInputWritten: boolean;
  readonly draftWritten: boolean;
  readonly desktopNavigationRequested: boolean;
  readonly desktopOpened: boolean;
  readonly executionTriggered: false;
}

export type HandoffStatus = "completed" | "partially_completed" | "unsupported" | "failed";

export type HandoffKind = "native_queue" | "desktop_draft" | "file" | "manual";

export interface HandoffFallback {
  readonly type: "file" | "manual" | "none";
  readonly path?: string;
  readonly instructions?: string;
}

export interface NativeSessionHandoffResult {
  readonly handoffId: string;
  readonly workspaceId: string;
  readonly nativeSessionId?: string;
  readonly title: string;
  readonly handoffKind: HandoffKind;
  readonly status: HandoffStatus;
  readonly steps: HandoffSteps;
  readonly warnings: readonly string[];
  readonly fallback?: HandoffFallback;
}

export interface NativeSessionCreateResult {
  readonly handoffId?: string;
  readonly nativeSessionId: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly createdAt: string;
  readonly warnings: readonly string[];
  readonly executionTriggered: false;
}

export interface NativeSessionWriteResult {
  readonly handoffId: string;
  readonly nativeSessionId?: string;
  readonly workspaceId: string;
  readonly writeMode: "queued_input" | "composer_draft" | "none";
  readonly status: "completed" | "partially_completed" | "unsupported" | "failed";
  readonly queuedInputId?: string;
  readonly draftWritten: boolean;
  readonly executionTriggered: false;
  readonly warnings: readonly string[];
  readonly fallback?: HandoffFallback;
}

export interface NativeSessionOpenResult {
  readonly nativeSessionId: string;
  readonly workspaceId: string;
  readonly navigationRequested: boolean;
  readonly desktopOpened: boolean;
  readonly confirmed: boolean;
  readonly confirmation: "unavailable";
  readonly warnings: readonly string[];
}

export interface NativeSessionInfoResult {
  readonly nativeSessionId: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly status: "idle" | "busy" | "retry" | "unknown";
  readonly outcome?: "succeeded" | "failed" | "interrupted";
  readonly time: NativeSessionTime;
  readonly agent?: string;
  readonly model?: NativeSessionModel;
  readonly project?: { readonly id: string; readonly rootLabel: string };
  readonly messages?: readonly NativeMessage[];
  readonly nextCursor?: string;
  readonly inbox: {
    readonly count: number;
    readonly items: readonly {
      readonly id: string;
      readonly type: string;
      readonly delivery: NativeInboxDelivery;
    }[];
  };
  readonly executionTriggered: false;
  readonly warnings: readonly string[];
}

export interface DesktopStatusResult {
  readonly configured: boolean;
  readonly available: boolean;
  readonly server: {
    readonly discovered: boolean;
    readonly connected: boolean;
    readonly version?: string;
    readonly stale: boolean;
    readonly errorCode?: string;
  };
  readonly desktop: {
    readonly executableDetected: boolean;
    readonly protocolRegistered: "unknown" | "likely" | "no";
    readonly running: boolean;
  };
  readonly workspace?: {
    readonly workspaceId: string;
    readonly projectMatched: boolean;
    readonly projectId?: string;
    /** Location hint reported by OpenCode when it differs from `projectId`. */
    readonly projectHintId?: string;
    /** Where the reported project id came from. */
    readonly projectSource?: "location" | "project-list";
    /** True when OpenCode has several records for this root and this one is older. */
    readonly projectStale?: boolean;
    /** True when OpenCode keeps duplicate project records for this root. */
    readonly projectAmbiguous?: boolean;
  };
  readonly capabilities: DesktopCapabilities;
  readonly strategy: {
    readonly preferred: HandoffKind;
    readonly editableComposerDraft: boolean;
    readonly navigationConfirmation: boolean;
  };
  readonly warnings: readonly string[];
  readonly checkedAt: string;
}

export interface HandoffRecordSteps {
  readonly sessionCreated: boolean;
  readonly queuedInputWritten: boolean;
  readonly draftWritten: boolean;
  readonly desktopNavigationRequested: boolean;
  readonly desktopOpened: boolean;
}

export interface HandoffRecord {
  readonly handoffId: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly contentType: "prompt" | "plan";
  readonly strategy: "native_queue" | "desktop_draft" | "file" | "manual";
  readonly nativeSessionId?: string;
  readonly messageId?: string;
  readonly contentSha256: string;
  readonly contentBytes: number;
  readonly idempotencyKeyHash?: string;
  readonly titleSha256: string;
  readonly status: HandoffStatus;
  readonly steps: HandoffRecordSteps;
  readonly warnings: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface HandoffStore {
  read(handoffId: string): HandoffRecord | undefined;
  write(record: HandoffRecord): void;
  list(): HandoffRecord[];
}

export interface DesktopHandoffConfig {
  readonly enabled: boolean;
  readonly command: string;
  readonly serverUrl: string;
  readonly serverPasswordEnv: string;
  readonly maxHandoffsPerMinute: number;
  readonly contentMaxChars: number;
  readonly allowComposerDraftLink: boolean;
  readonly draftLinkMaxChars: number;
  readonly openTimeoutMs: number;
}

export interface HandoffPermissionSet {
  readonly create: "allow" | "deny" | "approval";
  readonly draft: "allow" | "deny" | "approval";
  readonly open: "allow" | "deny" | "approval";
  readonly read: "allow" | "deny";
}

export interface NativeHandoffContent {
  readonly title: string;
  readonly content: string;
  readonly contentType: "prompt" | "plan";
  readonly suggestedMode?: SessionMode;
  readonly idempotencyKey?: string;
}
