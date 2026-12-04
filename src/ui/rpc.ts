import type { IncomingMessage, ServerResponse } from "node:http";
import { APPROVAL_ID_PATTERN, type ApprovalStatus } from "../approval/types.js";
import {
  permissionsForPreset,
  WORKSPACE_PRESET_NAMES,
  type WorkspacePreset,
} from "../cli/presets.js";
import type { WorkspacePermissionsConfig } from "../config/schema.js";
import type { BridgeServices } from "../mcp/services.js";
import type { SetupApplyInput } from "../services/setup/setup-admin.js";
import {
  MAX_SESSION_MESSAGE_LIMIT,
  SESSION_ID_PATTERN,
  SESSION_WORKSPACE_ID_PATTERN,
} from "../sessions/types.js";
import { BridgeError, errorKind } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import {
  DEFAULT_TASK_LOG_LIMIT,
  MAX_TASK_LOG_LIMIT,
  TASK_ID_PATTERN,
  TASK_STATUSES,
  TASK_TYPES,
} from "../tasks/store-types.js";
import {
  UI_API_VERSION,
  UI_RPC_OPS,
  UI_TOKEN_HEADER,
  type UiApprovalStatus,
  type UiRpcOp,
  type UiTaskStatus,
  type UiTaskType,
} from "./contracts.js";
import { readJsonBody, sendJson } from "./http.js";
import { uiTokenMatches } from "./token.js";

const APPROVAL_STATUSES: readonly UiApprovalStatus[] = [
  "pending",
  "approved",
  "denied",
  "expired",
  "used",
];

const DEFAULT_APPROVAL_LIMIT = 100;
const MAX_APPROVAL_LIMIT = 500;

const STATUS_BY_CODE: Readonly<Record<string, number>> = {
  INVALID_ARGUMENT: 400,
  UI_INVALID_JSON: 400,
  UI_UNSUPPORTED_MEDIA_TYPE: 415,
  UI_BODY_TOO_LARGE: 413,
  APPROVAL_NOT_FOUND: 404,
  TASK_NOT_FOUND: 404,
  SESSION_NOT_FOUND: 404,
  WORKSPACE_NOT_FOUND: 404,
  APPROVAL_EXPIRED: 409,
  APPROVAL_DENIED: 409,
  APPROVAL_ALREADY_USED: 409,
  APPROVALS_DISABLED: 409,
  APPROVAL_DISABLED: 409,
  SESSION_BUSY: 409,
  SESSION_CLOSED: 409,
  SESSION_RECOVERY_FAILED: 409,
  AGENT_DISABLED: 409,
  PERMISSION_DENIED: 403,
  TASK_CURSOR_INVALID: 400,
  INVALID_CURSOR: 400,
  APPROVAL_HASH_MISMATCH: 409,
  APPROVAL_CORRUPT: 500,
  APPROVAL_STORE_ERROR: 500,
  TASK_STORE_CORRUPT: 500,
  TASK_STORE_ERROR: 500,
  WORKSPACE_EXISTS: 409,
  WORKSPACE_BUSY: 409,
  WORKSPACE_CONFIG_UNAVAILABLE: 500,
  WORKSPACE_CONFIG_WRITE_FAILED: 500,
  WORKSPACE_CREATE_FAILED: 500,
  WORKSPACE_UPDATE_FAILED: 500,
  WORKSPACE_DELETE_FAILED: 500,
  INVALID_PATH: 400,
  BRIDGE_BUSY: 409,
  CONFIG_APPLY_UNAVAILABLE: 409,
  SETUP_APPLY_FAILED: 409,
  SETUP_AGENT_NOT_FOUND: 409,
  SETUP_BUILD_ACK_REQUIRED: 400,
  SETUP_DRAFT_LINK_ACK_REQUIRED: 400,
};

function invalid(message: string): BridgeError {
  return new BridgeError(message, { code: "INVALID_ARGUMENT" });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function paramsObject(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw invalid("UI parameters must be a JSON object.");
  return value;
}

function assertAllowedKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid("Unknown UI parameter.");
  }
}

function requiredString(value: unknown, field: string, pattern?: RegExp, max = 512): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw invalid(`UI parameter ${field} must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || (pattern !== undefined && !pattern.test(trimmed))) {
    throw invalid(`UI parameter ${field} is invalid.`);
  }
  return trimmed;
}

function optionalString(
  value: unknown,
  field: string,
  pattern?: RegExp,
  max = 512,
): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(value, field, pattern, max);
}

function optionalInteger(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw invalid(`UI parameter ${field} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value as number;
}

function isApprovalStatus(value: string): value is UiApprovalStatus {
  return (APPROVAL_STATUSES as readonly string[]).includes(value);
}

function isTaskStatus(value: string): value is UiTaskStatus {
  return (TASK_STATUSES as readonly string[]).includes(value);
}

function isTaskType(value: string): value is UiTaskType {
  return (TASK_TYPES as readonly string[]).includes(value);
}

function optionalApprovalStatus(value: unknown): UiApprovalStatus | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isApprovalStatus(value)) {
    throw invalid("UI parameter status is invalid.");
  }
  return value;
}

function optionalTaskStatus(value: unknown): UiTaskStatus | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isTaskStatus(value)) {
    throw invalid("UI parameter status is invalid.");
  }
  return value;
}

function optionalTaskType(value: unknown): UiTaskType | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isTaskType(value)) {
    throw invalid("UI parameter taskType is invalid.");
  }
  return value;
}

function approvalId(value: unknown): string {
  return requiredString(value, "approvalId", APPROVAL_ID_PATTERN, 64);
}

function taskId(value: unknown): string {
  return requiredString(value, "taskId", TASK_ID_PATTERN, 64);
}

function sessionId(value: unknown): string {
  return requiredString(value, "sessionId", SESSION_ID_PATTERN, 64);
}

function workspaceId(value: unknown): string {
  return requiredString(value, "workspaceId", SESSION_WORKSPACE_ID_PATTERN, 64);
}

function optionalPreset(value: unknown): WorkspacePreset | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(WORKSPACE_PRESET_NAMES as readonly string[]).includes(value)) {
    throw invalid("Workspace preset is invalid.");
  }
  return value as WorkspacePreset;
}

function optionalWorkspaceName(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" || value.length > 100) {
    throw invalid("Workspace name must be at most 100 characters.");
  }
  return value;
}

function workspacePermissions(value: unknown): WorkspacePermissionsConfig {
  if (!isRecord(value)) throw invalid("Workspace permissions must be an object.");
  return value as unknown as WorkspacePermissionsConfig;
}

async function dispatch(
  op: UiRpcOp,
  params: Record<string, unknown>,
  services: BridgeServices,
): Promise<unknown> {
  switch (op) {
    case "ui.health": {
      assertAllowedKeys(params, []);
      return { apiVersion: UI_API_VERSION, health: services.health.snapshot() };
    }

    case "workspaces.list": {
      assertAllowedKeys(params, []);
      const workspaces = await Promise.all(
        services.workspaceManager
          .list()
          .map((workspace) =>
            services.workspaceStatusService.status(workspace.id, { includeTasks: true }),
          ),
      );
      return { workspaces };
    }

    case "workspaces.presets": {
      assertAllowedKeys(params, []);
      return {
        presets: WORKSPACE_PRESET_NAMES.map((name) => ({
          name,
          permissions: permissionsForPreset(name),
        })),
      };
    }

    case "workspaces.adminList": {
      assertAllowedKeys(params, []);
      return services.workspaceAdminService.list();
    }

    case "workspaces.get": {
      assertAllowedKeys(params, ["workspaceId"]);
      return services.workspaceAdminService.get(workspaceId(params.workspaceId));
    }

    case "workspaces.create": {
      assertAllowedKeys(params, ["path", "id", "name", "preset", "permissions"]);
      const path = requiredString(params.path, "path", undefined, 4096);
      const id = optionalString(params.id, "id", SESSION_WORKSPACE_ID_PATTERN, 64);
      const name = optionalString(params.name, "name", undefined, 100);
      const preset = optionalPreset(params.preset);
      const permissions =
        params.permissions === undefined ? undefined : workspacePermissions(params.permissions);
      return services.workspaceAdminService.create({
        path,
        ...(id === undefined ? {} : { id }),
        ...(name === undefined ? {} : { name }),
        ...(preset === undefined ? {} : { preset }),
        ...(permissions === undefined ? {} : { permissions }),
      });
    }

    case "workspaces.update": {
      assertAllowedKeys(params, ["workspaceId", "name", "path", "preset", "permissions"]);
      const id = workspaceId(params.workspaceId);
      const name = optionalWorkspaceName(params.name);
      const path =
        params.path === undefined
          ? undefined
          : requiredString(params.path, "path", undefined, 4096);
      const preset = optionalPreset(params.preset);
      const permissions =
        params.permissions === undefined ? undefined : workspacePermissions(params.permissions);
      return services.workspaceAdminService.update({
        workspaceId: id,
        ...(name === undefined ? {} : { name }),
        ...(path === undefined ? {} : { path }),
        ...(preset === undefined ? {} : { preset }),
        ...(permissions === undefined ? {} : { permissions }),
      });
    }

    case "workspaces.delete": {
      assertAllowedKeys(params, ["workspaceId"]);
      return services.workspaceAdminService.delete(workspaceId(params.workspaceId));
    }

    case "workspaces.reload": {
      assertAllowedKeys(params, []);
      return services.workspaceAdminService.reload();
    }

    case "setup.status": {
      assertAllowedKeys(params, []);
      return services.setupAdminService.status();
    }

    case "setup.apply": {
      assertAllowedKeys(params, ["tunnel", "workspace", "agent", "desktop"]);
      for (const key of ["tunnel", "workspace", "agent", "desktop"] as const) {
        if (params[key] !== undefined && !isRecord(params[key])) {
          throw invalid("Setup section must be an object.");
        }
      }
      return services.setupAdminService.apply(params as unknown as SetupApplyInput);
    }

    case "agents.list": {
      assertAllowedKeys(params, []);
      return { agents: services.agentRegistry.list() };
    }

    case "approvals.list": {
      assertAllowedKeys(params, ["status", "limit"]);
      const status = optionalApprovalStatus(params.status);
      const limit =
        optionalInteger(params.limit, "limit", 1, MAX_APPROVAL_LIMIT) ?? DEFAULT_APPROVAL_LIMIT;
      const approvals = await services.approvalService.list(status as ApprovalStatus | undefined);
      return {
        enabled: services.approvalsEnabled,
        approvals: approvals.slice(0, limit),
        total: approvals.length,
        truncated: approvals.length > limit,
      };
    }

    case "approvals.get": {
      assertAllowedKeys(params, ["approvalId"]);
      return services.approvalService.get(approvalId(params.approvalId));
    }

    case "approvals.approve": {
      assertAllowedKeys(params, ["approvalId"]);
      if (!services.approvalsEnabled) {
        throw new BridgeError("Local approvals are disabled.", { code: "APPROVALS_DISABLED" });
      }
      return services.approvalService.approve(approvalId(params.approvalId));
    }

    case "approvals.deny": {
      assertAllowedKeys(params, ["approvalId"]);
      if (!services.approvalsEnabled) {
        throw new BridgeError("Local approvals are disabled.", { code: "APPROVALS_DISABLED" });
      }
      return services.approvalService.deny(approvalId(params.approvalId));
    }

    case "tasks.list": {
      assertAllowedKeys(params, ["workspaceId", "status", "taskType", "limit", "cursor"]);
      const workspaceId = optionalString(
        params.workspaceId,
        "workspaceId",
        SESSION_WORKSPACE_ID_PATTERN,
        64,
      );
      const status = optionalTaskStatus(params.status);
      const taskType = optionalTaskType(params.taskType);
      const limit = optionalInteger(params.limit, "limit", 1, 100);
      const cursor = optionalString(params.cursor, "cursor", undefined, 1024);
      const page = services.taskManager.listPage({
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(status === undefined ? {} : { status }),
        ...(taskType === undefined ? {} : { taskType }),
        ...(limit === undefined ? {} : { limit }),
        ...(cursor === undefined ? {} : { cursor }),
      });
      return {
        tasks: page.tasks.map(({ output: _output, ...summary }) => summary),
        ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      };
    }

    case "tasks.get": {
      assertAllowedKeys(params, ["taskId"]);
      return services.taskManager.status(taskId(params.taskId));
    }

    case "tasks.logs": {
      assertAllowedKeys(params, ["taskId", "afterSeq", "limit"]);
      const id = taskId(params.taskId);
      const afterSeq = optionalInteger(params.afterSeq, "afterSeq", 1, Number.MAX_SAFE_INTEGER);
      const limit =
        optionalInteger(params.limit, "limit", 1, MAX_TASK_LOG_LIMIT) ?? DEFAULT_TASK_LOG_LIMIT;
      const entries = services.taskManager.logs(id, {
        ...(afterSeq === undefined ? {} : { afterSeq }),
        limit,
      });
      const last = entries[entries.length - 1];
      return {
        taskId: id,
        entries,
        ...(entries.length === limit && last !== undefined ? { nextCursor: last.sequence } : {}),
      };
    }

    case "tasks.result": {
      assertAllowedKeys(params, ["taskId"]);
      return services.taskManager.result(taskId(params.taskId));
    }

    case "sessions.list": {
      assertAllowedKeys(params, ["workspaceId"]);
      const workspaceId = optionalString(
        params.workspaceId,
        "workspaceId",
        SESSION_WORKSPACE_ID_PATTERN,
        64,
      );
      if (services.sessionService === undefined) return { enabled: false, sessions: [] };
      const sessions = await services.sessionService.list({
        ...(workspaceId === undefined ? {} : { workspaceId }),
      });
      return { enabled: true, sessions };
    }

    case "sessions.get": {
      assertAllowedKeys(params, ["sessionId"]);
      const id = sessionId(params.sessionId);
      if (services.sessionService === undefined) return { enabled: false };
      return { enabled: true, session: await services.sessionService.info(id) };
    }

    case "sessions.messages": {
      assertAllowedKeys(params, ["sessionId", "limit", "cursor"]);
      const id = sessionId(params.sessionId);
      const limit = optionalInteger(params.limit, "limit", 1, MAX_SESSION_MESSAGE_LIMIT);
      const cursor = optionalString(params.cursor, "cursor", undefined, 1024);
      if (services.sessionService === undefined) {
        return { enabled: false, messages: [] };
      }
      const page = await services.sessionService.messages(id, {
        ...(limit === undefined ? {} : { limit }),
        ...(cursor === undefined ? {} : { cursor }),
      });
      return { enabled: true, ...page };
    }
  }
}

function isKnownOp(value: string): value is UiRpcOp {
  return (UI_RPC_OPS as readonly string[]).includes(value);
}

function httpStatusFor(error: unknown): number {
  if (error instanceof BridgeError) {
    return STATUS_BY_CODE[error.code] ?? 500;
  }
  return 500;
}

function logOp(op: string | undefined): string {
  return op !== undefined && isKnownOp(op) ? op : "unknown";
}

export interface UiRpcOptions {
  readonly services: BridgeServices;
  readonly token: string;
  readonly logger?: Logger;
}

/**
 * Handles the single local JSON RPC endpoint. Approval, task and session ids
 * stay in the request body so they never appear in URLs or access logs.
 */
export async function handleUiRpc(
  req: IncomingMessage,
  res: ServerResponse,
  options: UiRpcOptions,
): Promise<void> {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "Use POST." } });
    return;
  }

  const provided = req.headers[UI_TOKEN_HEADER.toLowerCase()];
  if (!uiTokenMatches(options.token, typeof provided === "string" ? provided : undefined)) {
    sendJson(res, 401, {
      ok: false,
      error: {
        code: "UI_UNAUTHORIZED",
        message: "UI token is missing or invalid. Reopen the URL printed by agent-bridge start.",
      },
    });
    return;
  }

  let op: string | undefined;
  try {
    const body = await readJsonBody(req);
    if (!isRecord(body)) throw invalid("UI request must be a JSON object.");
    for (const key of Object.keys(body)) {
      if (key !== "op" && key !== "params") throw invalid("Unknown UI request field.");
    }
    if (typeof body.op !== "string" || body.op.length === 0) {
      throw invalid("UI request op is required.");
    }
    op = body.op;
    if (!isKnownOp(op)) throw invalid("Unknown UI operation.");
    const params = paramsObject(body.params);
    const data = await dispatch(op, params, options.services);
    sendJson(res, 200, { ok: true, data });
  } catch (error) {
    const status = httpStatusFor(error);
    const code = error instanceof BridgeError ? error.code : "INTERNAL_ERROR";
    const message = error instanceof BridgeError ? error.message : "Internal UI request error.";
    options.logger?.warn("ui rpc failed", {
      op: logOp(op),
      status,
      code,
      ...(error instanceof BridgeError ? {} : { error: errorKind(error) }),
    });
    sendJson(res, status, { ok: false, error: { code, message } });
  }
}
