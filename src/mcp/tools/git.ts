import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeServices } from "../services.js";
import {
  gitDiffInputSchema,
  gitDiffOutputSchema,
  gitLogInputSchema,
  gitLogOutputSchema,
  gitStatusInputSchema,
  gitStatusOutputSchema,
  TOOL_ANNOTATIONS,
} from "./schemas.js";
import { runTool } from "./tool-result.js";

export const GIT_TOOL_NAMES = ["git_status", "git_diff", "git_log"] as const;

export function registerGitTools(server: McpServer, services: BridgeServices): void {
  server.registerTool(
    "git_status",
    {
      title: "Git Status",
      description:
        "Return branch, ahead/behind counters and porcelain status files for a workspace that is the root of a Git repository.",
      inputSchema: gitStatusInputSchema,
      outputSchema: gitStatusOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async ({ workspaceId }) =>
      runTool(() => services.gitService.status(workspaceId), services.logger),
  );

  server.registerTool(
    "git_diff",
    {
      title: "Git Diff",
      description:
        "Return a bounded, color-free Git diff for a repository-root workspace. Use staged=true for the index diff and path for an optional literal pathspec.",
      inputSchema: gitDiffInputSchema,
      outputSchema: gitDiffOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) =>
      runTool(
        () =>
          services.gitService.diff(input.workspaceId, {
            ...(input.path === undefined ? {} : { path: input.path }),
            ...(input.staged === undefined ? {} : { staged: input.staged }),
            ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "git_log",
    {
      title: "Git Log",
      description:
        "Return bounded commit metadata for a repository-root workspace, optionally filtered by path.",
      inputSchema: gitLogInputSchema,
      outputSchema: gitLogOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) =>
      runTool(
        () =>
          services.gitService.log(input.workspaceId, {
            ...(input.path === undefined ? {} : { path: input.path }),
            ...(input.maxCount === undefined ? {} : { maxCount: input.maxCount }),
          }),
        services.logger,
      ),
  );
}
