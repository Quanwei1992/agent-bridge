import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeServices } from "../services.js";
import {
  taskCancelInputSchema,
  taskCancelOutputSchema,
  taskListInputSchema,
  taskListOutputSchema,
  taskLogsInputSchema,
  taskLogsOutputSchema,
  taskResultInputSchema,
  taskResultOutputSchema,
} from "./phase2-schemas.js";
import { TOOL_ANNOTATIONS } from "./schemas.js";
import { runTool } from "./tool-result.js";

export const TASK_TOOL_NAMES = ["task_list", "task_logs", "task_result", "task_cancel"] as const;

export function registerTaskTools(server: McpServer, services: BridgeServices): void {
  server.registerTool(
    "task_list",
    {
      title: "List Tasks",
      description:
        "List persisted local tasks with optional workspace, status and type filters. Task ids are bearer handles; prompts and absolute paths are never returned.",
      inputSchema: taskListInputSchema,
      outputSchema: taskListOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) =>
      runTool(() => {
        const page = services.taskManager.listPage({
          ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.taskType === undefined ? {} : { taskType: input.taskType }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        });
        return {
          ...page,
          tasks: page.tasks.map(({ output: _output, ...summary }) => summary),
        };
      }, services.logger),
  );

  server.registerTool(
    "task_logs",
    {
      title: "Task Logs",
      description:
        "Read persisted task log entries after a sequence cursor. Entries include lifecycle, text, tool and command stream events; prompts are never included.",
      inputSchema: taskLogsInputSchema,
      outputSchema: taskLogsOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) => {
      return runTool(() => {
        const limit = input.limit ?? 100;
        const entries = services.taskManager.logs(input.taskId, {
          ...(input.afterSeq === undefined ? {} : { afterSeq: input.afterSeq }),
          limit,
        });
        const last = entries[entries.length - 1];
        return {
          taskId: input.taskId,
          entries,
          ...(entries.length === limit && last !== undefined ? { nextCursor: last.sequence } : {}),
        };
      }, services.logger);
    },
  );

  server.registerTool(
    "task_result",
    {
      title: "Task Result",
      description:
        "Return the final or current structured result for a task: status, output, truncation, tool names, duration, error and exit code when available.",
      inputSchema: taskResultInputSchema,
      outputSchema: taskResultOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) => runTool(() => services.taskManager.result(input.taskId), services.logger),
  );

  server.registerTool(
    "task_cancel",
    {
      title: "Cancel Task",
      description:
        "Request cancellation of a queued or running task. Queued tasks are cancelled immediately; running tasks enter cancelling and are terminated by the executor. Terminal tasks are idempotent.",
      inputSchema: taskCancelInputSchema,
      outputSchema: taskCancelOutputSchema,
      annotations: TOOL_ANNOTATIONS.agentCancel,
    },
    async (input) => runTool(() => services.taskManager.cancel(input.taskId), services.logger),
  );
}
