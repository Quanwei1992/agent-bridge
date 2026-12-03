import type { TaskError, TaskMode, TaskSnapshot, TaskStatus } from "../tasks/store-types.js";

export { TASK_ID_PATTERN } from "../tasks/store-types.js";

/** Agent adapters are local integrations; remote clients only see safe IDs. */
export type AgentMode = TaskMode;

/** Phase 1 name kept as an alias of the shared task status union. */
export type AgentTaskStatus = TaskStatus;

export const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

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
  /** Native agent session id for a managed Bridge session; never persisted/logged. */
  readonly nativeSessionId?: string;
  /** Optional native session title for a managed Bridge session. */
  readonly title?: string;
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

/** Compatibility alias for the shared task error shape. */
export type AgentTaskError = TaskError;

/**
 * MCP-facing task snapshot. It deliberately excludes the prompt and the
 * absolute workspace path; partial output is bounded by the adapter.
 */
export type AgentTaskSnapshot = TaskSnapshot;
