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
import { type RunCommandResult, runCommand } from "../process/run.js";
import type {
  GitDiffResult,
  GitLogCommit,
  GitLogResult,
  GitServiceOptions,
  GitStatusFile,
  GitStatusResult,
} from "./types.js";

const SHA1_EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const LOG_FORMAT = "%H%x00%an%x00%aI%x00%s";
const GIT_TIMEOUT_MS = 10_000;
const MAX_DIFF_BYTES = 1_048_576;
const MAX_LOG_COUNT = 100;
const DEFAULT_LOG_COUNT = 20;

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

  async diff(
    workspaceId: string,
    input: { path?: string; staged?: boolean; maxBytes?: number },
  ): Promise<GitDiffResult> {
    const { workspace, emptyTree } = await this.prepare(workspaceId);
    const maxBytes = Math.min(
      integerOption(input.maxBytes, this.security.maxOutputBytes, MAX_DIFF_BYTES),
      this.security.maxOutputBytes,
    );
    const staged = input.staged === true;
    const gitPath =
      input.path === undefined ? undefined : await this.resolveGitPath(workspace, input.path);

    const args = [
      "diff",
      ...(staged ? ["--cached"] : []),
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--ignore-submodules=all",
      ...(gitPath === undefined ? [] : ["--", gitPath]),
    ];

    const result = await this.runGit(workspace, this.baseArgs(emptyTree, args), maxBytes);
    if (result.timedOut) throw gitFailed("Git diff timed out.");
    if (result.exitCode !== 0 && !result.stdoutTruncated) throw gitFailed("Git diff failed.");

    this.logger?.debug("git.diff", {
      workspaceId,
      path: gitPath,
      staged,
      truncated: result.stdoutTruncated,
    });

    return {
      workspaceId,
      ...(gitPath === undefined ? {} : { path: gitPath }),
      staged,
      diff: result.stdout,
      truncated: result.stdoutTruncated,
    };
  }

  async log(
    workspaceId: string,
    input: { path?: string; maxCount?: number },
  ): Promise<GitLogResult> {
    const { workspace, emptyTree } = await this.prepare(workspaceId);
    const maxCount = integerOption(input.maxCount, DEFAULT_LOG_COUNT, MAX_LOG_COUNT);
    const gitPath =
      input.path === undefined ? undefined : await this.resolveGitPath(workspace, input.path);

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
    this.logger?.debug("git.log", {
      workspaceId,
      path: gitPath,
      commits: parsed.commits.length,
      truncated: parsed.truncated,
    });

    return {
      workspaceId,
      ...(gitPath === undefined ? {} : { path: gitPath }),
      commits: parsed.commits,
      truncated: parsed.truncated,
    };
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

  private async resolveGitPath(workspace: ResolvedWorkspace, inputPath: string): Promise<string> {
    if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
      throw new BridgeError("Path must not be empty.", { code: "INVALID_PATH" });
    }

    const resolved = await resolveWorkspacePath(workspace, this.security, inputPath, {
      allowMissing: true,
    });
    return resolved.relative;
  }
}
