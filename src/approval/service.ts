import { randomUUID } from "node:crypto";
import { join, posix, win32 } from "node:path";
import {
  DEFAULT_APPROVAL_TTL_SECONDS,
  MAX_APPROVAL_TTL_SECONDS,
  MIN_APPROVAL_TTL_SECONDS,
} from "../config/schema.js";
import { BridgeError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { hashParams as hashApprovalParams } from "./hash.js";
import { ApprovalStore } from "./store.js";
import {
  APPROVAL_HASH_PATTERN,
  APPROVAL_WORKSPACE_ID_PATTERN,
  type ApprovalRequest,
  type ApprovalStatus,
  type CreateApprovalRequestInput,
} from "./types.js";

export interface ApprovalServiceOptions {
  /** Agent Bridge data directory; records are stored in `<dataDir>/approvals`. */
  readonly dataDir: string;
  readonly ttlSeconds?: number;
  readonly now?: () => Date;
  readonly logger?: Logger;
}

const OPERATION_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function invalid(message: string): BridgeError {
  return new BridgeError(message, { code: "INVALID_ARGUMENT" });
}

function notFound(): BridgeError {
  return new BridgeError("Approval request was not found.", { code: "APPROVAL_NOT_FOUND" });
}

function expired(): BridgeError {
  return new BridgeError("Approval request has expired.", { code: "APPROVAL_EXPIRED" });
}

function denied(): BridgeError {
  return new BridgeError("Approval request was denied.", { code: "APPROVAL_DENIED" });
}

function notApproved(): BridgeError {
  return new BridgeError("Approval request has not been approved.", {
    code: "APPROVAL_DENIED",
  });
}

function alreadyUsed(): BridgeError {
  return new BridgeError("Approval request has already been used.", {
    code: "APPROVAL_ALREADY_USED",
  });
}

function hashMismatch(): BridgeError {
  return new BridgeError("Approval params do not match the approved request.", {
    code: "APPROVAL_HASH_MISMATCH",
  });
}

function isAbsoluteLike(value: string): boolean {
  return posix.isAbsolute(value) || win32.isAbsolute(value) || /^[A-Za-z]:/.test(value);
}

function hasParentSegment(value: string): boolean {
  return value.split(/[\\/]+/).some((segment) => segment === "..");
}

function validateTtl(value: number): number {
  if (
    !Number.isInteger(value) ||
    value < MIN_APPROVAL_TTL_SECONDS ||
    value > MAX_APPROVAL_TTL_SECONDS
  ) {
    throw invalid(
      `Approval ttlSeconds must be an integer between ${MIN_APPROVAL_TTL_SECONDS} and ${MAX_APPROVAL_TTL_SECONDS}.`,
    );
  }
  return value;
}

function validateWorkspaceId(value: string): string {
  const trimmed = value.trim();
  if (!APPROVAL_WORKSPACE_ID_PATTERN.test(trimmed)) {
    throw invalid("Approval workspaceId is invalid.");
  }
  return trimmed;
}

function validateOperation(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 100 || !OPERATION_PATTERN.test(trimmed)) {
    throw invalid("Approval operation is invalid.");
  }
  return trimmed;
}

function validateTarget(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 4_096 ||
    hasControlCharacters(trimmed) ||
    trimmed.startsWith("~") ||
    isAbsoluteLike(trimmed) ||
    hasParentSegment(trimmed)
  ) {
    throw invalid("Approval target must be a workspace-relative path or operation summary.");
  }
  return trimmed;
}

function validateSummary(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 500 || hasControlCharacters(trimmed)) {
    throw invalid("Approval riskSummary is invalid.");
  }
  return trimmed;
}

function validateOptionalLabel(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 200 || hasControlCharacters(trimmed)) {
    throw invalid(`Approval ${field} is invalid.`);
  }
  return trimmed;
}

function isExpiredAt(request: ApprovalRequest, nowMs: number): boolean {
  return Date.parse(request.expiresAt) <= nowMs;
}

/**
 * Local, file-backed one-shot approvals.
 *
 * Read paths expire stale requests; mutations are serialized in-process so a
 * request can be approved and consumed at most once. Record writes are atomic
 * and only ever target `<dataDir>/approvals/<approvalId>.json`.
 */
export class ApprovalService {
  readonly dataDir: string;
  readonly ttlSeconds: number;
  private readonly now: () => Date;
  private readonly logger?: Logger;
  private readonly store: ApprovalStore;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: ApprovalServiceOptions) {
    if (options.dataDir.trim().length === 0) {
      throw invalid("Approval data directory must not be empty.");
    }

    this.dataDir = options.dataDir;
    this.ttlSeconds = validateTtl(options.ttlSeconds ?? DEFAULT_APPROVAL_TTL_SECONDS);
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger;
    this.store = new ApprovalStore({
      directory: join(options.dataDir, "approvals"),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    });
  }

  private enqueue<T>(operation: () => T): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private nowDate(): Date {
    const value = this.now();
    if (!Number.isFinite(value.getTime())) {
      throw invalid("Approval clock returned an invalid date.");
    }
    return value;
  }

  private nowIso(): string {
    return this.nowDate().toISOString();
  }

  private readCurrent(id: string): ApprovalRequest {
    const request = this.store.read(id);
    if (request === undefined) throw notFound();
    return this.expireIfNeeded(request);
  }

  private expireIfNeeded(request: ApprovalRequest): ApprovalRequest {
    if (request.status !== "pending" && request.status !== "approved") return request;
    if (!isExpiredAt(request, this.nowDate().getTime())) return request;

    const updated: ApprovalRequest = {
      ...request,
      status: "expired",
      ...(request.resolvedAt === undefined ? { resolvedAt: this.nowIso() } : {}),
    };
    this.store.write(updated);
    return updated;
  }

  private expirePendingRecords(): number {
    const nowMs = this.nowDate().getTime();
    let count = 0;

    for (const request of this.store.list()) {
      if (request.status !== "pending" && request.status !== "approved") continue;
      if (!isExpiredAt(request, nowMs)) continue;

      this.store.write({
        ...request,
        status: "expired",
        ...(request.resolvedAt === undefined ? { resolvedAt: new Date(nowMs).toISOString() } : {}),
      });
      count += 1;
    }

    return count;
  }

  /** Stable JSON SHA-256 used to bind an approval to its operation params. */
  hashParams(value: unknown): string {
    return hashApprovalParams(value);
  }

  createRequest(input: CreateApprovalRequestInput): Promise<ApprovalRequest> {
    return this.enqueue(() => {
      const now = this.nowDate();
      const ttlSeconds = validateTtl(input.ttlSeconds ?? this.ttlSeconds);
      const workspaceId = validateWorkspaceId(input.workspaceId);
      const operation = validateOperation(input.operation);
      const target = validateTarget(input.target);
      const riskSummary = validateSummary(input.riskSummary);
      const requestedBy = validateOptionalLabel(input.requestedBy, "requestedBy");
      const taskId = validateOptionalLabel(input.taskId, "taskId");

      let paramsHash: string;
      if (input.paramsHash !== undefined) {
        if (!APPROVAL_HASH_PATTERN.test(input.paramsHash)) {
          throw invalid("Approval paramsHash must be 64 lowercase hex characters.");
        }
        paramsHash = input.paramsHash;
      } else {
        paramsHash = hashApprovalParams(input.params ?? {});
      }

      const request: ApprovalRequest = {
        approvalId: `apr_${randomUUID()}`,
        workspaceId,
        operation,
        target,
        paramsHash,
        riskSummary,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
        status: "pending",
        ...(requestedBy === undefined ? {} : { requestedBy }),
        ...(taskId === undefined ? {} : { taskId }),
      };

      this.store.write(request);
      this.logger?.info("approval request created", {
        workspaceId: request.workspaceId,
        operation: request.operation,
      });
      return request;
    });
  }

  get(id: string): Promise<ApprovalRequest> {
    return this.enqueue(() => this.readCurrent(id));
  }

  list(status?: ApprovalStatus): Promise<ApprovalRequest[]> {
    return this.enqueue(() => {
      this.expirePendingRecords();
      const requests =
        status === undefined
          ? this.store.list()
          : this.store.list().filter((request) => request.status === status);

      return requests.sort(
        (left, right) =>
          right.createdAt.localeCompare(left.createdAt) ||
          right.approvalId.localeCompare(left.approvalId),
      );
    });
  }

  /** Marks pending and approved requests whose TTL elapsed as expired. */
  expirePending(): number {
    return this.expirePendingRecords();
  }

  approve(id: string): Promise<ApprovalRequest> {
    return this.enqueue(() => {
      const request = this.readCurrent(id);

      if (request.status === "used") throw alreadyUsed();
      if (request.status === "denied") throw denied();
      if (request.status === "expired") throw expired();
      if (request.status === "approved") return request;

      const updated: ApprovalRequest = {
        ...request,
        status: "approved",
        resolvedAt: this.nowIso(),
      };
      this.store.write(updated);
      this.logger?.info("approval request approved", {
        workspaceId: updated.workspaceId,
        operation: updated.operation,
      });
      return updated;
    });
  }

  deny(id: string): Promise<ApprovalRequest> {
    return this.enqueue(() => {
      const request = this.readCurrent(id);

      if (request.status === "used") throw alreadyUsed();
      if (request.status === "expired") throw expired();
      if (request.status === "denied") return request;

      const updated: ApprovalRequest = {
        ...request,
        status: "denied",
        resolvedAt: this.nowIso(),
      };
      this.store.write(updated);
      this.logger?.info("approval request denied", {
        workspaceId: updated.workspaceId,
        operation: updated.operation,
      });
      return updated;
    });
  }

  /** Marks an approved request used after verifying its params hash. */
  consume(id: string, paramsHash: string): Promise<ApprovalRequest> {
    return this.enqueue(() => {
      const request = this.readCurrent(id);

      if (request.status === "used") throw alreadyUsed();
      if (request.status === "denied") throw denied();
      if (request.status === "expired") throw expired();
      if (request.status === "pending") throw notApproved();
      if (!APPROVAL_HASH_PATTERN.test(paramsHash) || paramsHash !== request.paramsHash) {
        throw hashMismatch();
      }

      const updated: ApprovalRequest = {
        ...request,
        status: "used",
        usedAt: this.nowIso(),
      };
      this.store.write(updated);
      this.logger?.info("approval request consumed", {
        workspaceId: updated.workspaceId,
        operation: updated.operation,
      });
      return updated;
    });
  }
}
