import type { McpServer } from "@modelcontextprotocol/server";
import { BridgeError } from "../../shared/errors.js";
import type { BridgeServices } from "../services.js";
import {
  TOOL_ANNOTATIONS,
  workspaceInfoInputSchema,
  workspaceInfoOutputSchema,
  workspaceListOutputSchema,
  workspaceTreeInputSchema,
  workspaceTreeOutputSchema,
} from "./schemas.js";
import { runTool } from "./tool-result.js";

export const WORKSPACE_TOOL_NAMES = ["workspace_list", "workspace_info", "workspace_tree"] as const;

export function registerWorkspaceTools(server: McpServer, services: BridgeServices): void {
  server.registerTool(
    "workspace_list",
    {
      title: "List Workspaces",
      description:
        "List registered workspaces with safe summaries (id, name, root label and permissions). Absolute workspace paths are never returned.",
      outputSchema: workspaceListOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async () => runTool(() => ({ workspaces: services.workspaceManager.list() }), services.logger),
  );

  server.registerTool(
    "workspace_info",
    {
      title: "Workspace Info",
      description:
        "Return one workspace summary. Includes availability and an unavailable reason, but never an absolute root path.",
      inputSchema: workspaceInfoInputSchema,
      outputSchema: workspaceInfoOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async ({ workspaceId }) =>
      runTool(() => {
        const summary = services.workspaceManager
          .list()
          .find((workspace) => workspace.id === workspaceId);
        if (summary === undefined) {
          throw new BridgeError(`Workspace "${workspaceId}" is not registered.`, {
            code: "WORKSPACE_NOT_FOUND",
          });
        }
        return summary;
      }, services.logger),
  );

  server.registerTool(
    "workspace_tree",
    {
      title: "Workspace Tree",
      description:
        "List a bounded workspace directory tree. Paths are workspace-relative; blocked paths are omitted and symlinks/junctions are listed without being followed.",
      inputSchema: workspaceTreeInputSchema,
      outputSchema: workspaceTreeOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) =>
      runTool(
        () =>
          services.fileService.tree(input.workspaceId, {
            path: input.path,
            ...(input.depth === undefined ? {} : { depth: input.depth }),
            ...(input.maxEntries === undefined ? {} : { maxEntries: input.maxEntries }),
          }),
        services.logger,
      ),
  );
}
