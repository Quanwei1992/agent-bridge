import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeServices } from "../services.js";
import {
  fileApplyChangesInputSchema,
  fileApplyChangesOutputSchema,
  fileReadBatchInputSchema,
  fileReadBatchOutputSchema,
} from "./phase1-schemas.js";
import {
  fileFindInputSchema,
  fileFindOutputSchema,
  filePatchInputSchema,
  filePatchOutputSchema,
  fileReadInputSchema,
  fileReadOutputSchema,
  fileSearchInputSchema,
  fileSearchOutputSchema,
  fileStatInputSchema,
  fileStatOutputSchema,
  fileWriteInputSchema,
  fileWriteOutputSchema,
  TOOL_ANNOTATIONS,
} from "./schemas.js";
import { runTool } from "./tool-result.js";

export const FILE_TOOL_NAMES = [
  "file_read",
  "file_read_batch",
  "file_write",
  "file_patch",
  "file_apply_changes",
  "file_find",
  "file_search",
  "file_stat",
] as const;

export function registerFileTools(server: McpServer, services: BridgeServices): void {
  server.registerTool(
    "file_read",
    {
      title: "Read File",
      description:
        "Read a UTF-8 text file from a workspace with an optional line range. Returns the full-file SHA-256 hash and a truncation flag.",
      inputSchema: fileReadInputSchema,
      outputSchema: fileReadOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) =>
      runTool(
        () =>
          services.fileService.read(input.workspaceId, {
            path: input.path,
            ...(input.startLine === undefined ? {} : { startLine: input.startLine }),
            ...(input.maxLines === undefined ? {} : { maxLines: input.maxLines }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "file_read_batch",
    {
      title: "Read Files Batch",
      description:
        "Read up to 50 workspace text files in one bounded call. Each file returns its own content, hash, size, line range and error; the total content budget is capped and later files are marked truncated.",
      inputSchema: fileReadBatchInputSchema,
      outputSchema: fileReadBatchOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) =>
      runTool(
        () =>
          services.fileService.readBatch(input.workspaceId, {
            files: input.files,
            ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "file_write",
    {
      title: "Write File",
      description:
        "Create a UTF-8 text file or overwrite an existing one. Overwriting an existing file requires expectedHash (from file_stat or file_read); omitting it fails with HASH_REQUIRED. Set createParents to create missing directories for a new file.",
      inputSchema: fileWriteInputSchema,
      outputSchema: fileWriteOutputSchema,
      annotations: TOOL_ANNOTATIONS.write,
    },
    async (input) =>
      runTool(
        () =>
          services.fileService.write(input.workspaceId, {
            path: input.path,
            content: input.content,
            ...(input.expectedHash === undefined ? {} : { expectedHash: input.expectedHash }),
            ...(input.createParents === undefined ? {} : { createParents: input.createParents }),
            ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "file_patch",
    {
      title: "Patch File",
      description:
        "Apply literal, exact text replacements to an existing file. This is not a unified diff: oldText must match byte-for-byte, a non-unique match fails unless replaceAll is true, and expectedHash must match the current file.",
      inputSchema: filePatchInputSchema,
      outputSchema: filePatchOutputSchema,
      annotations: TOOL_ANNOTATIONS.write,
    },
    async (input) =>
      runTool(
        () =>
          services.fileService.patch(input.workspaceId, {
            path: input.path,
            expectedHash: input.expectedHash,
            ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
            edits: input.edits.map((edit) => ({
              oldText: edit.oldText,
              newText: edit.newText,
              ...(edit.replaceAll === undefined ? {} : { replaceAll: edit.replaceAll }),
            })),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "file_apply_changes",
    {
      title: "Apply File Changes",
      description:
        "Preflight and apply an ordered set of write, patch, copy, move and delete changes. dryRun returns the plan without writing. Move/delete require a local approval when the workspace policy says approval. This is per-file atomic with journaling and best-effort rollback, not a database transaction.",
      inputSchema: fileApplyChangesInputSchema,
      outputSchema: fileApplyChangesOutputSchema,
      annotations: TOOL_ANNOTATIONS.write,
    },
    async (input) =>
      runTool(
        () =>
          services.changeSetService.apply({
            workspaceId: input.workspaceId,
            changes: input.changes,
            ...(input.dryRun === undefined ? {} : { dryRun: input.dryRun }),
            ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "file_find",
    {
      title: "Find Files",
      description:
        "Find workspace files by glob pattern (for example *.ts or src/**/*.json). Blocked and ignored directories are skipped; results are workspace-relative and bounded.",
      inputSchema: fileFindInputSchema,
      outputSchema: fileFindOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) =>
      runTool(
        () =>
          services.fileService.find(input.workspaceId, {
            pattern: input.pattern,
            ...(input.path === undefined ? {} : { path: input.path }),
            ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "file_search",
    {
      title: "Search Files",
      description:
        "Search text files for a literal substring, case-insensitively by default. Regular expressions are not used. Results include workspace-relative path, line, column and a bounded preview.",
      inputSchema: fileSearchInputSchema,
      outputSchema: fileSearchOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) =>
      runTool(
        () =>
          services.fileService.search(input.workspaceId, {
            query: input.query,
            ...(input.path === undefined ? {} : { path: input.path }),
            ...(input.caseSensitive === undefined ? {} : { caseSensitive: input.caseSensitive }),
            ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
          }),
        services.logger,
      ),
  );

  server.registerTool(
    "file_stat",
    {
      title: "File Stat",
      description:
        "Return metadata for a regular file or directory in a workspace, optionally including the SHA-256 hash of a file. Symlinks and junctions are rejected.",
      inputSchema: fileStatInputSchema,
      outputSchema: fileStatOutputSchema,
      annotations: TOOL_ANNOTATIONS.readOnly,
    },
    async (input) =>
      runTool(
        () =>
          services.fileService.stat(input.workspaceId, {
            path: input.path,
            ...(input.includeHash === undefined ? {} : { includeHash: input.includeHash }),
          }),
        services.logger,
      ),
  );
}
