import { randomUUID } from "node:crypto";
import type { ApprovalService } from "../approval/service.js";
import { permissionFor } from "../core/workspace/permissions.js";
import type { WorkspaceManager } from "../core/workspace/workspace-manager.js";
import { BridgeError, errorKind } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import type { AgentRegistry } from "./registry.js";
import type {
  AgentAdapter,
  AgentMode,
  AgentRunEvent,
  AgentTaskError,
  AgentTaskSnapshot,
  AgentTaskStatus,
} from "./types.js";

const DEFAULT_MAX_TASKS = 100;
const DEFAULT_RETENTION_MS = 60 * 60 * 1000;
const SHUTDOWN_WAIT_MS = 5_000;

interface TaskRecord {
  readonly taskId: string;
  readonly agentId: string;
  readonly workspaceId: string;
  readonly mode: AgentMode;
  readonly createdAt: string;
  readonly controller: AbortController;
  status: AgentTaskStatus;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  output: string;
  outputTruncated: boolean;
  toolsUsed: string[];
  cancelRequested: boolean;
  error?: AgentTaskError;
  prompt: string;
  promise?: Promise<void>;
}

export interface TaskManagerOptions {
  readonly workspaceManager: WorkspaceManager;
  readonly registry: AgentRegistry;
  readonly logger?: Logger;
  readonly maxConcurrent: number;
  readonly maxOutputBytes: number;
  readonly approvalService?: ApprovalService;
  readonly approvalsEnabled?: boolean;
  readonly maxTasks?: number;
  readonly retentionMs?: number;
  readonly now?: () => number;
}

function capUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes <= maxBytes) return { text: value, truncated: false };
  return {
    text: Buffer.from(value, "utf8").subarray(0, maxBytes).toString("utf8"),
    truncated: true,
  };
}

function sanitizeTaskError(message: string): string {
  const trimmed = message.trim();
  if (trimmed.length === 0) return "Agent task failed.";
  if (/[A-Za-z]:[\\/]/.test(trimmed) || /\\\\/.test(trimmed) || /(^|[\s"'(=])\//.test(trimmed)) {
    return "Agent task failed.";
  }
  return trimmed.length > 500 ? `${trimmed.slice(0, 500)}...` : trimmed;
}

function safeToolNames(names: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (result.length >= 50) break;
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(name) || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

/**
 * In-memory Phase 2 task manager.
 *
 * Tasks are intentionally not persisted: a server restart loses task history.
 * Prompt text stays in memory only until execution starts and is never included
 * in a status response.
 */
export class TaskManager {
  private readonly workspaceManager: WorkspaceManager;
  private readonly registry: AgentRegistry;
  private readonly logger?: Logger;
  private readonly maxConcurrent: number;
  private readonly maxOutputBytes: number;
  private readonly approvalService?: ApprovalService;
  private readonly approvalsEnabled: boolean;
  private readonly maxTasks: number;
  private readonly retentionMs: number;
  private readonly now: () => number;
  private readonly tasks = new Map<string, TaskRecord>();
  private running = 0;
  private closed = false;
  private shutdownPromise?: Promise<void>;

  constructor(options: TaskManagerOptions) {
    this.workspaceManager = options.workspaceManager;
    this.registry = options.registry;
    this.logger = options.logger;
    this.maxConcurrent = options.maxConcurrent;
    this.maxOutputBytes = options.maxOutputBytes;
    this.approvalService = options.approvalService;
    this.approvalsEnabled = options.approvalsEnabled ?? false;
    this.maxTasks = options.maxTasks ?? DEFAULT_MAX_TASKS;
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.now = options.now ?? (() => Date.now());
  }

  async submit(input: {
    readonly workspaceId: string;
    readonly agentId: string;
    readonly prompt: string;
    readonly mode?: AgentMode;
    readonly approvalId?: string;
  }): Promise<AgentTaskSnapshot> {
    if (this.closed) {
      throw new BridgeError("The bridge is shutting down.", { code: "AGENT_SHUTDOWN" });
    }

    const workspace = await this.workspaceManager.require(input.workspaceId);
    const { adapter, descriptor } = this.registry.get(input.agentId);
    const mode = input.mode ?? descriptor.mode;
    const policy = permissionFor(workspace, "agent", mode);

    if (policy === "deny") {
      throw new BridgeError(`Workspace "${workspace.id}" denies agent.${mode}.`, {
        code: "PERMISSION_DENIED",
      });
    }
    if (policy === "approval") {
      await this.requireAgentApproval({
        workspaceId: workspace.id,
        agentId: adapter.id,
        mode,
        prompt: input.prompt,
        ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
      });
    }

    if (this.running >= this.maxConcurrent) {
      throw new BridgeError("The agent is busy; retry after a running task completes.", {
        code: "AGENT_BUSY",
      });
    }

    this.prune();
    if (this.tasks.size >= this.maxTasks) {
      const removable = [...this.tasks.values()].find((task) => task.status !== "running");
      if (removable === undefined) {
        throw new BridgeError("The task limit has been reached.", { code: "AGENT_BUSY" });
      }
      this.tasks.delete(removable.taskId);
    }

    const record: TaskRecord = {
      taskId: `task_${randomUUID()}`,
      agentId: adapter.id,
      workspaceId: workspace.id,
      mode,
      createdAt: new Date(this.now()).toISOString(),
      controller: new AbortController(),
      status: "running",
      output: "",
      outputTruncated: false,
      toolsUsed: [],
      cancelRequested: false,
      prompt: input.prompt,
    };

    this.tasks.set(record.taskId, record);
    this.running += 1;
    this.logger?.info("agent task submitted", {
      taskId: record.taskId,
      workspaceId: record.workspaceId,
      agentId: record.agentId,
      promptChars: input.prompt.length,
    });

    record.promise = this.run(record, adapter, workspace.root, mode);
    return this.snapshot(record);
  }

  status(taskId: string): AgentTaskSnapshot {
    this.prune();
    return this.snapshot(this.requireTask(taskId));
  }

  cancel(taskId: string): AgentTaskSnapshot {
    const record = this.requireTask(taskId);
    if (record.status === "running" && !record.cancelRequested) {
      record.cancelRequested = true;
      record.controller.abort();
      this.logger?.info("agent task cancellation requested", { taskId });
    }
    return this.snapshot(record);
  }

  list(): AgentTaskSnapshot[] {
    this.prune();
    return [...this.tasks.values()]
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map((record) => this.snapshot(record));
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise !== undefined) return this.shutdownPromise;

    this.closed = true;
    const pending: Promise<void>[] = [];
    for (const record of this.tasks.values()) {
      if (record.status !== "running") continue;
      record.cancelRequested = true;
      record.controller.abort();
      if (record.promise !== undefined) pending.push(record.promise);
    }

    this.shutdownPromise = (async () => {
      if (pending.length === 0) return;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, SHUTDOWN_WAIT_MS);
          timer.unref();
        }),
      ]);
    })();

    return this.shutdownPromise;
  }

  private async run(
    record: TaskRecord,
    adapter: AgentAdapter,
    workspaceRoot: string,
    mode: AgentMode,
  ): Promise<void> {
    record.startedAt = new Date(this.now()).toISOString();

    try {
      const result = await adapter.run({
        workspaceId: record.workspaceId,
        workspaceRoot,
        prompt: record.prompt,
        mode,
        signal: record.controller.signal,
        onEvent: (event) => this.onEvent(record, event),
      });

      const capped = capUtf8(result.text, this.maxOutputBytes);
      record.output = capped.text;
      record.outputTruncated = capped.truncated;
      record.toolsUsed = safeToolNames(result.toolsUsed);
      record.durationMs = result.durationMs;
      record.status = "succeeded";
      this.logger?.info("agent task completed", {
        taskId: record.taskId,
        status: record.status,
        durationMs: record.durationMs,
        outputBytes: Buffer.byteLength(record.output, "utf8"),
        tools: record.toolsUsed.length,
      });
    } catch (error) {
      if (error instanceof BridgeError && error.code === "AGENT_CANCELLED") {
        record.status = "cancelled";
        this.logger?.info("agent task cancelled", { taskId: record.taskId });
      } else if (error instanceof BridgeError) {
        record.status = "failed";
        record.error = {
          code: error.code,
          message: sanitizeTaskError(error.message),
        };
        this.logger?.warn("agent task failed", {
          taskId: record.taskId,
          code: error.code,
        });
      } else {
        record.status = "failed";
        record.error = { code: "AGENT_FAILED", message: "Agent task failed." };
        this.logger?.error("agent task failed unexpectedly", {
          taskId: record.taskId,
          error: errorKind(error),
        });
      }
    } finally {
      record.finishedAt = new Date(this.now()).toISOString();
      record.prompt = "";
      this.running -= 1;
    }
  }

  /**
   * Creates a pending local approval bound to the exact workspace/agent/mode/
   * prompt hash, or consumes an already approved one. The prompt itself is
   * never stored in the approval record.
   */
  private async requireAgentApproval(input: {
    workspaceId: string;
    agentId: string;
    mode: AgentMode;
    prompt: string;
    approvalId?: string;
  }): Promise<void> {
    const approvals = this.approvalService;
    if (approvals === undefined || !this.approvalsEnabled) {
      throw new BridgeError(
        `Workspace "${input.workspaceId}" requires approval for agent.${input.mode}, but local approvals are unavailable.`,
        { code: "APPROVAL_REQUIRED" },
      );
    }

    const paramsHash = approvals.hashParams({
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      mode: input.mode,
      prompt: input.prompt,
    });

    if (input.approvalId === undefined) {
      const request = await approvals.createRequest({
        workspaceId: input.workspaceId,
        operation: `agent.${input.mode}`,
        target: input.workspaceId,
        paramsHash,
        riskSummary:
          input.mode === "build"
            ? "Run OpenCode in build mode, which can write files and execute shell commands."
            : "Run the local agent in plan mode.",
      });
      throw new BridgeError(
        `Workspace "${input.workspaceId}" requires approval for agent.${input.mode}.`,
        {
          code: "APPROVAL_REQUIRED",
          details: { approvalId: request.approvalId, paramsHash },
        },
      );
    }

    await approvals.consume(input.approvalId, paramsHash);
  }

  private onEvent(record: TaskRecord, event: AgentRunEvent): void {
    if (event.type === "tool") {
      if (record.toolsUsed.length < 50 && !record.toolsUsed.includes(event.name)) {
        record.toolsUsed.push(event.name);
      }
      return;
    }

    if (record.outputTruncated) return;
    const next = record.output + event.text;
    if (Buffer.byteLength(next, "utf8") > this.maxOutputBytes) {
      record.outputTruncated = true;
      return;
    }
    record.output = next;
  }

  private requireTask(taskId: string): TaskRecord {
    const record = this.tasks.get(taskId);
    if (record === undefined) {
      throw new BridgeError(`Task "${taskId}" was not found.`, { code: "TASK_NOT_FOUND" });
    }
    return record;
  }

  private prune(): void {
    const cutoff = this.now() - this.retentionMs;
    for (const [taskId, record] of this.tasks) {
      if (record.status === "running") continue;
      const finished = record.finishedAt === undefined ? 0 : Date.parse(record.finishedAt);
      if (Number.isFinite(finished) && finished < cutoff) this.tasks.delete(taskId);
    }
  }

  private snapshot(record: TaskRecord): AgentTaskSnapshot {
    return {
      taskId: record.taskId,
      agentId: record.agentId,
      workspaceId: record.workspaceId,
      mode: record.mode,
      status: record.status,
      createdAt: record.createdAt,
      ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }),
      ...(record.finishedAt === undefined ? {} : { finishedAt: record.finishedAt }),
      ...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
      output: record.output,
      outputTruncated: record.outputTruncated,
      toolsUsed: [...record.toolsUsed],
      cancelRequested: record.cancelRequested,
      ...(record.error === undefined ? {} : { error: record.error }),
    };
  }
}
