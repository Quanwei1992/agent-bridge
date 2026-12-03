/** Agent adapters are local integrations; remote clients only see safe IDs. */
export type AgentMode = "plan" | "build";

export type AgentTaskStatus = "running" | "succeeded" | "failed" | "cancelled";

export const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const TASK_ID_PATTERN = /^task_[0-9a-f-]{36}$/;

export interface AgentDescriptor {
  readonly id: string;
  readonly name: string;
  readonly mode: AgentMode;
  readonly enabled: boolean;
}

export type AgentRunEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "tool"; readonly name: string };

export interface AgentRunRequest {
  readonly workspaceId: string;
  /** Absolute canonical workspace root. Never exposed through MCP. */
  readonly workspaceRoot: string;
  readonly prompt: string;
  /** Per-run mode; defaults to the adapter's configured mode. */
  readonly mode?: AgentMode;
  readonly signal: AbortSignal;
  readonly onEvent?: (event: AgentRunEvent) => void;
}

export interface AgentRunResult {
  readonly text: string;
  readonly toolsUsed: readonly string[];
  readonly durationMs: number;
}

export interface AgentAdapter {
  readonly id: string;
  readonly name: string;
  readonly mode: AgentMode;
  run(request: AgentRunRequest): Promise<AgentRunResult>;
}

export interface AgentTaskError {
  readonly code: string;
  readonly message: string;
}

/**
 * MCP-facing task snapshot. It deliberately excludes the prompt and the
 * absolute workspace path; partial output is bounded by the adapter.
 */
export interface AgentTaskSnapshot {
  readonly taskId: string;
  readonly agentId: string;
  readonly workspaceId: string;
  /** Effective agent mode for this task, when known. */
  readonly mode?: AgentMode;
  readonly status: AgentTaskStatus;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly durationMs?: number;
  readonly output: string;
  readonly outputTruncated: boolean;
  readonly toolsUsed: readonly string[];
  readonly cancelRequested: boolean;
  readonly error?: AgentTaskError;
}
