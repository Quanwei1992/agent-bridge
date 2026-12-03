import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeServices } from "../services.js";
import {
  gitBranchListInputSchema,
  gitBranchListOutputSchema,
  gitDiffInputSchema,
  gitDiffOutputSchema,
  gitLogInputSchema,
  gitLogOutputSchema,
  gitShowInputSchema,
  gitShowOutputSchema,
  gitStatusInputSchema,
  gitStatusOutputSchema,
  TOOL_ANNOTATIONS,
} from "./schemas.js";
import { runTool } from "./tool-result.js";

export const GIT_TOOL_NAMES = [
  "git_status",
  "git_diff",
  "git_log",
  "git_show",
  "git_branch_list",
] as const;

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
            ...(input.paths === undefined ? {} : { paths: input.paths }),
            ...(input.staged === undefined ? {} : { staged: input.staged }),
            ...(input.from === undefined ? {} : { from: input.from }),
            ...(input.to === undefined ? {} : { to: input.to }),
            ...(input.statOnly === undefined ? {} : { statOnly: input.statOnly }),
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
            ...(input.ref === undefined ? {} : { ref: input.ref }),
            ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
            ...(input.author === undefined ? {} : { author: input.author }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "git_show",
    {
      title: "Git Show File",
      description:
        "Read a file at a commit ref. The ref is resolved to an object id first; line ranges, binary detection, size, truncated output and the full-blob SHA-256 are returned. Only the repository root is allowed.",
      inputSchema: gitShowInputSchema,
      outputSchema: gitShowOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) =>
      runTool(
        () =>
          services.gitService.show(input.workspaceId, {
            ref: input.ref,
            path: input.path,
            ...(input.startLine === undefined ? {} : { startLine: input.startLine }),
            ...(input.maxLines === undefined ? {} : { maxLines: input.maxLines }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "git_branch_list",
    {
      title: "Git Branch List",
      description:
        "List local branches, remote-tracking refs and tags with object ids and optional short upstream names. Remote URLs are never returned; output is bounded.",
      inputSchema: gitBranchListInputSchema,
      outputSchema: gitBranchListOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async ({ workspaceId }) =>
      runTool(() => services.gitService.branchList(workspaceId), services.logger),
  );
}
