import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeServices } from "../services.js";
import {
  agentListOutputSchema,
  agentRunInputSchema,
  agentTaskCancelInputSchema,
  agentTaskSnapshotSchema,
  agentTaskStatusInputSchema,
  TOOL_ANNOTATIONS,
} from "./schemas.js";
import { runTool } from "./tool-result.js";

export const AGENT_TOOL_NAMES = [
  "agent_list",
  "agent_run",
  "agent_task_status",
  "agent_task_cancel",
] as const;

export function registerAgentTools(server: McpServer, services: BridgeServices): void {
  server.registerTool(
    "agent_list",
    {
      title: "List Agents",
      description:
        "List local agent adapters and whether they are enabled. Currently supports OpenCode plan or build mode. Plan is not an OS sandbox and may read outside the workspace; build is local code execution and is explicitly opt-in.",
      outputSchema: agentListOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async () => runTool(() => ({ agents: services.agentRegistry.list() }), services.logger),
  );

  server.registerTool(
    "agent_run",
    {
      title: "Run Agent Task",
      description:
        "Submit an asynchronous task to a local agent. Returns a task id immediately; use agent_task_status to poll and agent_task_cancel to cancel. The workspace must allow agent.plan or agent.build; build may require a local approvalId. Plan is not an OS sandbox.",
      inputSchema: agentRunInputSchema,
      outputSchema: agentTaskSnapshotSchema,
      annotations: TOOL_ANNOTATIONS.agentRun,
    },
    async (input) =>
      runTool(
        () =>
          services.taskManager.submit({
            workspaceId: input.workspaceId,
            agentId: input.agentId ?? "opencode",
            prompt: input.prompt,
            ...(input.mode === undefined ? {} : { mode: input.mode }),
            ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
            ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "agent_task_status",
    {
      title: "Agent Task Status",
      description:
        "Return the status, partial or final output, tools used and error for an agent task. Output never includes the prompt or an absolute workspace path.",
      inputSchema: agentTaskStatusInputSchema,
      outputSchema: agentTaskSnapshotSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) => runTool(() => services.taskManager.status(input.taskId), services.logger),
  );

  server.registerTool(
    "agent_task_cancel",
    {
      title: "Cancel Agent Task",
      description:
        "Request cancellation of a running agent task. Returns the current task snapshot; cancellation is idempotent for terminal tasks.",
      inputSchema: agentTaskCancelInputSchema,
      outputSchema: agentTaskSnapshotSchema,
      annotations: TOOL_ANNOTATIONS.agentCancel,
    },
    async (input) => runTool(() => services.taskManager.cancel(input.taskId), services.logger),
  );
}
