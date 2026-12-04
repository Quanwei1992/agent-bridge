/**
 * Shared types and constants for the local Web UI.
 *
 * This file is imported by both the Node server and the Vite/React client. It
 * must stay dependency-free: no Node built-ins, no runtime side effects, and no
 * imports from server-only modules.
 */

export const UI_BASE_PATH = "/ui";
export const UI_RPC_PATH = "/api/rpc";
export const UI_TOKEN_HEADER = "X-Agent-Bridge-UI-Token";
export const UI_API_VERSION = 1;
export const UI_TOKEN_STORAGE_KEY = "agent-bridge.ui.token";

export type UiApprovalStatus = "pending" | "approved" | "denied" | "expired" | "used";
export type UiTaskStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "interrupted";
export type UiTaskType = "agent" | "command";
export type UiTaskMode = "plan" | "build";
export type UiTaskLogType = "lifecycle" | "text" | "tool" | "stdout" | "stderr" | "diagnostic";
export type UiTaskLogStream = "stdout" | "stderr";
export type UiSessionStatus = "active" | "running" | "closed" | "recovery_failed";
export type UiAgentMode = "plan" | "build";
export type UiPermissionPolicy = "allow" | "deny" | "approval";
export type UiReadPolicy = "allow" | "deny";

export interface UiWorkspacePermissions {
  readonly filesystem: {
    readonly read: UiReadPolicy;
    readonly write: UiPermissionPolicy;
    readonly copy: UiPermissionPolicy;
    readonly move: UiPermissionPolicy;
    readonly delete: UiPermissionPolicy;
  };
  readonly git: {
    readonly read: UiReadPolicy;
    readonly stage: UiPermissionPolicy;
    readonly commit: UiPermissionPolicy;
  };
  readonly agent: {
    readonly plan: UiPermissionPolicy;
    readonly build: UiPermissionPolicy;
  };
  readonly command: {
    readonly profiles: UiPermissionPolicy;
    readonly arbitrary: UiPermissionPolicy;
  };
  readonly artifact: {
    readonly read: UiReadPolicy;
    readonly upload: UiPermissionPolicy;
  };
  readonly desktop: {
    readonly create: UiPermissionPolicy;
    readonly draft: UiPermissionPolicy;
    readonly open: UiPermissionPolicy;
    readonly read: UiReadPolicy;
  };
}

export interface UiWorkspace {
  readonly workspaceId: string;
  readonly name: string;
  readonly rootLabel: string;
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly permissions?: UiWorkspacePermissions;
  readonly taskSummary?: {
    readonly running: number;
    readonly other: number;
    readonly total: number;
  };
  readonly checkedAt: string;
}

export type UiWorkspacePreset = "readonly" | "review" | "write" | "coding";

export interface UiWorkspacePresetInfo {
  readonly name: UiWorkspacePreset;
  readonly permissions: UiWorkspacePermissions;
}

export interface UiWorkspaceAdmin {
  readonly workspaceId: string;
  readonly name?: string;
  readonly path: string;
  readonly permissions: UiWorkspacePermissions;
  readonly available: boolean;
  readonly applied: boolean;
}

export interface UiWorkspaceAdminPage {
  readonly workspaces: UiWorkspaceAdmin[];
  readonly reloadRequired: boolean;
}

export interface UiWorkspaceMutation {
  readonly workspace?: UiWorkspaceAdmin;
  readonly removed?: boolean;
}

export type UiSetupTunnelClientSource = "configured" | "bundled" | "installed" | "path" | "missing";

export interface UiSetupTunnelClientStatus {
  readonly available: boolean;
  readonly version?: string;
  readonly source: UiSetupTunnelClientSource;
  readonly path?: string;
}

export interface UiSetupStatus {
  readonly configured: boolean;
  readonly configVersion: number;
  readonly workspaceCount: number;
  readonly tunnel: {
    readonly enabled: boolean;
    readonly tunnelId: string;
    readonly runtimeKeyConfigured: boolean;
    readonly proxy: string;
    readonly client: UiSetupTunnelClientStatus;
  };
  readonly agent: {
    readonly enabled: boolean;
    readonly available: boolean;
    readonly command?: string;
    readonly mode: UiAgentMode;
    readonly model: string;
  };
  readonly desktop: {
    readonly enabled: boolean;
    readonly available: boolean;
    readonly command?: string;
    readonly allowComposerDraftLink: boolean;
  };
}

export interface UiSetupApplyParams {
  readonly tunnel?: {
    readonly enabled: boolean;
    readonly tunnelId?: string;
    readonly runtimeKey?: string;
    readonly proxy?: string;
  };
  readonly workspace?: {
    readonly path: string;
    readonly name?: string;
    readonly preset?: UiWorkspacePreset;
  };
  readonly agent?: {
    readonly enabled: boolean;
    readonly mode?: UiAgentMode;
    readonly model?: string;
    readonly acknowledgeBuildMode?: boolean;
  };
  readonly desktop?: {
    readonly enabled: boolean;
    readonly allowComposerDraftLink?: boolean;
    readonly acknowledgeComposerDraftLink?: boolean;
  };
}

export interface UiSetupApplyResult {
  readonly applied: true;
}

export interface UiAgent {
  readonly id: string;
  readonly name: string;
  readonly mode: UiAgentMode;
  readonly enabled: boolean;
}

export interface UiApproval {
  readonly approvalId: string;
  readonly workspaceId: string;
  readonly operation: string;
  readonly target: string;
  readonly paramsHash: string;
  readonly riskSummary: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly status: UiApprovalStatus;
  readonly requestedBy?: string;
  readonly taskId?: string;
  readonly resolvedAt?: string;
  readonly usedAt?: string;
}

export interface UiTaskError {
  readonly code: string;
  readonly message: string;
}

export interface UiTaskSummary {
  readonly taskId: string;
  readonly taskType?: UiTaskType;
  readonly agentId: string;
  readonly workspaceId: string;
  readonly mode?: UiTaskMode;
  readonly status: UiTaskStatus;
  readonly createdAt: string;
  readonly queuedAt?: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly durationMs?: number;
  readonly outputTruncated: boolean;
  readonly toolsUsed: readonly string[];
  readonly cancelRequested: boolean;
  readonly error?: UiTaskError;
  readonly sessionId?: string;
  readonly commandId?: string;
  readonly exitCode?: number;
}

export interface UiTaskDetail extends UiTaskSummary {
  readonly output: string;
}

export interface UiTaskLogEntry {
  readonly sequence: number;
  readonly timestamp: string;
  readonly type: UiTaskLogType;
  readonly stream?: UiTaskLogStream;
  readonly text?: string;
  readonly tool?: string;
}

export interface UiTaskResult {
  readonly taskId: string;
  readonly status: UiTaskStatus;
  readonly output: string;
  readonly outputTruncated: boolean;
  readonly toolsUsed: readonly string[];
  readonly durationMs?: number;
  readonly error?: UiTaskError;
  readonly exitCode?: number;
}

export interface UiSession {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly agentId: string;
  readonly title: string;
  readonly mode: UiAgentMode;
  readonly status: UiSessionStatus;
  readonly currentTaskId?: string;
  readonly lastTaskStatus?: UiTaskStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UiSessionTask {
  readonly taskId: string;
  readonly taskType?: UiTaskType;
  readonly agentId?: string;
  readonly workspaceId: string;
  readonly sessionId?: string;
  readonly mode?: UiAgentMode;
  readonly status: UiTaskStatus;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly output?: string;
  readonly outputTruncated?: boolean;
  readonly toolsUsed?: readonly string[];
  readonly error?: UiTaskError;
}

export interface UiSessionInfo extends UiSession {
  readonly currentTask?: UiSessionTask;
  readonly taskCount: number;
}

export interface UiSessionMessage {
  readonly taskId: string;
  readonly status: UiTaskStatus;
  readonly createdAt: string;
  readonly output: string;
  readonly outputTruncated: boolean;
  readonly toolsUsed: string[];
  readonly error?: UiTaskError;
}

export interface UiHealthData {
  readonly apiVersion: number;
  readonly health: {
    readonly status: "ok";
    readonly name: string;
    readonly version: string;
    readonly uptimeSeconds: number;
    readonly transport: string;
    readonly protocol: {
      readonly modern: string;
      readonly legacy: string;
    };
    readonly tunnel: {
      readonly enabled: boolean;
      readonly state: string;
      readonly detail?: string;
    };
    readonly runtime: {
      readonly node: string;
      readonly bun?: string;
      readonly platform: string;
      readonly arch: string;
    };
    readonly capabilities: readonly string[];
    readonly desktopHandoff?: {
      readonly configured?: boolean;
      readonly available?: boolean;
      readonly serverConnected?: boolean;
      readonly stale?: boolean;
      readonly errorCode?: string;
      readonly warnings?: readonly string[];
      readonly checkedAt?: string;
    };
  };
}

export interface UiApprovalsPage {
  readonly enabled: boolean;
  readonly approvals: UiApproval[];
  readonly total: number;
  readonly truncated: boolean;
}

export interface UiTasksPage {
  readonly tasks: UiTaskSummary[];
  readonly nextCursor?: string;
}

export interface UiTaskLogsPage {
  readonly taskId: string;
  readonly entries: UiTaskLogEntry[];
  readonly nextCursor?: number;
}

export interface UiSessionsPage {
  readonly enabled: boolean;
  readonly sessions: UiSession[];
}

export interface UiSessionInfoPage {
  readonly enabled: boolean;
  readonly session?: UiSessionInfo;
}

export interface UiSessionMessagesPage {
  readonly enabled: boolean;
  readonly messages: UiSessionMessage[];
  readonly nextCursor?: string;
}

export interface UiRpcSuccess {
  readonly ok: true;
  readonly data: unknown;
}

export interface UiRpcFailure {
  readonly ok: false;
  readonly error: {
    readonly code: string;
    readonly message: string;
  };
}

export type UiRpcResponse = UiRpcSuccess | UiRpcFailure;

/**
 * Client-facing operation map. Server code uses the same strings; keep this
 * list authoritative when adding an operation.
 */
export interface UiRpcMap {
  "ui.health": { params: undefined; result: UiHealthData };
  "workspaces.list": { params: undefined; result: { workspaces: UiWorkspace[] } };
  "workspaces.presets": { params: undefined; result: { presets: UiWorkspacePresetInfo[] } };
  "workspaces.adminList": { params: undefined; result: UiWorkspaceAdminPage };
  "workspaces.get": { params: { workspaceId: string }; result: UiWorkspaceAdmin };
  "workspaces.create": {
    params: {
      path: string;
      id?: string;
      name?: string;
      preset?: UiWorkspacePreset;
      permissions?: UiWorkspacePermissions;
    };
    result: UiWorkspaceMutation;
  };
  "workspaces.update": {
    params: {
      workspaceId: string;
      name?: string | null;
      path?: string;
      preset?: UiWorkspacePreset;
      permissions?: UiWorkspacePermissions;
    };
    result: UiWorkspaceMutation;
  };
  "workspaces.delete": { params: { workspaceId: string }; result: UiWorkspaceMutation };
  "workspaces.reload": { params: undefined; result: UiWorkspaceAdminPage };
  "setup.status": { params: undefined; result: UiSetupStatus };
  "setup.apply": { params: UiSetupApplyParams; result: UiSetupApplyResult };
  "agents.list": { params: undefined; result: { agents: UiAgent[] } };
  "approvals.list": {
    params: { status?: UiApprovalStatus; limit?: number };
    result: UiApprovalsPage;
  };
  "approvals.get": { params: { approvalId: string }; result: UiApproval };
  "approvals.approve": { params: { approvalId: string }; result: UiApproval };
  "approvals.deny": { params: { approvalId: string }; result: UiApproval };
  "tasks.list": {
    params: {
      workspaceId?: string;
      status?: UiTaskStatus;
      taskType?: UiTaskType;
      limit?: number;
      cursor?: string;
    };
    result: UiTasksPage;
  };
  "tasks.get": { params: { taskId: string }; result: UiTaskDetail };
  "tasks.logs": {
    params: { taskId: string; afterSeq?: number; limit?: number };
    result: UiTaskLogsPage;
  };
  "tasks.result": { params: { taskId: string }; result: UiTaskResult };
  "sessions.list": { params: { workspaceId?: string }; result: UiSessionsPage };
  "sessions.get": { params: { sessionId: string }; result: UiSessionInfoPage };
  "sessions.messages": {
    params: { sessionId: string; limit?: number; cursor?: string };
    result: UiSessionMessagesPage;
  };
}

export type UiRpcOp = keyof UiRpcMap;

export const UI_RPC_OPS = [
  "ui.health",
  "workspaces.list",
  "workspaces.presets",
  "workspaces.adminList",
  "workspaces.get",
  "workspaces.create",
  "workspaces.update",
  "workspaces.delete",
  "workspaces.reload",
  "setup.status",
  "setup.apply",
  "agents.list",
  "approvals.list",
  "approvals.get",
  "approvals.approve",
  "approvals.deny",
  "tasks.list",
  "tasks.get",
  "tasks.logs",
  "tasks.result",
  "sessions.list",
  "sessions.get",
  "sessions.messages",
] as const satisfies readonly UiRpcOp[];
