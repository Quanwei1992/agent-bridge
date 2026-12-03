import { posix, win32 } from "node:path";
import type { SecurityConfig } from "../../config/schema.js";
import {
  assertPermission,
  resolveWorkspacePath,
  type WorkspaceManager,
} from "../../core/workspace/index.js";
import { BridgeError } from "../../shared/errors.js";
import type { FileService } from "../filesystem/file-service.js";
import type { GitService } from "../git/git-service.js";
import type { GitStatusResult } from "../git/types.js";
import {
  CONTEXT_DEFAULT_MAX_BYTES,
  CONTEXT_MAX_EXPLICIT_FILES,
  CONTEXT_MAX_TASKS,
  type ContextAgentInfo,
  type ContextFile,
  type ContextFileError,
  type ContextFileKind,
  type ContextFileSource,
  type ContextGitError,
  type ContextInput,
  type ContextResult,
  type ContextServiceOptions,
  type ContextTask,
  type ContextWorkspaceSummary,
} from "./types.js";

const CURSOR_VERSION = 1;
const MAX_CURSOR_LENGTH = 256;
const MAX_CURSOR_INDEX = 10_000;
const MAX_INSTRUCTION_DIRECTORIES = 64;
const MAX_READ_LINES = 2_000;

interface Candidate {
  readonly path: string;
  readonly kind: ContextFileKind;
  readonly source: ContextFileSource;
}

type ReadOutcome =
  | { readonly kind: "file"; readonly file: ContextFile }
  | { readonly kind: "error"; readonly error: ContextFileError }
  | { readonly kind: "missing" };

interface PageResult {
  readonly files: ContextFile[];
  readonly fileErrors: ContextFileError[];
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly nextIndex: number | undefined;
}

function fail(code: string, message: string): never {
  throw new BridgeError(message, { code });
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== undefined && (code < 0x20 || code === 0x7f)) return true;
  }
  return false;
}

function isAbsolutePathLike(value: string): boolean {
  const trimmed = value.trim();
  return (
    posix.isAbsolute(trimmed) ||
    win32.isAbsolute(trimmed) ||
    /^[A-Za-z]:/.test(trimmed) ||
    /^file:/i.test(trimmed) ||
    trimmed.startsWith("~")
  );
}

function normalizeExplicitPath(value: string): string {
  const withSlashes = value.trim().replaceAll("\\", "/");
  const normalized = posix.normalize(withSlashes);
  return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

function candidateKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function directorySource(directory: string, target: string): ContextFileSource {
  if (directory === ".") return "root";
  if (directory === target) return "target";
  return "ancestor";
}

function instructionDirectories(target: string): string[] {
  if (target === ".") return ["."];

  const directories = ["."];
  let current = "";
  for (const segment of target.split("/")) {
    current = current === "" ? segment : `${current}/${segment}`;
    directories.push(current);
  }

  if (directories.length <= MAX_INSTRUCTION_DIRECTORIES) return directories;

  return [directories[0] ?? ".", ...directories.slice(-(MAX_INSTRUCTION_DIRECTORIES - 1))];
}

function encodeCursor(index: number): string {
  return Buffer.from(JSON.stringify({ v: CURSOR_VERSION, index }), "utf8").toString("base64");
}

function invalidCursor(): BridgeError {
  return new BridgeError("The context cursor is invalid or expired.", { code: "INVALID_CURSOR" });
}

function decodeCursor(value: string): number {
  if (value.length === 0 || value.length > MAX_CURSOR_LENGTH) throw invalidCursor();

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
  } catch {
    throw invalidCursor();
  }

  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw invalidCursor();
  }

  const record = payload as { readonly v?: unknown; readonly index?: unknown };
  if (
    record.v !== CURSOR_VERSION ||
    typeof record.index !== "number" ||
    !Number.isSafeInteger(record.index) ||
    record.index < 0 ||
    record.index > MAX_CURSOR_INDEX
  ) {
    throw invalidCursor();
  }

  return record.index;
}

/** Returns a prefix no longer than `maxBytes` without splitting a UTF-8 sequence. */
function sliceUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";

  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maxBytes) return value;

  let end = maxBytes;
  while (end > 0) {
    const byte = buffer[end];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    end -= 1;
  }

  return buffer.subarray(0, end).toString("utf8");
}

function contextByteLimit(security: SecurityConfig, requested: number | undefined): number {
  const maximum = Math.max(1, security.maxOutputBytes);

  if (requested !== undefined) {
    if (!Number.isSafeInteger(requested) || requested < 1) {
      fail("INVALID_ARGUMENT", "maxBytes must be a positive integer.");
    }
    return Math.min(requested, maximum);
  }

  const configured = (security as SecurityConfig & { readonly maxContextBytes?: unknown })
    .maxContextBytes;
  const fallback =
    typeof configured === "number" && Number.isSafeInteger(configured) && configured > 0
      ? configured
      : CONTEXT_DEFAULT_MAX_BYTES;

  return Math.min(fallback, maximum);
}

function validateExplicitFiles(files: readonly string[] | undefined): string[] {
  if (files === undefined) return [];
  if (!Array.isArray(files)) {
    fail("INVALID_ARGUMENT", "files must be an array of workspace-relative paths.");
  }
  if (files.length > CONTEXT_MAX_EXPLICIT_FILES) {
    fail("INVALID_ARGUMENT", `files must contain at most ${CONTEXT_MAX_EXPLICIT_FILES} entries.`);
  }

  const normalized: string[] = [];
  for (const value of files) {
    if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
      fail("INVALID_ARGUMENT", "Each files entry must be a non-empty path without NUL characters.");
    }
    if (hasControlCharacters(value)) {
      fail("INVALID_ARGUMENT", "Each files entry must not contain control characters.");
    }
    if (isAbsolutePathLike(value)) {
      fail("INVALID_PATH", "Explicit file paths must be relative to the workspace root.");
    }
    normalized.push(normalizeExplicitPath(value));
  }

  return normalized;
}

function sanitizeAgentInfo(agents: ContextAgentInfo[]): ContextAgentInfo[] {
  const result: ContextAgentInfo[] = [];
  if (!Array.isArray(agents)) return result;

  for (const value of agents) {
    if (typeof value !== "object" || value === null) continue;

    const agent = value as Partial<ContextAgentInfo>;
    if (
      typeof agent.id !== "string" ||
      typeof agent.name !== "string" ||
      (agent.mode !== "plan" && agent.mode !== "build") ||
      typeof agent.enabled !== "boolean"
    ) {
      continue;
    }

    result.push({
      id: agent.id,
      name: agent.name,
      mode: agent.mode,
      enabled: agent.enabled,
      ...(typeof agent.available === "boolean" ? { available: agent.available } : {}),
    });
  }

  return result;
}

function sanitizeTasks(tasks: ContextTask[]): ContextTask[] {
  const result: ContextTask[] = [];
  if (!Array.isArray(tasks)) return result;

  for (const value of tasks) {
    if (result.length >= CONTEXT_MAX_TASKS) break;
    if (typeof value !== "object" || value === null) continue;

    const task = value as Partial<ContextTask>;
    if (
      typeof task.taskId !== "string" ||
      typeof task.status !== "string" ||
      typeof task.createdAt !== "string"
    ) {
      continue;
    }

    result.push({
      taskId: task.taskId,
      status: task.status,
      createdAt: task.createdAt,
    });
  }

  return result;
}

function gitStatusError(error: unknown): ContextGitError {
  if (error instanceof BridgeError) return { code: error.code, message: error.message };
  return { code: "GIT_STATUS_FAILED", message: "Git status could not be read." };
}

/**
 * Bounded, read-only workspace context. All file access goes through
 * FileService, so path safety, blocked paths, binary/size limits, and
 * permissions apply. Instruction and README content is treated as opaque data.
 */
export class ContextService {
  private readonly workspaceManager: WorkspaceManager;
  private readonly fileService: FileService;
  private readonly gitService: GitService | undefined;
  private readonly security: SecurityConfig;
  private readonly getAgentInfo: (() => ContextAgentInfo[]) | undefined;
  private readonly getTasks: ((workspaceId: string) => ContextTask[]) | undefined;

  constructor(options: ContextServiceOptions) {
    this.workspaceManager = options.workspaceManager;
    this.fileService = options.fileService;
    this.gitService = options.gitService;
    this.security = options.security;
    this.getAgentInfo = options.getAgentInfo;
    this.getTasks = options.getTasks;
  }

  async getContext(workspaceId: string, input: ContextInput = {}): Promise<ContextResult> {
    const workspace = await this.workspaceManager.require(workspaceId);
    assertPermission(workspace, "filesystem", "read");

    const target = await resolveWorkspacePath(workspace, this.security, input.path ?? ".", {
      allowRoot: true,
      requireDirectory: true,
    });
    const maxBytes = contextByteLimit(this.security, input.maxBytes);
    const explicit = validateExplicitFiles(input.files);
    const candidates = await this.collectCandidates(workspaceId, target.relative, input, explicit);

    const cursor = input.cursor;
    const firstPage = cursor === undefined;
    const startIndex = cursor === undefined ? 0 : decodeCursor(cursor);
    const page = await this.readPage(workspaceId, candidates, startIndex, maxBytes);

    let workspaceSummary: ContextWorkspaceSummary | undefined;
    let gitStatus: GitStatusResult | undefined;
    let gitError: ContextGitError | undefined;
    let agentInfo: ContextAgentInfo[] | undefined;
    let tasks: ContextTask[] | undefined;

    if (firstPage) {
      const summary = this.workspaceManager.list().find((entry) => entry.id === workspaceId);
      if (summary !== undefined) {
        workspaceSummary = {
          id: summary.id,
          name: summary.name,
          rootLabel: summary.rootLabel,
          permissions: workspace.permissions,
        };
      }
      if (input.includeGitStatus !== false && this.gitService !== undefined) {
        try {
          gitStatus = await this.gitService.status(workspaceId);
        } catch (error) {
          gitError = gitStatusError(error);
        }
      }

      if (this.getAgentInfo !== undefined) {
        agentInfo = sanitizeAgentInfo(this.getAgentInfo());
      }

      if (input.includeTasks !== false && this.getTasks !== undefined) {
        tasks = sanitizeTasks(this.getTasks(workspaceId));
      }
    }

    return {
      workspaceId,
      path: target.relative,
      ...(workspaceSummary === undefined ? {} : { workspace: workspaceSummary }),
      files: page.files,
      fileErrors: page.fileErrors,
      truncated: page.truncated,
      totalBytes: page.totalBytes,
      ...(page.nextIndex === undefined ? {} : { nextCursor: encodeCursor(page.nextIndex) }),
      ...(gitStatus === undefined ? {} : { gitStatus }),
      ...(gitError === undefined ? {} : { gitError }),
      ...(agentInfo === undefined ? {} : { agentInfo }),
      ...(tasks === undefined ? {} : { tasks }),
    };
  }

  private async collectCandidates(
    workspaceId: string,
    target: string,
    input: ContextInput,
    explicit: readonly string[],
  ): Promise<Candidate[]> {
    const candidates: Candidate[] = [];
    const seen = new Set<string>();

    const add = (path: string, kind: ContextFileKind, source: ContextFileSource): void => {
      const key = candidateKey(path);
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push({ path, kind, source });
    };

    if (input.includeInstructions !== false) {
      for (const directory of instructionDirectories(target)) {
        const found = await this.findNamedFile(workspaceId, directory, "AGENTS.md");
        if (found !== undefined) {
          add(found, "instructions", directorySource(directory, target));
        }
      }
    }

    if (input.includeReadme !== false) {
      const rootReadme = await this.findNamedFile(workspaceId, ".", "README.md");
      if (rootReadme !== undefined) add(rootReadme, "readme", "root");

      if (target !== ".") {
        const targetReadme = await this.findNamedFile(workspaceId, target, "README.md");
        if (targetReadme !== undefined) add(targetReadme, "readme", "target");
      }
    }

    for (const path of explicit) add(path, "explicit", "explicit");

    return candidates;
  }

  /**
   * Looks up a fixed file name in one directory. On Windows a lowercase
   * fallback is tried only when the exact name is missing. Disappeared files
   * are skipped; other lookup failures are deferred to the read so they can be
   * reported as per-file errors.
   */
  private async findNamedFile(
    workspaceId: string,
    directory: string,
    name: string,
  ): Promise<string | undefined> {
    const names = process.platform === "win32" ? [name, name.toLowerCase()] : [name];

    for (const candidateName of names) {
      const path = directory === "." ? candidateName : `${directory}/${candidateName}`;
      try {
        const info = await this.fileService.stat(workspaceId, {
          path,
          includeHash: false,
        });
        return info.type === "file" ? path : undefined;
      } catch (error) {
        if (error instanceof BridgeError && error.code === "NOT_FOUND") continue;
        if (error instanceof BridgeError) return path;
        throw error;
      }
    }

    return undefined;
  }

  private async readPage(
    workspaceId: string,
    candidates: readonly Candidate[],
    startIndex: number,
    maxBytes: number,
  ): Promise<PageResult> {
    const files: ContextFile[] = [];
    const fileErrors: ContextFileError[] = [];
    let used = 0;
    let index = startIndex;
    let stopped = false;
    let contentTruncated = false;

    while (index < candidates.length) {
      const candidate = candidates[index];
      if (candidate === undefined) break;

      const outcome = await this.readCandidate(workspaceId, candidate);

      if (outcome.kind === "missing") {
        index += 1;
        continue;
      }

      if (outcome.kind === "error") {
        fileErrors.push(outcome.error);
        index += 1;
        continue;
      }

      const contentBytes = Buffer.byteLength(outcome.file.content, "utf8");
      const remaining = maxBytes - used;

      if (contentBytes > remaining) {
        // A page always makes progress: if nothing else fit, include a bounded
        // prefix of the first file instead of returning a cursor that repeats.
        if (files.length === 0 && fileErrors.length === 0 && remaining > 0) {
          const prefix = sliceUtf8(outcome.file.content, remaining);
          files.push({ ...outcome.file, content: prefix, truncated: true });
          used += Buffer.byteLength(prefix, "utf8");
          contentTruncated = true;
          index += 1;
          continue;
        }

        stopped = true;
        break;
      }

      files.push(outcome.file);
      used += contentBytes;
      contentTruncated = contentTruncated || outcome.file.truncated;
      index += 1;
    }

    const nextIndex = stopped && index < candidates.length ? index : undefined;

    return {
      files,
      fileErrors,
      totalBytes: used,
      truncated: contentTruncated || nextIndex !== undefined,
      nextIndex,
    };
  }

  private async readCandidate(workspaceId: string, candidate: Candidate): Promise<ReadOutcome> {
    try {
      const info = await this.fileService.stat(workspaceId, {
        path: candidate.path,
        includeHash: false,
      });

      if (info.type !== "file") {
        return {
          kind: "error",
          error: {
            path: candidate.path,
            code: "NOT_A_FILE",
            message: "Path is not a regular file.",
          },
        };
      }

      const read = await this.fileService.read(workspaceId, {
        path: candidate.path,
        maxLines: MAX_READ_LINES,
      });

      return {
        kind: "file",
        file: {
          relativePath: read.path,
          kind: candidate.kind,
          content: read.content,
          sha256: read.sha256,
          size: info.size,
          truncated: read.truncated,
          source: candidate.source,
        },
      };
    } catch (error) {
      if (error instanceof BridgeError) {
        if (error.code === "NOT_FOUND" && candidate.kind !== "explicit") {
          return { kind: "missing" };
        }
        return {
          kind: "error",
          error: {
            path: candidate.path,
            code: error.code,
            message: error.message,
          },
        };
      }

      return {
        kind: "error",
        error: {
          path: candidate.path,
          code: "CONTEXT_FILE_FAILED",
          message: "File could not be included in the context.",
        },
      };
    }
  }
}
