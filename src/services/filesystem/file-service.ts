import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import picomatch from "picomatch";
import type { ApprovalService } from "../../approval/service.js";
import type { SecurityConfig } from "../../config/schema.js";
import {
  assertPermission,
  permissionFor,
  type ResolvedWorkspace,
  resolveWorkspacePath,
  type WorkspaceManager,
} from "../../core/workspace/index.js";
import { BridgeError, isErrnoError } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import {
  countOccurrences,
  fail,
  isBinaryBuffer,
  OutputBudget,
  sha256,
  splitLines,
  splitLinesWithEndings,
  walkWorkspace,
} from "./internal.js";
import {
  type FileFindResult,
  type FilePatchResult,
  type FileReadBatchEntry,
  type FileReadBatchInput,
  type FileReadBatchResult,
  type FileReadResult,
  type FileSearchResult,
  FileServiceError,
  type FileServiceOptions,
  type FileStatResult,
  type FileWriteResult,
  type WorkspaceTreeEntry,
  type WorkspaceTreeResult,
} from "./types.js";

const HASH_PATTERN = /^[a-fA-F0-9]{64}$/;
const MAX_TREE_DEPTH = 5;
const MAX_TREE_ENTRIES = 2_000;
const MAX_READ_LINES = 2_000;
const MAX_BATCH_READ_FILES = 50;
const MAX_FIND_RESULTS = 500;
const MAX_SEARCH_RESULTS = 200;
const MAX_PATCH_EDITS = 50;
const MAX_PATCH_TEXT_BYTES = 65_536;
const MAX_PATTERN_LENGTH = 200;
const MAX_QUERY_LENGTH = 200;
const MAX_WALK_ENTRIES = 10_000;
const MAX_TREE_WALKED_ENTRIES = 20_000;
const FIND_MAX_DEPTH = 20;
const FIND_MAX_VISITED = 10_000;
const SEARCH_MAX_DEPTH = 20;
const SEARCH_MAX_VISITED = 10_000;
const SEARCH_MAX_FILES = 5_000;

function integerOption(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < minimum) {
    fail("INVALID_ARGUMENT", `${name} must be an integer greater than or equal to ${minimum}.`);
  }
  return Math.min(value, maximum);
}

function nonEmptyString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    fail("INVALID_ARGUMENT", `${name} must be a non-empty string without NUL characters.`);
  }
  return value;
}

function normalizeExpectedHash(value: unknown): string {
  if (typeof value !== "string" || !HASH_PATTERN.test(value)) {
    fail("INVALID_HASH", "expectedHash must be a 64-character hexadecimal SHA-256 value.");
  }
  return value.toLowerCase();
}

function hashMismatch(currentHash: string | undefined): FileServiceError {
  return new FileServiceError("The file hash does not match expectedHash.", "HASH_MISMATCH", {
    currentHash,
  });
}

function mtimeIso(mtimeMs: number | undefined): string {
  return new Date(mtimeMs ?? 0).toISOString();
}

/**
 * Normalizes a caller path for error reporting without echoing absolute paths.
 * Returns an empty string when the path is not a safe relative path.
 */
function displayInputPath(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return "";

  const slashed = trimmed.replaceAll("\\", "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed) || slashed.startsWith("~")) {
    return "";
  }

  const normalized = posix.normalize(slashed);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return "";
  return normalized;
}

/** Converts a per-file failure into a short, path-free result entry. */
function batchError(error: unknown, workspaceRoot: string): { code: string; message: string } {
  if (error instanceof BridgeError) {
    return {
      code: error.code,
      message: error.message.replaceAll(workspaceRoot, "<workspace>"),
    };
  }
  return { code: "FILE_READ_FAILED", message: "File could not be read." };
}

/**
 * Bounded file operations over a registered workspace. Every caller path is
 * resolved through the frozen path-safety helper; symlinks, junctions and
 * blocked paths are rejected before filesystem access.
 */
export class FileService {
  private readonly workspaceManager: WorkspaceManager;
  private readonly security: SecurityConfig;
  private readonly logger: Logger | undefined;
  private readonly approvals: ApprovalService | undefined;
  private readonly approvalsEnabled: boolean;

  constructor(options: FileServiceOptions) {
    this.workspaceManager = options.workspaceManager;
    this.security = options.security;
    this.logger = options.logger;
    this.approvals = options.approvals;
    this.approvalsEnabled = options.approvalsEnabled ?? false;
  }

  async tree(
    workspaceId: string,
    input: { path?: string; depth?: number; maxEntries?: number },
  ): Promise<WorkspaceTreeResult> {
    const workspace = await this.requireWorkspace(workspaceId, "read");
    const depth = integerOption(input.depth, 2, 0, MAX_TREE_DEPTH, "depth");
    const maxEntries = integerOption(
      input.maxEntries,
      this.security.maxTreeEntries,
      1,
      MAX_TREE_ENTRIES,
      "maxEntries",
    );
    const resolved = await resolveWorkspacePath(workspace, this.security, input.path ?? ".", {
      allowRoot: true,
      requireDirectory: true,
    });

    const walk = await walkWorkspace(workspace, this.security, resolved, {
      maxDepth: depth,
      maxVisited: MAX_TREE_WALKED_ENTRIES,
      maxResults: maxEntries,
      includeDirectories: true,
      includeSymlinks: true,
    });

    const budget = new OutputBudget(this.security.maxOutputBytes);
    const entries: WorkspaceTreeEntry[] = [];
    let truncated = walk.truncated;

    for (const entry of walk.entries) {
      const value: WorkspaceTreeEntry = {
        path: entry.relative,
        name: entry.name,
        type: entry.type,
        ...(entry.type === "file" && entry.size !== undefined ? { size: entry.size } : {}),
      };
      if (!budget.tryConsume(value)) {
        truncated = true;
        break;
      }
      entries.push(value);
    }

    this.logger?.debug("file.tree", {
      workspaceId,
      path: resolved.relative,
      entries: entries.length,
      truncated,
    });

    return {
      workspaceId,
      path: resolved.relative,
      entries,
      truncated,
    };
  }

  async read(
    workspaceId: string,
    input: { path: string; startLine?: number; maxLines?: number },
  ): Promise<FileReadResult> {
    const workspace = await this.requireWorkspace(workspaceId, "read");
    const startLine = integerOption(input.startLine, 1, 1, Number.MAX_SAFE_INTEGER, "startLine");
    const maxLines = integerOption(input.maxLines, 200, 1, MAX_READ_LINES, "maxLines");
    const resolved = await resolveWorkspacePath(workspace, this.security, input.path, {
      requireFile: true,
    });

    const buffer = await this.readFile(resolved.absolute, this.security.maxFileBytes);
    if (isBinaryBuffer(buffer)) fail("BINARY_FILE", "Binary files cannot be read as text.");

    const hash = sha256(buffer);
    const content = buffer.toString("utf8");
    const lines = splitLinesWithEndings(content);
    const totalLines = lines.length;
    const startIndex = startLine - 1;

    let selectedContent = "";
    let selected = 0;
    let truncated = false;

    if (startIndex < totalLines) {
      for (let index = startIndex; index < totalLines; index += 1) {
        if (selected >= maxLines) {
          truncated = true;
          break;
        }

        const line = lines[index];
        if (line === undefined) break;
        const separator = selected === 0 ? "" : (lines[index - 1]?.ending ?? "");
        const candidate = `${selectedContent}${separator}${line.text}`;
        if (Buffer.byteLength(candidate, "utf8") > this.security.maxOutputBytes) {
          truncated = true;
          break;
        }
        selectedContent = candidate;
        selected += 1;
      }
    }

    const endLine = selected > 0 ? startLine + selected - 1 : startLine - 1;

    this.logger?.debug("file.read", {
      workspaceId,
      path: resolved.relative,
      startLine,
      endLine,
      totalLines,
      truncated,
    });

    return {
      workspaceId,
      path: resolved.relative,
      content: selectedContent,
      startLine,
      endLine,
      totalLines,
      truncated,
      sha256: hash,
    };
  }

  /**
   * Reads a bounded set of text files from one workspace.
   *
   * The workspace read permission is checked once up front; each file still
   * goes through `read`, which re-validates the workspace root, path safety,
   * binary detection and per-file output limits. A per-file failure is captured
   * as `error` instead of failing the whole batch.
   *
   * Content is accumulated until `maxBytes` (clamped to
   * `security.maxOutputBytes`) would be exceeded. Only complete file contents
   * are included: when the next file cannot fit, its metadata is returned
   * without `content`, the batch is marked `truncated`, and later files are not
   * read. Individual entries also report truncation caused by `maxLines` or the
   * per-file output limit.
   */
  async readBatch(workspaceId: string, input: FileReadBatchInput): Promise<FileReadBatchResult> {
    const workspace = await this.requireWorkspace(workspaceId, "read");

    if (!Array.isArray(input.files)) {
      fail("INVALID_ARGUMENT", "files must be an array.");
    }
    if (input.files.length > MAX_BATCH_READ_FILES) {
      fail("INVALID_ARGUMENT", `files must contain at most ${MAX_BATCH_READ_FILES} entries.`);
    }

    const maxBytes = integerOption(
      input.maxBytes,
      this.security.maxOutputBytes,
      1,
      this.security.maxOutputBytes,
      "maxBytes",
    );
    const entries: FileReadBatchEntry[] = [];
    let totalBytes = 0;
    let truncated = false;

    for (const request of input.files) {
      if (
        request === null ||
        typeof request !== "object" ||
        typeof request.path !== "string" ||
        request.path.length === 0
      ) {
        entries.push({
          path: displayInputPath(request?.path),
          truncated: false,
          encoding: "utf-8",
          error: {
            code: "INVALID_ARGUMENT",
            message: "files entries must contain a non-empty path.",
          },
        });
        continue;
      }

      try {
        const read = await this.read(workspaceId, {
          path: request.path,
          ...(request.startLine === undefined ? {} : { startLine: request.startLine }),
          ...(request.maxLines === undefined ? {} : { maxLines: request.maxLines }),
        });

        const bytes = Buffer.byteLength(read.content, "utf8");
        const size = await this.batchFileSize(workspaceId, read.path);

        if (totalBytes + bytes > maxBytes) {
          entries.push({
            path: read.path,
            startLine: read.startLine,
            endLine: read.endLine,
            totalLines: read.totalLines,
            truncated: true,
            sha256: read.sha256,
            ...(size === undefined ? {} : { size }),
            encoding: "utf-8",
          });
          truncated = true;
          break;
        }

        entries.push({
          path: read.path,
          content: read.content,
          startLine: read.startLine,
          endLine: read.endLine,
          totalLines: read.totalLines,
          truncated: read.truncated,
          sha256: read.sha256,
          ...(size === undefined ? {} : { size }),
          encoding: "utf-8",
        });
        totalBytes += bytes;
      } catch (error) {
        const info = batchError(error, workspace.root);
        entries.push({
          path: displayInputPath(request.path),
          truncated: false,
          encoding: "utf-8",
          error: info,
        });
      }
    }

    this.logger?.debug("file.readBatch", {
      workspaceId,
      requested: input.files.length,
      returned: entries.length,
      totalBytes,
      truncated,
    });

    return {
      workspaceId,
      files: entries,
      totalBytes,
      maxBytes,
      truncated,
    };
  }

  private async batchFileSize(workspaceId: string, path: string): Promise<number | undefined> {
    try {
      const info = await this.stat(workspaceId, { path, includeHash: false });
      return info.type === "file" ? info.size : undefined;
    } catch {
      // Size is metadata only; a file that disappears after the read still has
      // its content returned (or is reported by the read itself).
      return undefined;
    }
  }

  async write(
    workspaceId: string,
    input: {
      path: string;
      content: string;
      expectedHash?: string;
      createParents?: boolean;
      approvalId?: string;
      /** Internal: ChangeSet already authorized/consumed the whole set. */
      skipApprovalCheck?: boolean;
    },
  ): Promise<FileWriteResult> {
    const workspace = await this.workspaceManager.require(workspaceId);
    if (permissionFor(workspace, "filesystem", "write") === "deny") {
      throw new BridgeError(`Workspace "${workspace.id}" denies filesystem.write.`, {
        code: "PERMISSION_DENIED",
      });
    }
    if (typeof input.content !== "string") {
      fail("INVALID_ARGUMENT", "content must be a string.");
    }

    const content = Buffer.from(input.content, "utf8");
    if (content.length > this.security.maxFileBytes) {
      fail("FILE_TOO_LARGE", "Content exceeds the configured maximum file size.");
    }

    const expectedHash =
      input.expectedHash === undefined ? undefined : normalizeExpectedHash(input.expectedHash);
    const resolved = await resolveWorkspacePath(workspace, this.security, input.path, {
      allowMissing: true,
    });

    let existingInfo: Stats | undefined;
    try {
      existingInfo = await lstat(resolved.absolute);
    } catch (error) {
      if (!isErrnoError(error, "ENOENT") && !isErrnoError(error, "ENOTDIR")) {
        fail("INVALID_PATH", "The target path could not be inspected.", error);
      }
    }

    if (existingInfo !== undefined && !existingInfo.isFile()) {
      fail("NOT_A_FILE", "The target path is not a regular file.");
    }

    const created = existingInfo === undefined;

    if (existingInfo !== undefined) {
      if (expectedHash === undefined) {
        fail("HASH_REQUIRED", "expectedHash is required when overwriting an existing file.");
      }
      if (existingInfo.size > this.security.maxFileBytes) {
        fail("FILE_TOO_LARGE", "The existing file exceeds the configured maximum file size.");
      }

      const existing = await this.readFile(resolved.absolute, this.security.maxFileBytes);
      const currentHash = sha256(existing);
      if (currentHash !== expectedHash) throw hashMismatch(currentHash);
    } else if (expectedHash !== undefined) {
      throw hashMismatch(undefined);
    }

    await this.authorizeWrite({
      workspace,
      operation: "fs.write",
      target: resolved.relative,
      params: {
        path: resolved.relative,
        content: input.content,
        expectedHash,
        createParents: input.createParents === true,
      },
      ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
      skipApprovalCheck: input.skipApprovalCheck === true,
      riskSummary: created
        ? "Create one file in the workspace."
        : "Overwrite one existing file in the workspace.",
    });

    if (created) {
      if (input.createParents === true) {
        await this.ensureParentDirectories(workspace, resolved.relative);
      } else {
        await this.requireParentDirectory(resolved.absolute);
      }
    }

    const committed = await this.commitFile({
      workspace,
      security: this.security,
      relative: resolved.relative,
      content,
      expectedHash,
      wasExisting: !created,
      mode: existingInfo === undefined ? 0o644 : existingInfo.mode & 0o777,
    });

    this.logger?.debug("file.write", {
      workspaceId,
      path: resolved.relative,
      created,
      bytes: content.length,
    });

    return {
      workspaceId,
      path: resolved.relative,
      created: committed.created,
      bytesWritten: content.length,
      sha256: committed.sha256,
    };
  }

  async patch(
    workspaceId: string,
    input: {
      path: string;
      expectedHash: string;
      edits: Array<{ oldText: string; newText: string; replaceAll?: boolean }>;
      approvalId?: string;
      /** Internal: ChangeSet already authorized/consumed the whole set. */
      skipApprovalCheck?: boolean;
    },
  ): Promise<FilePatchResult> {
    const workspace = await this.workspaceManager.require(workspaceId);
    if (permissionFor(workspace, "filesystem", "write") === "deny") {
      throw new BridgeError(`Workspace "${workspace.id}" denies filesystem.write.`, {
        code: "PERMISSION_DENIED",
      });
    }
    const expectedHash = normalizeExpectedHash(input.expectedHash);
    const resolved = await resolveWorkspacePath(workspace, this.security, input.path, {
      requireFile: true,
    });

    const buffer = await this.readFile(resolved.absolute, this.security.maxFileBytes);
    if (isBinaryBuffer(buffer)) fail("BINARY_FILE", "Binary files cannot be patched as text.");

    const currentHash = sha256(buffer);
    if (currentHash !== expectedHash) throw hashMismatch(currentHash);

    if (!Array.isArray(input.edits) || input.edits.length === 0) {
      fail("INVALID_PATCH", "edits must be a non-empty array.");
    }
    if (input.edits.length > MAX_PATCH_EDITS) {
      fail("INVALID_PATCH", `edits must contain at most ${MAX_PATCH_EDITS} entries.`);
    }

    let content = buffer.toString("utf8");
    const original = content;
    let editsApplied = 0;

    for (const [index, edit] of input.edits.entries()) {
      if (
        edit === null ||
        typeof edit !== "object" ||
        typeof edit.oldText !== "string" ||
        edit.oldText.length === 0 ||
        typeof edit.newText !== "string"
      ) {
        throw new FileServiceError(
          "Each edit must contain a non-empty oldText and a string newText.",
          "INVALID_PATCH",
          { index },
        );
      }
      if (
        Buffer.byteLength(edit.oldText, "utf8") > MAX_PATCH_TEXT_BYTES ||
        Buffer.byteLength(edit.newText, "utf8") > MAX_PATCH_TEXT_BYTES
      ) {
        throw new FileServiceError(
          `Each edit text must be at most ${MAX_PATCH_TEXT_BYTES} bytes.`,
          "INVALID_PATCH",
          { index },
        );
      }

      const count = countOccurrences(content, edit.oldText);
      if (count === 0) {
        throw new FileServiceError(
          `Patch edit at index ${index} did not match any text.`,
          "PATCH_NOT_APPLIED",
          { index },
        );
      }
      if (count > 1 && edit.replaceAll !== true) {
        throw new FileServiceError(
          `Patch edit at index ${index} matched ${count} locations; set replaceAll or add context.`,
          "PATCH_AMBIGUOUS",
          { index, count },
        );
      }

      if (edit.replaceAll === true) {
        content = content.split(edit.oldText).join(edit.newText);
      } else {
        const at = content.indexOf(edit.oldText);
        content = `${content.slice(0, at)}${edit.newText}${content.slice(at + edit.oldText.length)}`;
      }
      editsApplied += 1;
      if (Buffer.byteLength(content, "utf8") > this.security.maxFileBytes) {
        fail("FILE_TOO_LARGE", "Patched content exceeds the configured maximum file size.");
      }
    }

    const changed = content !== original;
    const next = Buffer.from(content, "utf8");
    if (next.length > this.security.maxFileBytes) {
      fail("FILE_TOO_LARGE", "Patched content exceeds the configured maximum file size.");
    }

    if (!changed) {
      this.logger?.debug("file.patch", {
        workspaceId,
        path: resolved.relative,
        editsApplied,
        changed: false,
      });
      return {
        workspaceId,
        path: resolved.relative,
        bytesWritten: buffer.length,
        sha256: currentHash,
        editsApplied,
        changed: false,
      };
    }

    await this.authorizeWrite({
      workspace,
      operation: "fs.patch",
      target: resolved.relative,
      params: {
        path: resolved.relative,
        expectedHash,
        edits: input.edits,
      },
      ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
      skipApprovalCheck: input.skipApprovalCheck === true,
      riskSummary: "Patch one text file in the workspace.",
    });

    const info = await lstat(resolved.absolute);
    const committed = await this.commitFile({
      workspace,
      security: this.security,
      relative: resolved.relative,
      content: next,
      expectedHash,
      wasExisting: true,
      mode: info.mode & 0o777,
    });

    this.logger?.debug("file.patch", {
      workspaceId,
      path: resolved.relative,
      editsApplied,
      changed: true,
    });

    return {
      workspaceId,
      path: resolved.relative,
      bytesWritten: next.length,
      sha256: committed.sha256,
      editsApplied,
      changed: true,
    };
  }

  async find(
    workspaceId: string,
    input: { pattern: string; path?: string; maxResults?: number },
  ): Promise<FileFindResult> {
    const workspace = await this.requireWorkspace(workspaceId, "read");
    const pattern = nonEmptyString(input.pattern, "pattern");
    if (pattern.length > MAX_PATTERN_LENGTH) {
      fail("INVALID_PATTERN", `pattern must be at most ${MAX_PATTERN_LENGTH} characters.`);
    }
    const maxResults = integerOption(
      input.maxResults,
      this.security.maxSearchResults,
      1,
      MAX_FIND_RESULTS,
      "maxResults",
    );

    let matcher: (value: string) => boolean;
    try {
      matcher = picomatch(pattern.replaceAll("\\", "/"), {
        dot: true,
        nocase: process.platform === "win32",
        basename: !pattern.includes("/") && !pattern.includes("\\"),
      });
    } catch (error) {
      fail("INVALID_PATTERN", "The glob pattern is invalid.", error);
    }

    const resolved = await resolveWorkspacePath(workspace, this.security, input.path ?? ".", {
      allowRoot: true,
      requireDirectory: true,
    });
    const walk = await walkWorkspace(workspace, this.security, resolved, {
      maxDepth: FIND_MAX_DEPTH,
      maxVisited: FIND_MAX_VISITED,
      maxResults: MAX_WALK_ENTRIES,
      includeDirectories: false,
      includeSymlinks: false,
    });

    const basePrefix = resolved.relative === "." ? "" : `${resolved.relative}/`;
    const budget = new OutputBudget(this.security.maxOutputBytes);
    const results: Array<{ path: string; size: number; mtime: string }> = [];
    let truncated = walk.truncated;

    for (const entry of walk.entries) {
      const matchPath =
        basePrefix.length > 0 && entry.relative.startsWith(basePrefix)
          ? entry.relative.slice(basePrefix.length)
          : entry.relative;
      if (!matcher(matchPath)) continue;

      if (results.length >= maxResults) {
        truncated = true;
        break;
      }

      const value = {
        path: entry.relative,
        size: entry.size ?? 0,
        mtime: mtimeIso(entry.mtimeMs),
      };
      if (!budget.tryConsume(value)) {
        truncated = true;
        break;
      }
      results.push(value);
    }

    this.logger?.debug("file.find", {
      workspaceId,
      path: resolved.relative,
      results: results.length,
      scannedEntries: walk.visited,
      truncated,
    });

    return {
      workspaceId,
      path: resolved.relative,
      pattern,
      results,
      truncated,
      scannedEntries: walk.visited,
    };
  }

  async search(
    workspaceId: string,
    input: {
      query: string;
      path?: string;
      caseSensitive?: boolean;
      maxResults?: number;
    },
  ): Promise<FileSearchResult> {
    const workspace = await this.requireWorkspace(workspaceId, "read");
    const query = nonEmptyString(input.query, "query");
    if (query.length > MAX_QUERY_LENGTH) {
      fail("INVALID_ARGUMENT", `query must be at most ${MAX_QUERY_LENGTH} characters.`);
    }
    const caseSensitive = input.caseSensitive === true;
    const maxResults = integerOption(
      input.maxResults,
      this.security.maxSearchResults,
      1,
      MAX_SEARCH_RESULTS,
      "maxResults",
    );
    const resolved = await resolveWorkspacePath(workspace, this.security, input.path ?? ".", {
      allowRoot: true,
      requireDirectory: true,
    });
    const walk = await walkWorkspace(workspace, this.security, resolved, {
      maxDepth: SEARCH_MAX_DEPTH,
      maxVisited: SEARCH_MAX_VISITED,
      maxResults: MAX_WALK_ENTRIES,
      maxVisitedFiles: SEARCH_MAX_FILES,
      includeDirectories: false,
      includeSymlinks: false,
    });

    const needle = caseSensitive ? query : query.toLowerCase();
    const budget = new OutputBudget(this.security.maxOutputBytes);
    const results: Array<{ path: string; line: number; column: number; preview: string }> = [];
    let truncated = walk.truncated;

    searchLoop: for (const entry of walk.entries) {
      if ((entry.size ?? 0) > this.security.maxFileBytes) continue;

      let buffer: Buffer;
      try {
        const checked = await resolveWorkspacePath(workspace, this.security, entry.relative, {
          requireFile: true,
        });
        buffer = await this.readFile(checked.absolute, this.security.maxFileBytes);
      } catch {
        continue;
      }

      if (buffer.length > this.security.maxFileBytes) continue;
      if (isBinaryBuffer(buffer)) continue;

      const lines = splitLines(buffer.toString("utf8"));
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? "";
        const haystack = caseSensitive ? line : line.toLowerCase();
        let from = 0;

        while (from <= haystack.length - needle.length) {
          const found = haystack.indexOf(needle, from);
          if (found < 0) break;

          if (results.length >= maxResults) {
            truncated = true;
            break searchLoop;
          }

          const value = {
            path: entry.relative,
            line: index + 1,
            column: found + 1,
            preview: line.length > 200 ? line.slice(0, 200) : line,
          };
          if (!budget.tryConsume(value)) {
            truncated = true;
            break searchLoop;
          }
          results.push(value);

          from = found + Math.max(needle.length, 1);
        }
      }
    }

    this.logger?.debug("file.search", {
      workspaceId,
      path: resolved.relative,
      results: results.length,
      scannedFiles: walk.visitedFiles,
      truncated,
    });

    return {
      workspaceId,
      path: resolved.relative,
      query,
      results,
      truncated,
      scannedFiles: walk.visitedFiles,
    };
  }

  async stat(
    workspaceId: string,
    input: { path: string; includeHash?: boolean },
  ): Promise<FileStatResult> {
    const workspace = await this.requireWorkspace(workspaceId, "read");
    const resolved = await resolveWorkspacePath(workspace, this.security, input.path);

    let info: Stats;
    try {
      info = await lstat(resolved.absolute);
    } catch (error) {
      if (isErrnoError(error, "ENOENT") || isErrnoError(error, "ENOTDIR")) {
        fail("NOT_FOUND", "Path does not exist.", error);
      }
      fail("INVALID_PATH", "Path could not be inspected.", error);
    }

    if (info.isDirectory()) {
      return {
        workspaceId,
        path: resolved.relative,
        type: "directory",
        size: info.size,
        mtime: info.mtime.toISOString(),
        mode: info.mode & 0o777,
      };
    }

    if (!info.isFile()) {
      fail("NOT_A_FILE", "Path is not a regular file or directory.");
    }

    const value: FileStatResult = {
      workspaceId,
      path: resolved.relative,
      type: "file",
      size: info.size,
      mtime: info.mtime.toISOString(),
      mode: info.mode & 0o777,
    };

    if (input.includeHash !== false && info.size <= this.security.maxFileBytes) {
      const buffer = await this.readFile(resolved.absolute, this.security.maxFileBytes);
      return { ...value, sha256: sha256(buffer) };
    }

    return value;
  }

  private async requireWorkspace(
    workspaceId: string,
    action: "read" | "write",
  ): Promise<ResolvedWorkspace> {
    const workspace = await this.workspaceManager.require(workspaceId);
    assertPermission(workspace, "filesystem", action);
    return workspace;
  }

  /**
   * Direct file_write/file_patch can be gated by `filesystem.write=approval`.
   * ChangeSet passes `skipApprovalCheck` because it already authorized and
   * consumed one approval for the whole ordered set.
   */
  private async authorizeWrite(input: {
    workspace: ResolvedWorkspace;
    operation: "fs.write" | "fs.patch";
    target: string;
    params: Record<string, unknown>;
    approvalId?: string;
    skipApprovalCheck: boolean;
    riskSummary: string;
  }): Promise<void> {
    const policy = permissionFor(input.workspace, "filesystem", "write");
    if (policy === "allow") return;

    if (policy === "deny") {
      throw new BridgeError(`Workspace "${input.workspace.id}" denies filesystem.write.`, {
        code: "PERMISSION_DENIED",
      });
    }

    if (input.skipApprovalCheck) return;

    const approvals = this.approvals;
    if (approvals === undefined || !this.approvalsEnabled) {
      throw new BridgeError(
        `Workspace "${input.workspace.id}" requires approval for filesystem.write, but local approvals are unavailable.`,
        { code: "APPROVAL_REQUIRED" },
      );
    }

    const paramsHash = approvals.hashParams(input.params);
    if (input.approvalId === undefined) {
      const request = await approvals.createRequest({
        workspaceId: input.workspace.id,
        operation: input.operation,
        target: input.target,
        paramsHash,
        riskSummary: input.riskSummary,
      });
      throw new BridgeError(
        `Workspace "${input.workspace.id}" requires approval for filesystem.write.`,
        {
          code: "APPROVAL_REQUIRED",
          details: { approvalId: request.approvalId, paramsHash },
        },
      );
    }

    await approvals.consume(input.approvalId, paramsHash);
  }

  private async readFile(absolute: string, maximumBytes: number): Promise<Buffer> {
    let info: Stats;
    try {
      info = await lstat(absolute);
    } catch (error) {
      if (isErrnoError(error, "ENOENT") || isErrnoError(error, "ENOTDIR")) {
        fail("NOT_FOUND", "File does not exist.", error);
      }
      fail("FILE_READ_FAILED", "File could not be inspected.", error);
    }

    if (!info.isFile()) {
      fail("NOT_A_FILE", "Path is not a regular file.");
    }
    if (info.size > maximumBytes) {
      fail("FILE_TOO_LARGE", "File exceeds the configured maximum size.");
    }

    let buffer: Buffer;
    try {
      buffer = await readFile(absolute);
    } catch (error) {
      if (isErrnoError(error, "ENOENT") || isErrnoError(error, "ENOTDIR")) {
        fail("NOT_FOUND", "File does not exist.", error);
      }
      if (isErrnoError(error, "EACCES") || isErrnoError(error, "EPERM")) {
        fail("PERMISSION_DENIED", "File could not be read due to permissions.", error);
      }
      fail("FILE_READ_FAILED", "File could not be read.", error);
    }

    if (buffer.length > maximumBytes) {
      fail("FILE_TOO_LARGE", "File exceeds the configured maximum size.");
    }
    return buffer;
  }

  private async requireParentDirectory(absolute: string): Promise<void> {
    try {
      const info = await lstat(dirname(absolute));
      if (!info.isDirectory()) {
        fail("NOT_A_DIRECTORY", "The parent path is not a directory.");
      }
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      if (isErrnoError(error, "ENOENT") || isErrnoError(error, "ENOTDIR")) {
        fail("NOT_FOUND", "The parent directory does not exist.", error);
      }
      fail("INVALID_PATH", "The parent directory could not be inspected.", error);
    }
  }

  private async ensureParentDirectories(
    workspace: ResolvedWorkspace,
    relativePath: string,
  ): Promise<void> {
    const segments = relativePath.split("/");
    segments.pop();
    if (segments.length === 0) return;

    let currentRelative = "";
    for (const segment of segments) {
      currentRelative = currentRelative === "" ? segment : `${currentRelative}/${segment}`;

      // Check blocked paths and containment before creating anything.
      await resolveWorkspacePath(workspace, this.security, currentRelative, {
        allowMissing: true,
      });

      const absolute = join(workspace.root, ...currentRelative.split("/"));
      try {
        await mkdir(absolute);
      } catch (error) {
        if (!isErrnoError(error, "EEXIST")) {
          if (isErrnoError(error, "EACCES") || isErrnoError(error, "EPERM")) {
            fail("PERMISSION_DENIED", "A parent directory could not be created.", error);
          }
          fail("WRITE_FAILED", "A parent directory could not be created.", error);
        }
      }

      await resolveWorkspacePath(workspace, this.security, currentRelative, {
        requireDirectory: true,
      });
    }
  }

  /**
   * Writes a temporary file in the target directory, re-checks the target's
   * safety and hash, then renames the temporary file over the target. Windows
   * `rename` replaces an existing regular file.
   */
  private async commitFile(input: {
    workspace: ResolvedWorkspace;
    security: SecurityConfig;
    relative: string;
    content: Buffer;
    expectedHash: string | undefined;
    wasExisting: boolean;
    mode: number;
  }): Promise<{ created: boolean; sha256: string }> {
    const { workspace, security, relative, content, expectedHash, wasExisting, mode } = input;
    const hash = sha256(content);

    const current = await resolveWorkspacePath(workspace, security, relative, {
      allowMissing: true,
    });
    const temporary = join(
      dirname(current.absolute),
      `.agent-bridge-${process.pid}-${randomBytes(8).toString("hex")}.tmp`,
    );

    let handle: FileHandle | undefined;

    try {
      handle = await open(temporary, "wx", 0o600);
      await handle.writeFile(content);
      await handle.sync();
      await handle.close();
      handle = undefined;

      try {
        await chmod(temporary, mode);
      } catch {
        // Mode preservation is best effort (notably on Windows).
      }

      const rechecked = await resolveWorkspacePath(workspace, security, relative, {
        allowMissing: true,
      });

      let targetInfo: Stats | undefined;
      try {
        targetInfo = await lstat(rechecked.absolute);
      } catch (error) {
        if (!isErrnoError(error, "ENOENT") && !isErrnoError(error, "ENOTDIR")) throw error;
      }

      if (wasExisting) {
        if (targetInfo === undefined || !targetInfo.isFile()) {
          throw hashMismatch(undefined);
        }
        if (targetInfo.size > this.security.maxFileBytes) {
          fail("FILE_TOO_LARGE", "The existing file exceeds the configured maximum file size.");
        }
        const existing = await readFile(rechecked.absolute);
        const actual = sha256(existing);
        if (expectedHash === undefined || actual !== expectedHash) {
          throw hashMismatch(actual);
        }
      } else if (targetInfo !== undefined) {
        let actual: string | undefined;
        if (targetInfo.isFile() && targetInfo.size <= this.security.maxFileBytes) {
          try {
            actual = sha256(await readFile(rechecked.absolute));
          } catch {
            actual = undefined;
          }
        }
        throw hashMismatch(actual);
      }

      await rename(temporary, rechecked.absolute);
      return { created: !wasExisting, sha256: hash };
    } catch (error) {
      if (handle !== undefined) {
        try {
          await handle.close();
        } catch {
          // Best-effort close before unlinking.
        }
      }
      try {
        await unlink(temporary);
      } catch {
        // The temporary file may already have been renamed or removed.
      }

      if (error instanceof BridgeError) throw error;
      if (isErrnoError(error, "EACCES") || isErrnoError(error, "EPERM")) {
        fail("PERMISSION_DENIED", "The file could not be written due to permissions.", error);
      }
      if (isErrnoError(error, "ENOENT") || isErrnoError(error, "ENOTDIR")) {
        fail("NOT_FOUND", "The target directory does not exist.", error);
      }
      fail("WRITE_FAILED", "The file could not be written.", error);
    }
  }
}
