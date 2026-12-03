import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeServices } from "../services.js";
import {
  sessionCloseInputSchema,
  sessionCloseOutputSchema,
  sessionCreateInputSchema,
  sessionInfoInputSchema,
  sessionInfoOutputSchema,
  sessionListInputSchema,
  sessionListOutputSchema,
  sessionMessagesInputSchema,
  sessionMessagesOutputSchema,
  sessionPromptInputSchema,
  sessionSummaryOutputSchema,
  sessionTaskSnapshotOutputSchema,
} from "./phase2-schemas.js";
import { TOOL_ANNOTATIONS } from "./schemas.js";
import { runTool } from "./tool-result.js";

export const SESSION_TOOL_NAMES = [
  "agent_session_create",
  "agent_session_list",
  "agent_session_info",
  "agent_session_prompt",
  "agent_session_messages",
  "agent_session_close",
] as const;

export function registerSessionTools(server: McpServer, services: BridgeServices): void {
  const sessions = services.sessionService;
  if (sessions === undefined) return;

  server.registerTool(
    "agent_session_create",
    {
      title: "Create Agent Session",
      description:
        "Create a persistent Bridge session mapped to a local agent session. A session fixes the workspace, agent and plan/build mode; prompts are submitted separately and one task runs at a time.",
      inputSchema: sessionCreateInputSchema,
      outputSchema: sessionSummaryOutputSchema,
      annotations: TOOL_ANNOTATIONS.sessionWrite,
    },
    async (input) =>
      runTool(
        () =>
          sessions.create({
            workspaceId: input.workspaceId,
            ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.mode === undefined ? {} : { mode: input.mode }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "agent_session_list",
    {
      title: "List Agent Sessions",
      description:
        "List persistent Bridge sessions, optionally filtered by workspace. Native agent session ids are never returned.",
      inputSchema: sessionListInputSchema,
      outputSchema: sessionListOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) =>
      runTool(
        () =>
          sessions
            .list({
              ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
            })
            .then((items) => ({ sessions: items })),
        services.logger,
      ),
  );

  server.registerTool(
    "agent_session_info",
    {
      title: "Agent Session Info",
      description:
        "Return one session, its current task snapshot and task count. Native agent session ids and prompts are never returned.",
      inputSchema: sessionInfoInputSchema,
      outputSchema: sessionInfoOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) => runTool(() => sessions.info(input.sessionId), services.logger),
  );

  server.registerTool(
    "agent_session_prompt",
    {
      title: "Prompt Agent Session",
      description:
        "Submit one asynchronous prompt to an existing session and return a task id. A session allows only one queued/running/awaiting task at a time. The mode and workspace are fixed by the session; build may require a local approvalId.",
      inputSchema: sessionPromptInputSchema,
      outputSchema: sessionTaskSnapshotOutputSchema,
      annotations: TOOL_ANNOTATIONS.agentRun,
    },
    async (input) =>
      runTool(
        () =>
          sessions.prompt(input.sessionId, {
            prompt: input.prompt,
            ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "agent_session_messages",
    {
      title: "Agent Session Messages",
      description:
        "Read bounded Bridge task summaries for a session. This is not the native agent transcript; prompts are not returned.",
      inputSchema: sessionMessagesInputSchema,
      outputSchema: sessionMessagesOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) =>
      runTool(
        () =>
          sessions.messages(input.sessionId, {
            ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "agent_session_close",
    {
      title: "Close Agent Session",
      description:
        "Close an idle session. A session with an active task must be cancelled or allowed to finish first; closing is idempotent.",
      inputSchema: sessionCloseInputSchema,
      outputSchema: sessionCloseOutputSchema,
      annotations: TOOL_ANNOTATIONS.sessionClose,
    },
    async (input) => runTool(() => sessions.close(input.sessionId), services.logger),
  );
}
