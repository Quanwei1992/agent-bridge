import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { SecurityConfig } from "../../config/schema.js";
import {
  assertPermission,
  type ResolvedWorkspace,
  resolveWorkspacePath,
  type WorkspaceManager,
} from "../../core/workspace/index.js";
import { BridgeError } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { sha256, splitLinesWithEndings } from "../filesystem/internal.js";
import { type RunCommandResult, runCommand } from "../process/run.js";
import type {
  GitBranchInfo,
  GitBranchListResult,
  GitDiffInput,
  GitDiffResult,
  GitLogCommit,
  GitLogInput,
  GitLogResult,
  GitRefType,
  GitServiceOptions,
  GitShowInput,
  GitShowResult,
  GitStatusFile,
  GitStatusResult,
} from "./types.js";

const SHA1_EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const LOG_FORMAT = "%H%x00%an%x00%aI%x00%s";
const BRANCH_FORMAT = "%(refname)%00%(objectname)%00%(objecttype)%00%(upstream:short)";
const GIT_TIMEOUT_MS = 10_000;
const MAX_DIFF_BYTES = 1_048_576;
const MAX_LOG_COUNT = 100;
const DEFAULT_LOG_COUNT = 20;
const MAX_DIFF_PATHS = 20;
const MAX_REF_LENGTH = 200;
const MAX_AUTHOR_LENGTH = 200;
const MAX_CURSOR_LENGTH = 4_096;
const MAX_SHOW_LINES = 2_000;
const DEFAULT_SHOW_LINES = 200;
const MAX_BRANCH_ENTRIES = 500;
const GIT_OID_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const REF_TYPE_ORDER: Record<GitRefType, number> = {
  branch: 0,
  remote: 1,
  tag: 2,
};

/**
 * Environment variables that are safe to pass to Git. Everything beginning
 * with `GIT_` is intentionally excluded; the safe Git variables are set below.
 */
const GIT_ENV_ALLOWLIST = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER",
]);

function safeGitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && GIT_ENV_ALLOWLIST.has(key.toUpperCase())) {
      env[key] = value;
    }
  }

  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_PAGER = "cat";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_LITERAL_PATHSPECS = "1";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_ATTR_NOSYSTEM = "1";
  // Never read user-global config even if a home variable leaks through.
  env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";

  return env;
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function gitFailed(message: string, cause?: unknown): BridgeError {
  return cause === undefined
    ? new BridgeError(message, { code: "GIT_COMMAND_FAILED" })
    : new BridgeError(message, { code: "GIT_COMMAND_FAILED", cause });
}

function notRepository(): BridgeError {
  return new BridgeError("The workspace is not a Git repository.", {
    code: "NOT_A_GIT_REPOSITORY",
  });
}

function rootMismatch(): BridgeError {
  return new BridgeError("The workspace is not the root of its Git repository.", {
    code: "GIT_ROOT_MISMATCH",
  });
}

function outputTooLarge(): BridgeError {
  return new BridgeError("Git output exceeds the configured limit.", {
    code: "GIT_OUTPUT_TOO_LARGE",
  });
}

function invalidArgument(message: string): BridgeError {
  return new BridgeError(message, { code: "INVALID_ARGUMENT" });
}

function invalidRef(): BridgeError {
  return new BridgeError("The Git reference is invalid.", { code: "INVALID_REF" });
}

function invalidCursor(): BridgeError {
  return new BridgeError("The Git log cursor is invalid.", { code: "INVALID_CURSOR" });
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== undefined && (code < 0x20 || code === 0x7f)) return true;
  }
  return false;
}

function integerOption(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new BridgeError("Option must be a positive integer.", { code: "INVALID_ARGUMENT" });
  }
  return Math.min(value, maximum);
}

interface BranchInfo {
  readonly branch: string;
  readonly ahead?: number;
  readonly behind?: number;
}

function parseBranchHeader(header: string): BranchInfo {
  let rest = header.startsWith("## ") ? header.slice(3) : header;

  if (rest.startsWith("No commits yet on ")) {
    return { branch: rest.slice("No commits yet on ".length).trim() || "HEAD" };
  }

  if (rest === "HEAD (no branch)") {
    return { branch: "HEAD" };
  }

  let ahead: number | undefined;
  let behind: number | undefined;
  const bracket = rest.match(/ \[([^\]]*)\]\s*$/);
  if (bracket !== null) {
    const details = bracket[1] ?? "";
    const aheadMatch = details.match(/\bahead (\d+)/);
    const behindMatch = details.match(/\bbehind (\d+)/);
    if (aheadMatch?.[1] !== undefined) ahead = Number(aheadMatch[1]);
    if (behindMatch?.[1] !== undefined) behind = Number(behindMatch[1]);
    rest = rest.slice(0, bracket.index).trimEnd();
  }

  const separator = rest.indexOf("...");
  const branch = separator >= 0 ? rest.slice(0, separator) : rest;
  return {
    branch: branch.length > 0 ? branch : "HEAD",
    ...(ahead === undefined ? {} : { ahead }),
    ...(behind === undefined ? {} : { behind }),
  };
}

function parseStatus(raw: string): { branch: BranchInfo; files: GitStatusFile[] } {
  const tokens = raw.split("\0");
  let index = 0;
  let branch: BranchInfo = { branch: "HEAD" };

  if (tokens[0]?.startsWith("## ")) {
    branch = parseBranchHeader(tokens[0]);
    index = 1;
  }

  const files: GitStatusFile[] = [];
  for (; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined || token.length === 0) continue;

    const indexStatus = token[0] ?? " ";
    const worktreeStatus = token[1] ?? " ";
    const path = token[2] === " " ? token.slice(3) : token.slice(2);

    let origPath: string | undefined;
    if (
      indexStatus === "R" ||
      indexStatus === "C" ||
      worktreeStatus === "R" ||
      worktreeStatus === "C"
    ) {
      index += 1;
      const oldPath = tokens[index];
      if (oldPath !== undefined && oldPath.length > 0) origPath = oldPath;
    }

    files.push({
      path,
      index: indexStatus,
      worktree: worktreeStatus,
      ...(origPath === undefined ? {} : { origPath }),
    });
  }

  return { branch, files };
}

function parseLog(
  raw: string,
  outputTruncated: boolean,
): {
  commits: GitLogCommit[];
  truncated: boolean;
} {
  const tokens = raw.split("\0");
  if (tokens.length > 0 && tokens[tokens.length - 1] === "") tokens.pop();

  const commits: GitLogCommit[] = [];
  const complete = Math.floor(tokens.length / 4);
  for (let index = 0; index < complete; index += 1) {
    const base = index * 4;
    commits.push({
      hash: tokens[base] ?? "",
      author: tokens[base + 1] ?? "",
      date: tokens[base + 2] ?? "",
      subject: tokens[base + 3] ?? "",
    });
  }

  return {
    commits,
    truncated: outputTruncated || tokens.length % 4 !== 0,
  };
}

function compareRefs(left: GitBranchInfo, right: GitBranchInfo): number {
  const typeOrder = REF_TYPE_ORDER[left.type] - REF_TYPE_ORDER[right.type];
  if (typeOrder !== 0) return typeOrder;
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

function parseBranchList(raw: string): {
  branches: GitBranchInfo[];
  tags: GitBranchInfo[];
  total: number;
} {
  const branches: GitBranchInfo[] = [];
  const tags: GitBranchInfo[] = [];

  for (const line of raw.split("\n")) {
    if (line.length === 0) continue;
    const fields = line.split("\0");
    if (fields.length !== 4) continue;

    const refname = fields[0] ?? "";
    const oid = fields[1] ?? "";
    const objectType = fields[2] ?? "";
    const upstream = fields[3] ?? "";
    if (!GIT_OID_PATTERN.test(oid)) continue;

    let name: string;
    let type: GitRefType;

    if (refname.startsWith("refs/heads/")) {
      if (objectType !== "commit") continue;
      name = refname.slice("refs/heads/".length);
      type = "branch";
    } else if (refname.startsWith("refs/remotes/")) {
      if (objectType !== "commit") continue;
      name = refname.slice("refs/remotes/".length);
      type = "remote";
    } else if (refname.startsWith("refs/tags/")) {
      if (objectType !== "commit" && objectType !== "tag") continue;
      name = refname.slice("refs/tags/".length);
      type = "tag";
    } else {
      continue;
    }

    if (name.length === 0) continue;
    // HEAD refs (notably `refs/remotes/<remote>/HEAD`) are symbolic and may
    // dangle; they are not useful branch entries.
    if (type !== "tag" && (name === "HEAD" || name.endsWith("/HEAD"))) continue;

    const info: GitBranchInfo = {
      name,
      oid,
      type,
      ...(upstream.length === 0 ? {} : { upstream }),
    };
    if (type === "tag") tags.push(info);
    else branches.push(info);
  }

  branches.sort(compareRefs);
  tags.sort(compareRefs);
  return { branches, tags, total: branches.length + tags.length };
}

interface LogCursor {
  readonly offset: number;
  readonly ref: string;
}

function encodeLogCursor(offset: number, ref: string): string {
  return Buffer.from(JSON.stringify({ v: 1, offset, ref }), "utf8").toString("base64");
}

function parseLogCursor(value: string): LogCursor {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_CURSOR_LENGTH ||
    value.length % 4 !== 0 ||
    !BASE64_PATTERN.test(value)
  ) {
    throw invalidCursor();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
  } catch {
    throw invalidCursor();
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalidCursor();
  }

  const record = parsed as {
    readonly v?: unknown;
    readonly offset?: unknown;
    readonly ref?: unknown;
  };

  if (record.v !== 1) throw invalidCursor();
  if (
    typeof record.offset !== "number" ||
    !Number.isSafeInteger(record.offset) ||
    record.offset < 0
  ) {
    throw invalidCursor();
  }
  if (typeof record.ref !== "string" || !GIT_OID_PATTERN.test(record.ref)) {
    throw invalidCursor();
  }

  return { offset: record.offset, ref: record.ref };
}

function validateAuthor(value: string): string {
  if (typeof value !== "string") {
    throw invalidArgument("author must be a string.");
  }
  if (value.length > MAX_AUTHOR_LENGTH) {
    throw invalidArgument(`author must be at most ${MAX_AUTHOR_LENGTH} characters.`);
  }
  if (value.startsWith("-")) {
    throw invalidArgument("author must not start with '-'.");
  }
  if (hasControlCharacters(value)) {
    throw invalidArgument("author must not contain control characters.");
  }
  return value;
}

/**
 * Read-only Git operations. The workspace must be the exact repository root;
 * parent repositories and nested repositories are rejected. Every command uses
 * a fixed argument array (`shell: false`), a sanitized environment, literal
 * pathspecs and an empty attribute source so repository-configured filters
 * cannot execute.
 *
 * Trade-off: using an empty attribute source also disables legitimate eol,
 * working-tree-encoding and diff attributes. For untrusted repositories,
 * preventing arbitrary filter execution is more important than attribute
 * fidelity.
 */
export class GitService {
  private readonly workspaceManager: WorkspaceManager;
  private readonly security: SecurityConfig;
  private readonly logger: Logger | undefined;

  constructor(options: GitServiceOptions) {
    this.workspaceManager = options.workspaceManager;
    this.security = options.security;
    this.logger = options.logger;
  }

  async status(workspaceId: string): Promise<GitStatusResult> {
    const { workspace, emptyTree } = await this.prepare(workspaceId);
    const result = await this.runGit(
      workspace,
      this.baseArgs(emptyTree, [
        "status",
        "--porcelain=v1",
        "-z",
        "--branch",
        "--untracked-files=normal",
        "--ignore-submodules=all",
      ]),
      this.security.maxOutputBytes,
    );

    if (result.timedOut) throw gitFailed("Git status timed out.");
    if (result.stdoutTruncated) throw outputTooLarge();
    if (result.exitCode !== 0) throw gitFailed("Git status failed.");

    const parsed = parseStatus(result.stdout);
    this.logger?.debug("git.status", {
      workspaceId,
      branch: parsed.branch.branch,
      files: parsed.files.length,
    });

    return {
      workspaceId,
      branch: parsed.branch.branch,
      ...(parsed.branch.ahead === undefined ? {} : { ahead: parsed.branch.ahead }),
      ...(parsed.branch.behind === undefined ? {} : { behind: parsed.branch.behind }),
      files: parsed.files,
    };
  }

  async diff(workspaceId: string, input: GitDiffInput): Promise<GitDiffResult> {
    const { workspace, emptyTree } = await this.prepare(workspaceId);
    const maxBytes = Math.min(
      integerOption(input.maxBytes, this.security.maxOutputBytes, MAX_DIFF_BYTES),
      this.security.maxOutputBytes,
    );
    const staged = input.staged === true;
    const statOnly = input.statOnly === true;
    const fromInput = input.from;
    const toInput = input.to;

    if (staged && (fromInput !== undefined || toInput !== undefined)) {
      throw invalidArgument("staged cannot be combined with from/to.");
    }
    if ((fromInput === undefined) !== (toInput === undefined)) {
      throw invalidArgument("from and to must be provided together.");
    }

    const pathspecs = await this.resolveDiffPaths(workspace, input.path, input.paths);
    const gitPath = input.path === undefined ? undefined : pathspecs[0];

    let fromOid: string | undefined;
    let toOid: string | undefined;
    if (fromInput !== undefined && toInput !== undefined) {
      fromOid = await this.resolveCommitRef(workspace, emptyTree, fromInput);
      toOid = await this.resolveCommitRef(workspace, emptyTree, toInput);
    }

    const args = [
      "diff",
      ...(staged ? ["--cached"] : []),
      ...(fromOid === undefined || toOid === undefined ? [] : [fromOid, toOid]),
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--ignore-submodules=all",
      ...(statOnly ? ["--stat"] : []),
      ...(pathspecs.length === 0 ? [] : ["--", ...pathspecs]),
    ];

    const result = await this.runGit(workspace, this.baseArgs(emptyTree, args), maxBytes);
    if (result.timedOut) throw gitFailed("Git diff timed out.");
    if (result.exitCode !== 0 && !result.stdoutTruncated) throw gitFailed("Git diff failed.");

    this.logger?.debug("git.diff", {
      workspaceId,
      path: gitPath,
      paths: pathspecs.length,
      staged,
      statOnly,
      from: fromOid,
      to: toOid,
      truncated: result.stdoutTruncated,
    });

    return {
      workspaceId,
      ...(gitPath === undefined ? {} : { path: gitPath }),
      staged,
      diff: result.stdout,
      truncated: result.stdoutTruncated,
      ...(statOnly ? { statOnly: true } : {}),
    };
  }

  async show(workspaceId: string, input: GitShowInput): Promise<GitShowResult> {
    const { workspace, emptyTree } = await this.prepare(workspaceId);
    const startLine = integerOption(input.startLine, 1, Number.MAX_SAFE_INTEGER);
    const maxLines = integerOption(input.maxLines, DEFAULT_SHOW_LINES, MAX_SHOW_LINES);
    const oid = await this.resolveCommitRef(workspace, emptyTree, input.ref);
    const gitPath = await this.resolveShowPath(workspace, input.path);
    const result = await this.runGit(
      workspace,
      this.baseArgs(emptyTree, ["show", "--no-ext-diff", "--no-textconv", `${oid}:${gitPath}`]),
      this.security.maxOutputBytes,
    );

    if (result.timedOut) throw gitFailed("Git show timed out.");
    if (result.stdoutTruncated) throw outputTooLarge();
    if (result.exitCode !== 0) throw gitFailed("Git show failed.");

    if (result.stdout.includes("\0")) {
      this.logger?.debug("git.show", {
        workspaceId,
        path: gitPath,
        binary: true,
      });
      return {
        workspaceId,
        ref: oid,
        path: gitPath,
        binary: true,
        truncated: false,
      };
    }

    const buffer = Buffer.from(result.stdout, "utf8");
    const lines = splitLinesWithEndings(result.stdout);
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
        const candidate = `${selectedContent}${line.text}${line.ending}`;
        if (Buffer.byteLength(candidate, "utf8") > this.security.maxOutputBytes) {
          truncated = true;
          break;
        }
        selectedContent = candidate;
        selected += 1;
      }
    }

    const endLine = selected > 0 ? startLine + selected - 1 : startLine - 1;

    this.logger?.debug("git.show", {
      workspaceId,
      path: gitPath,
      binary: false,
      startLine,
      endLine,
      totalLines,
      size: buffer.length,
      truncated,
    });

    return {
      workspaceId,
      ref: oid,
      path: gitPath,
      binary: false,
      content: selectedContent,
      startLine,
      endLine,
      totalLines,
      size: buffer.length,
      sha256: sha256(buffer),
      truncated,
    };
  }

  async log(workspaceId: string, input: GitLogInput): Promise<GitLogResult> {
    const { workspace, emptyTree } = await this.prepare(workspaceId);
    const maxCount = integerOption(input.maxCount, DEFAULT_LOG_COUNT, MAX_LOG_COUNT);
    const gitPath =
      input.path === undefined ? undefined : await this.resolveGitPath(workspace, input.path);
    const author = input.author === undefined ? undefined : validateAuthor(input.author);
    const cursor = input.cursor === undefined ? undefined : parseLogCursor(input.cursor);

    let oid: string;
    if (input.ref !== undefined) {
      oid = await this.resolveCommitRef(workspace, emptyTree, input.ref);
      if (cursor !== undefined && cursor.ref !== oid) throw invalidCursor();
    } else if (cursor !== undefined) {
      try {
        oid = await this.resolveCommitRef(workspace, emptyTree, cursor.ref);
      } catch {
        throw invalidCursor();
      }
    } else {
      try {
        oid = await this.resolveCommitRef(workspace, emptyTree, "HEAD");
      } catch (error) {
        // Preserve the original error code when the default ref cannot be
        // resolved (for example, a repository with no commits yet).
        if (error instanceof BridgeError && error.code === "INVALID_REF") {
          throw gitFailed("Git log failed.");
        }
        throw error;
      }
    }

    const offset = cursor?.offset ?? 0;
    const args = [
      "log",
      "-z",
      "--no-show-signature",
      "--no-color",
      "--ignore-submodules=all",
      "--no-ext-diff",
      "--no-textconv",
      `--format=${LOG_FORMAT}`,
      `--max-count=${maxCount}`,
      ...(offset > 0 ? [`--skip=${offset}`] : []),
      ...(author === undefined ? [] : ["--fixed-strings", `--author=${author}`]),
      oid,
      ...(gitPath === undefined ? [] : ["--", gitPath]),
    ];

    const result = await this.runGit(
      workspace,
      this.baseArgs(emptyTree, args),
      this.security.maxOutputBytes,
    );
    if (result.timedOut) throw gitFailed("Git log timed out.");
    if (result.exitCode !== 0 && !result.stdoutTruncated) throw gitFailed("Git log failed.");

    const parsed = parseLog(result.stdout, result.stdoutTruncated);
    const nextOffset = offset + maxCount;
    const nextCursor =
      parsed.commits.length === maxCount && !parsed.truncated && Number.isSafeInteger(nextOffset)
        ? encodeLogCursor(nextOffset, oid)
        : undefined;

    this.logger?.debug("git.log", {
      workspaceId,
      path: gitPath,
      commits: parsed.commits.length,
      truncated: parsed.truncated,
      offset,
      authorFilter: author !== undefined,
    });

    return {
      workspaceId,
      ...(gitPath === undefined ? {} : { path: gitPath }),
      commits: parsed.commits,
      truncated: parsed.truncated,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  }

  async branchList(workspaceId: string): Promise<GitBranchListResult> {
    const { workspace, emptyTree } = await this.prepare(workspaceId);
    const result = await this.runGit(
      workspace,
      this.baseArgs(emptyTree, [
        "for-each-ref",
        `--format=${BRANCH_FORMAT}`,
        "refs/heads",
        "refs/remotes",
        "refs/tags",
      ]),
      this.security.maxOutputBytes,
    );

    if (result.timedOut) throw gitFailed("Git branch listing timed out.");
    if (result.stdoutTruncated) throw outputTooLarge();
    if (result.exitCode !== 0) throw gitFailed("Git branch listing failed.");

    const parsed = parseBranchList(result.stdout);
    const branches = parsed.branches.slice(0, MAX_BRANCH_ENTRIES);
    const tags = parsed.tags.slice(0, Math.max(0, MAX_BRANCH_ENTRIES - branches.length));
    const truncated = parsed.total > MAX_BRANCH_ENTRIES;

    this.logger?.debug("git.branchList", {
      workspaceId,
      branches: branches.length,
      tags: tags.length,
      truncated,
    });

    return {
      workspaceId,
      branches,
      tags,
      truncated,
    };
  }

  /**
   * Root commit OID of the workspace's Git repository. Desktop Handoff uses it
   * to recognize an OpenCode project shared by a Git worktree, where the
   * project canonical points at the main working tree but the project id is the
   * shared root commit. Returns `undefined` for a non-repository, a repository
   * without commits, a nested workspace, or when `git.read` is denied.
   *
   * This is an internal read-only metadata query; it is not exposed as an MCP
   * tool and follows the same fixed-argument, sanitized-environment rules.
   */
  async rootCommit(workspaceId: string): Promise<string | undefined> {
    try {
      const { workspace, emptyTree } = await this.prepare(workspaceId);
      const result = await this.runGit(
        workspace,
        this.baseArgs(emptyTree, ["rev-list", "--max-parents=0", "HEAD"]),
        1024,
        1024,
      );
      if (result.timedOut || result.stdoutTruncated || result.exitCode !== 0) return undefined;
      const oid = result.stdout.split("\n")[0]?.trim() ?? "";
      return /^[0-9a-f]{40,64}$/i.test(oid) ? oid.toLowerCase() : undefined;
    } catch {
      return undefined;
    }
  }

  private async prepare(
    workspaceId: string,
  ): Promise<{ workspace: ResolvedWorkspace; emptyTree: string }> {
    const workspace = await this.workspaceManager.require(workspaceId);
    assertPermission(workspace, "git", "read");
    await this.verifyRepositoryRoot(workspace);
    const emptyTree = await this.emptyTreeOid(workspace);
    return { workspace, emptyTree };
  }

  private async verifyRepositoryRoot(workspace: ResolvedWorkspace): Promise<void> {
    try {
      const gitEntry = await lstat(join(workspace.root, ".git"));
      if (gitEntry.isSymbolicLink()) {
        throw new BridgeError("The workspace Git directory must not be a symbolic link.", {
          code: "GIT_ROOT_MISMATCH",
        });
      }
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      // A missing `.git` is handled by the rev-parse check below.
    }

    const result = await this.runGit(
      workspace,
      ["rev-parse", "--show-toplevel"],
      64 * 1024,
      16 * 1024,
    );

    if (result.timedOut) throw gitFailed("Git repository check timed out.");
    if (result.exitCode !== 0 || result.stdoutTruncated) throw notRepository();

    const topLevel = result.stdout.trim();
    if (topLevel.length === 0) throw notRepository();

    let canonical: string;
    try {
      canonical = await realpath(topLevel);
    } catch {
      throw rootMismatch();
    }

    if (!samePath(canonical, workspace.root)) throw rootMismatch();
  }

  private async emptyTreeOid(workspace: ResolvedWorkspace): Promise<string> {
    const format = await this.runGit(
      workspace,
      ["rev-parse", "--show-object-format"],
      4 * 1024,
      4 * 1024,
    );

    const objectFormat = format.exitCode === 0 && !format.timedOut ? format.stdout.trim() : "sha1";

    if (objectFormat !== "sha256") return SHA1_EMPTY_TREE;

    const empty = await this.runGit(
      workspace,
      ["hash-object", "-t", "tree", "--stdin"],
      4 * 1024,
      4 * 1024,
      Buffer.alloc(0),
    );

    if (empty.timedOut || empty.exitCode !== 0) {
      throw gitFailed("Could not compute the empty Git tree object.");
    }

    const oid = empty.stdout.trim();
    if (!/^[a-f0-9]{64}$/.test(oid)) {
      throw gitFailed("Could not compute the empty Git tree object.");
    }
    return oid;
  }

  private baseArgs(emptyTree: string, args: readonly string[]): string[] {
    return [
      "--no-pager",
      "--no-optional-locks",
      "--literal-pathspecs",
      "-c",
      "color.ui=false",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      `--attr-source=${emptyTree}`,
      ...args,
    ];
  }

  private async runGit(
    workspace: ResolvedWorkspace,
    args: readonly string[],
    maxOutputBytes: number,
    maxErrorBytes = 64 * 1024,
    stdin?: Buffer,
  ): Promise<RunCommandResult> {
    // Git rejects repositories whose .git is owned by another local account
    // (for example a sandbox-created workspace). The workspace root is
    // explicitly registered and revalidated before every operation, so trust
    // only that canonical root instead of reading the user's global config.
    const safeDirectory =
      process.platform === "win32" ? workspace.root.replaceAll("\\", "/") : workspace.root;
    const commandArgs = ["-c", `safe.directory=${safeDirectory}`, "-C", workspace.root, ...args];

    try {
      return await runCommand("git", commandArgs, {
        cwd: workspace.root,
        env: safeGitEnvironment(),
        timeoutMs: GIT_TIMEOUT_MS,
        maxOutputBytes,
        maxErrorBytes,
        ...(stdin === undefined ? {} : { stdin }),
      });
    } catch (error) {
      if (
        error instanceof BridgeError &&
        (error.code === "COMMAND_NOT_FOUND" || error.code === "COMMAND_START_FAILED")
      ) {
        throw gitFailed("Git is not available.", error);
      }
      throw error;
    }
  }

  private async resolveCommitRef(
    workspace: ResolvedWorkspace,
    emptyTree: string,
    ref: string,
  ): Promise<string> {
    if (typeof ref !== "string") throw invalidRef();
    if (ref.length === 0 || ref.length > MAX_REF_LENGTH) throw invalidRef();
    if (ref.trim() !== ref) throw invalidRef();
    if (ref.startsWith("-") || ref.includes("..")) throw invalidRef();
    if (hasControlCharacters(ref)) throw invalidRef();

    // The leading-dash check above prevents option injection. Avoid
    // `--end-of-options` so older Git versions remain supported.
    const result = await this.runGit(
      workspace,
      this.baseArgs(emptyTree, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]),
      4 * 1024,
      4 * 1024,
    );

    if (result.timedOut || result.stdoutTruncated || result.exitCode !== 0) {
      throw invalidRef();
    }

    const oid = result.stdout.trim();
    if (!GIT_OID_PATTERN.test(oid)) throw invalidRef();
    return oid;
  }

  private async resolveGitPath(workspace: ResolvedWorkspace, inputPath: string): Promise<string> {
    if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
      throw new BridgeError("Path must not be empty.", { code: "INVALID_PATH" });
    }

    const resolved = await resolveWorkspacePath(workspace, this.security, inputPath, {
      allowMissing: true,
    });
    return resolved.relative;
  }

  private async resolveShowPath(workspace: ResolvedWorkspace, inputPath: string): Promise<string> {
    const relative = await this.resolveGitPath(workspace, inputPath);
    // `<oid>:<path>` is Git's object-spec syntax, so a colon in any path
    // segment is ambiguous. Windows also maps colons to alternate data streams.
    // Reject on every platform instead of relying on platform-specific checks.
    if (relative.split("/").some((segment) => segment.includes(":"))) {
      throw new BridgeError("Path segments must not contain ':' for Git show.", {
        code: "INVALID_PATH",
      });
    }
    return relative;
  }

  private async resolveDiffPaths(
    workspace: ResolvedWorkspace,
    path: string | undefined,
    paths: readonly string[] | undefined,
  ): Promise<string[]> {
    if (paths !== undefined) {
      if (!Array.isArray(paths) || paths.length > MAX_DIFF_PATHS) {
        throw invalidArgument(`paths must contain at most ${MAX_DIFF_PATHS} entries.`);
      }
    }

    const candidates: string[] = [];
    if (path !== undefined) candidates.push(path);
    if (paths !== undefined) {
      for (const entry of paths) {
        if (typeof entry !== "string") {
          throw invalidArgument("Each paths entry must be a string.");
        }
        candidates.push(entry);
      }
    }

    const resolved: string[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const relative = await this.resolveGitPath(workspace, candidate);
      if (seen.has(relative)) continue;
      seen.add(relative);
      resolved.push(relative);
    }
    return resolved;
  }
}
