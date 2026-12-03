import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import picomatch from "picomatch";
import type { SecurityConfig } from "../../config/schema.js";
import { BridgeError, isErrnoError } from "../../shared/errors.js";
import type { ResolvedWorkspace } from "./types.js";

export interface ResolvedWorkspacePath {
  /** Platform absolute path, verified to stay inside the workspace root. */
  readonly absolute: string;
  /** POSIX-style path relative to the workspace root; the root itself is ".". */
  readonly relative: string;
}

export interface ResolvePathOptions {
  readonly allowRoot?: boolean;
  readonly allowMissing?: boolean;
  readonly requireFile?: boolean;
  readonly requireDirectory?: boolean;
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== undefined && (code < 0x20 || code === 0x7f)) return true;
  }
  return false;
}

function fail(code: string, message: string, cause?: unknown): never {
  throw new BridgeError(message, cause === undefined ? { code } : { code, cause });
}

function isAbsolutePathAnyPlatform(value: string): boolean {
  return posix.isAbsolute(value) || win32.isAbsolute(value) || /^[A-Za-z]:/.test(value);
}

/**
 * Validates and normalizes a caller-supplied path into a POSIX-style relative
 * path. Absolute paths, drive/UNC paths, file URLs, home-directory shorthand
 * and control characters are rejected before any filesystem access.
 */
function normalizeInputPath(inputPath: string, allowRoot: boolean): string {
  if (typeof inputPath !== "string") {
    fail("INVALID_PATH", "Path must be a string.");
  }

  if (hasControlCharacters(inputPath)) {
    fail("INVALID_PATH", "Path must not contain control characters.");
  }

  const trimmed = inputPath.trim();
  if (trimmed.length === 0) {
    if (allowRoot) return ".";
    fail("INVALID_PATH", "Path must not be empty.");
  }

  if (isAbsolutePathAnyPlatform(trimmed)) {
    fail("INVALID_PATH", "Absolute paths are not allowed; use a path relative to the workspace.");
  }

  if (trimmed.startsWith("~")) {
    fail("INVALID_PATH", "Home-directory paths are not allowed.");
  }

  if (/^file:/i.test(trimmed)) {
    fail("INVALID_PATH", "File URLs are not allowed.");
  }

  const withSlashes = trimmed.replaceAll("\\", "/");

  if (isAbsolutePathAnyPlatform(withSlashes)) {
    fail("INVALID_PATH", "Absolute paths are not allowed; use a path relative to the workspace.");
  }

  const normalized = posix.normalize(withSlashes);

  if (normalized === "") {
    if (allowRoot) return ".";
    fail("INVALID_PATH", "Path must not be empty.");
  }

  if (normalized === ".") {
    if (allowRoot) return ".";
    fail("INVALID_PATH", "The workspace root is not allowed for this operation.");
  }

  if (normalized === ".." || normalized.startsWith("../")) {
    fail("PATH_OUTSIDE_WORKSPACE", "Path escapes the workspace root.");
  }

  return normalized;
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../");
}

async function verifyRealpathWithinRoot(
  workspace: ResolvedWorkspace,
  target: string,
): Promise<void> {
  let resolved: string;
  try {
    resolved = await realpath(target);
  } catch (error) {
    if (isErrnoError(error, "ENOENT") || isErrnoError(error, "ENOTDIR")) {
      fail("NOT_FOUND", "Path does not exist.", error);
    }
    fail("INVALID_PATH", "Path could not be verified.", error);
  }

  if (!isWithinRoot(workspace.root, resolved)) {
    fail("PATH_OUTSIDE_WORKSPACE", "Path escapes the workspace root.");
  }
}

/**
 * Verifies the workspace root itself: it must still be a real directory (not a
 * symlink/junction) whose realpath is contained by the registered root.
 */
async function assertWorkspaceRoot(workspace: ResolvedWorkspace): Promise<void> {
  if (!isAbsolute(workspace.root)) {
    fail("INVALID_PATH", "Workspace root must be an absolute path.");
  }

  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(workspace.root);
  } catch (error) {
    if (isErrnoError(error, "ENOENT") || isErrnoError(error, "ENOTDIR")) {
      fail("NOT_FOUND", "Workspace root does not exist.", error);
    }
    fail("INVALID_PATH", "Workspace root could not be accessed.", error);
  }

  if (info.isSymbolicLink()) {
    fail("SYMLINK_NOT_ALLOWED", "Workspace root must not be a symbolic link or junction.");
  }
  if (!info.isDirectory()) {
    fail("NOT_A_DIRECTORY", "Workspace root is not a directory.");
  }

  await verifyRealpathWithinRoot(workspace, workspace.root);
}

/**
 * Resolves a caller path against a workspace root and verifies containment.
 *
 * Symlinks/junctions are rejected in every existing path component (including
 * Windows directory junctions, which `lstat` reports as symbolic links). The
 * tool re-checks realpath containment before returning, but this is still
 * subject to TOCTOU races: callers must re-validate immediately before any
 * read/write operation and must not treat this as OS-level isolation.
 */
export async function resolveWorkspacePath(
  workspace: ResolvedWorkspace,
  security: SecurityConfig,
  inputPath: string,
  options: ResolvePathOptions = {},
): Promise<ResolvedWorkspacePath> {
  if (options.requireFile === true && options.requireDirectory === true) {
    fail("INVALID_PATH", "A path cannot be both a required file and a required directory.");
  }

  const allowRoot = options.allowRoot === true;
  const relativePath = normalizeInputPath(inputPath, allowRoot);

  // Blocked-path checks always run before filesystem access.
  if (isBlockedPath(relativePath, security)) {
    fail("PATH_BLOCKED", "Path is blocked by the workspace security policy.");
  }

  await assertWorkspaceRoot(workspace);

  if (relativePath === ".") {
    if (options.requireFile === true) {
      fail("NOT_A_FILE", "Path is not a regular file.");
    }
    return { absolute: workspace.root, relative: "." };
  }

  const segments = relativePath.split("/");
  if (process.platform === "win32" && segments.some((segment) => segment.includes(":"))) {
    // Colons select NTFS alternate data streams on Windows.
    fail("INVALID_PATH", "Path segments must not contain ':' on Windows.");
  }

  const absolute = resolve(workspace.root, ...segments);
  if (!isWithinRoot(workspace.root, absolute)) {
    fail("PATH_OUTSIDE_WORKSPACE", "Path escapes the workspace root.");
  }

  let current = workspace.root;
  let existingAncestor = workspace.root;
  let finalInfo: Awaited<ReturnType<typeof lstat>> | undefined;

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined) continue;
    current = join(current, segment);

    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch (error) {
      if (isErrnoError(error, "ENOENT") || isErrnoError(error, "ENOTDIR")) {
        if (options.allowMissing !== true) {
          fail("NOT_FOUND", "Path does not exist.", error);
        }

        // The nearest existing ancestor was verified as a non-symlink
        // directory while walking; confirm its realpath is still inside root.
        await verifyRealpathWithinRoot(workspace, existingAncestor);
        return { absolute, relative: relativePath };
      }

      fail("INVALID_PATH", "Path could not be accessed.", error);
    }

    if (info.isSymbolicLink()) {
      fail("SYMLINK_NOT_ALLOWED", "Symbolic links and junctions are not allowed.");
    }

    if (index < segments.length - 1) {
      if (!info.isDirectory()) {
        fail("NOT_A_DIRECTORY", "Path component is not a directory.");
      }
      existingAncestor = current;
    } else {
      finalInfo = info;
    }
  }

  // Re-check after walking: the target may have been swapped for a symlink.
  await verifyRealpathWithinRoot(workspace, current);

  if (options.requireFile === true && finalInfo?.isFile() !== true) {
    fail("NOT_A_FILE", "Path is not a regular file.");
  }
  if (options.requireDirectory === true && finalInfo?.isDirectory() !== true) {
    fail("NOT_A_DIRECTORY", "Path is not a directory.");
  }

  return { absolute, relative: relativePath };
}

const matcherCache = new Map<string, (value: string) => boolean>();

function compileMatcher(pattern: string): (value: string) => boolean {
  const normalizedPattern = pattern.replaceAll("\\", "/");
  const nocase = process.platform === "win32";
  const basenameOnly = !normalizedPattern.includes("/");
  const key = `${nocase ? "i" : "s"}:${basenameOnly ? "b" : "f"}:${normalizedPattern}`;

  const cached = matcherCache.get(key);
  if (cached !== undefined) return cached;

  const matcher = picomatch(normalizedPattern, {
    dot: true,
    nocase,
    basename: basenameOnly,
  });
  matcherCache.set(key, matcher);
  return matcher;
}

function isGitComponent(name: string): boolean {
  return process.platform === "win32" ? name.toLowerCase() === ".git" : name === ".git";
}

/**
 * Returns true when a workspace-relative POSIX path matches a configured
 * blocked pattern or contains a `.git` component. `.git` is always blocked,
 * regardless of configuration.
 */
export function isBlockedPath(relativePosix: string, security: SecurityConfig): boolean {
  let normalized = relativePosix.replaceAll("\\", "/");
  normalized = posix.normalize(normalized);

  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }

  if (normalized === "" || normalized === ".") return false;
  if (normalized.split("/").some(isGitComponent)) return true;

  for (const pattern of security.blockedPaths) {
    if (compileMatcher(pattern)(normalized)) return true;
  }

  return false;
}

/**
 * Returns true when a directory name should be skipped by tree/find/search.
 * `.git` is always ignored. Matching is case-insensitive on Windows.
 */
export function isIgnoredDirectory(name: string, security: SecurityConfig): boolean {
  if (name.length === 0 || name === "." || name === "..") return false;
  if (name.includes("/") || name.includes("\\")) return false;

  const caseInsensitive = process.platform === "win32";
  const normalized = caseInsensitive ? name.toLowerCase() : name;

  if (isGitComponent(normalized)) return true;

  return security.ignoredDirectories.some(
    (directory) => (caseInsensitive ? directory.toLowerCase() : directory) === normalized,
  );
}
