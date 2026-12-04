import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeServices } from "../services.js";
import {
  desktopStatusInputSchema,
  desktopStatusOutputSchema,
  nativeSessionCreateInputSchema,
  nativeSessionCreateOutputSchema,
  nativeSessionHandoffInputSchema,
  nativeSessionHandoffOutputSchema,
  nativeSessionInfoInputSchema,
  nativeSessionInfoOutputSchema,
  nativeSessionOpenInputSchema,
  nativeSessionOpenOutputSchema,
  nativeSessionSetDraftInputSchema,
  nativeSessionSetDraftOutputSchema,
} from "./desktop-schemas.js";
import { runTool } from "./tool-result.js";

export const DESKTOP_HANDOFF_TOOL_NAMES = [
  "agent_desktop_status",
  "agent_native_session_create",
  "agent_native_session_set_draft",
  "agent_native_session_open",
  "agent_native_session_info",
  "agent_native_session_handoff",
] as const;

const DESKTOP_WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const DESKTOP_OPEN_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const DESKTOP_READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export function registerDesktopHandoffTools(server: McpServer, services: BridgeServices): void {
  const desktop = services.desktopHandoffService;
  if (desktop === undefined) return;

  server.registerTool(
    "agent_desktop_status",
    {
      title: "OpenCode Desktop Status",
      description:
        "Probe the local OpenCode Desktop service and report which native-session and handoff capabilities are actually available. Does not modify sessions or trigger model inference.",
      inputSchema: desktopStatusInputSchema,
      outputSchema: desktopStatusOutputSchema,
      annotations: DESKTOP_READ_ANNOTATIONS,
    },
    async (input) => runTool(() => desktop.status(input.workspaceId), services.logger),
  );

  server.registerTool(
    "agent_native_session_create",
    {
      title: "Create Native OpenCode Session",
      description:
        "Create a native OpenCode Desktop session in a registered workspace without sending a prompt or starting model inference. This is not the Bridge agent_session_create tool.",
      inputSchema: nativeSessionCreateInputSchema,
      outputSchema: nativeSessionCreateOutputSchema,
      annotations: DESKTOP_WRITE_ANNOTATIONS,
    },
    async (input) =>
      runTool(
        () =>
          desktop.createSession({
            workspaceId: input.workspaceId,
            title: input.title,
            ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
            ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "agent_native_session_set_draft",
    {
      title: "Write Native Session Pending Input",
      description:
        "Write handoff content to a native OpenCode session without triggering inference. If the session exists, OpenCode 2.4.4 queues the content in the session inbox; it cannot write the composer draft. Without a nativeSessionId, an explicit opt-in may open a new editable Desktop draft.",
      inputSchema: nativeSessionSetDraftInputSchema,
      outputSchema: nativeSessionSetDraftOutputSchema,
      annotations: DESKTOP_WRITE_ANNOTATIONS,
    },
    async (input) =>
      runTool(
        () =>
          desktop.setDraft({
            workspaceId: input.workspaceId,
            ...(input.nativeSessionId === undefined
              ? {}
              : { nativeSessionId: input.nativeSessionId }),
            content: input.content,
            contentType: input.contentType ?? "prompt",
            overwriteDraft: input.overwriteDraft ?? false,
            ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
            ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "agent_native_session_open",
    {
      title: "Open Native Session in Desktop",
      description:
        "Request that OpenCode Desktop open a native session. Reports navigationRequested separately from desktopOpened; OpenCode 2.4.4 has no public navigation acknowledgement, so desktopOpened is always false/unconfirmed.",
      inputSchema: nativeSessionOpenInputSchema,
      outputSchema: nativeSessionOpenOutputSchema,
      annotations: DESKTOP_OPEN_ANNOTATIONS,
    },
    async (input) =>
      runTool(
        () =>
          desktop.openSessionForWorkspace({
            workspaceId: input.workspaceId,
            nativeSessionId: input.nativeSessionId,
            ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "agent_native_session_info",
    {
      title: "Native Session Status",
      description:
        "Read bounded status, assistant text and inbox counts for a native OpenCode session or a handoff id. Does not return user prompts, tool arguments or raw tool output.",
      inputSchema: nativeSessionInfoInputSchema,
      outputSchema: nativeSessionInfoOutputSchema,
      annotations: DESKTOP_READ_ANNOTATIONS,
    },
    async (input) =>
      runTool(
        () =>
          desktop.info({
            workspaceId: input.workspaceId,
            ...(input.nativeSessionId === undefined
              ? {}
              : { nativeSessionId: input.nativeSessionId }),
            ...(input.handoffId === undefined ? {} : { handoffId: input.handoffId }),
            ...(input.includeMessages === undefined
              ? {}
              : { includeMessages: input.includeMessages }),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
            ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "agent_native_session_handoff",
    {
      title: "Handoff to OpenCode Desktop",
      description:
        "Create/queue a native OpenCode session and optionally request Desktop navigation. Never triggers model inference. The default native_queue strategy uses the session inbox; composer draft writing and navigation confirmation are unavailable in OpenCode 2.4.4.",
      inputSchema: nativeSessionHandoffInputSchema,
      outputSchema: nativeSessionHandoffOutputSchema,
      annotations: DESKTOP_WRITE_ANNOTATIONS,
    },
    async (input) =>
      runTool(
        () =>
          desktop.handoff({
            workspaceId: input.workspaceId,
            title: input.title,
            content: input.content,
            ...(input.contentType === undefined ? {} : { contentType: input.contentType }),
            ...(input.strategy === undefined ? {} : { strategy: input.strategy }),
            ...(input.nativeSessionId === undefined
              ? {}
              : { nativeSessionId: input.nativeSessionId }),
            ...(input.openInDesktop === undefined ? {} : { openInDesktop: input.openInDesktop }),
            ...(input.overwriteDraft === undefined ? {} : { overwriteDraft: input.overwriteDraft }),
            ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
            ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
          }),
        services.logger,
      ),
  );
}
