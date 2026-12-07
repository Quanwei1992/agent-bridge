import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { normalize, parse, sep } from "node:path";
import type { NativeProjectInfo } from "./types.js";

/**
 * Path relation between two directories.
 *
 * - `same`: identical after canonical normalization
 * - `ancestor`: the left directory contains the right directory
 * - `descendant`: the left directory is inside the right directory
 * - `unrelated`: neither contains the other
 */
export type PathRelation = "same" | "ancestor" | "descendant" | "unrelated";

/**
 * Relation between an authorized workspace root and an OpenCode project root.
 *
 * - `exact`: the project root is the workspace root
 * - `ancestor`: the project root is a parent of the workspace root (for example
 *   the Git repository root when the workspace is a subdirectory)
 * - `outside`: the project root is unrelated, or is a child of the workspace
 */
export type ProjectScope = "exact" | "ancestor" | "outside";

export type ProjectResolutionSource = "location" | "project-list";

export interface ProjectResolution {
  readonly project: NativeProjectInfo;
  /** Newest known record for the same root; equals `project` when not stale. */
  readonly current: NativeProjectInfo;
  readonly source: ProjectResolutionSource;
  readonly scope: ProjectScope;
  /** Number of project records that share the most specific canonical root. */
  readonly candidateCount: number;
  /** True when OpenCode keeps more than one project record for this root. */
  readonly ambiguous: boolean;
  /** True when the resolved record is not the newest record for this root. */
  readonly stale: boolean;
  /** True when the match was proven through a shared Git root commit (worktree). */
  readonly worktree: boolean;
}

/**
 * Normalizes a directory for comparison without touching the filesystem.
 *
 * Handles Windows `/` vs `\`, drive-letter case, `\\?\` prefixes and trailing
 * separators. It deliberately does not resolve symlinks or 8.3 names; use
 * {@link canonicalizeDesktopPath} when the path is expected to exist.
 */
export function normalizeDesktopPath(value: string): string {
  if (typeof value !== "string") return "";
  let path = value.trim();
  if (path.length === 0 || path.includes("\0")) return "";

  if (process.platform === "win32") {
    path = path.replace(/\//g, "\\");
    if (path.startsWith("\\\\?\\") || path.startsWith("\\\\.\\")) path = path.slice(4);
  }

  path = normalize(path);
  const root = parse(path).root;
  if (path.length > root.length) path = path.replace(/[\\/]+$/, "");
  return path;
}

/** Case-folded comparison key for a normalized directory. */
export function desktopPathKey(value: string): string {
  const normalized = normalizeDesktopPath(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function hasTrailingSeparator(value: string): boolean {
  return value.endsWith("\\") || value.endsWith("/");
}

export function compareDesktopPaths(left: string, right: string): PathRelation {
  const a = desktopPathKey(left);
  const b = desktopPathKey(right);
  if (a.length === 0 || b.length === 0) return "unrelated";
  if (a === b) return "same";

  const aPrefix = hasTrailingSeparator(a) ? a : `${a}${sep}`;
  if (b.startsWith(aPrefix)) return "ancestor";

  const bPrefix = hasTrailingSeparator(b) ? b : `${b}${sep}`;
  if (a.startsWith(bPrefix)) return "descendant";

  return "unrelated";
}

export function sameDesktopPath(left: string, right: string): boolean {
  return compareDesktopPaths(left, right) === "same";
}

export function projectScope(directory: string, projectCanonical: string): ProjectScope {
  if (normalizeDesktopPath(projectCanonical).length === 0) return "outside";
  const relation = compareDesktopPaths(directory, projectCanonical);
  if (relation === "same") return "exact";
  if (relation === "descendant") return "ancestor";
  return "outside";
}

/**
 * An exact project root always matches. A parent project root only matches
 * when OpenCode reports it as a Git repository; arbitrary parent folders that a
 * user happened to open in Desktop must not authorize a nested workspace.
 */
export function projectRootMatchesScope(scope: ProjectScope, project: NativeProjectInfo): boolean {
  if (scope === "exact") return true;
  if (scope === "ancestor") return project.vcs === "git";
  return false;
}

/**
 * Best-effort filesystem canonicalization (case, symlinks, 8.3 names).
 * Falls back to the normalized string when the path does not exist.
 */
export async function canonicalizeDesktopPath(value: string): Promise<string> {
  const normalized = normalizeDesktopPath(value);
  if (normalized.length === 0) return "";
  try {
    return await realpath(normalized);
  } catch {
    return normalized;
  }
}

/** Stable short fingerprint used in path-free diagnostics. */
export function directoryFingerprint(value: string): string {
  return createHash("sha256").update(desktopPathKey(value), "utf8").digest("hex").slice(0, 12);
}

/**
 * Path-free display form for MCP diagnostics. Absolute host paths must never be
 * returned, so only the relationship to the authorized workspace is exposed.
 */
export function describeDirectoryForDiagnostics(directory: string, workspaceRoot: string): string {
  const relation = compareDesktopPaths(directory, workspaceRoot);
  if (relation === "same") return "<workspace>";
  if (relation === "descendant") {
    const root = normalizeDesktopPath(workspaceRoot);
    const target = normalizeDesktopPath(directory);
    const suffix = target.slice(root.length).replace(/^[\\/]+/, "");
    return suffix.length === 0 ? "<workspace>" : `<workspace>${sep}${suffix}`;
  }
  return "<external>";
}

function newestProject(projects: readonly NativeProjectInfo[]): NativeProjectInfo | undefined {
  let selected: NativeProjectInfo | undefined;
  for (const project of projects) {
    if (selected === undefined) {
      selected = project;
      continue;
    }
    const currentTime = project.updatedAt ?? -1;
    const selectedTime = selected.updatedAt ?? -1;
    if (currentTime > selectedTime) selected = project;
  }
  return selected;
}

/**
 * Resolves the most specific known OpenCode project for a directory.
 *
 * OpenCode 2.4.5 can keep several project records for the same canonical root
 * (for example one created before `git init` and one derived from the first Git
 * commit). The `location` hint is preferred when it is still a known record, but
 * it is never treated as authoritative; callers must validate the project id
 * returned by `POST /api/session` against the project list.
 */
export function resolveProjectIdentity(
  projects: readonly NativeProjectInfo[],
  directory: string,
  hint?: NativeProjectInfo,
): ProjectResolution | undefined {
  const known: NativeProjectInfo[] = [...projects];
  if (
    hint !== undefined &&
    !known.some(
      (project) =>
        project.id === hint.id &&
        desktopPathKey(project.canonical) === desktopPathKey(hint.canonical),
    )
  ) {
    known.push(hint);
  }

  const candidates = known.filter(
    (project) => projectScope(directory, project.canonical) !== "outside",
  );
  if (candidates.length === 0) return undefined;

  // Prefer the deepest (most specific) project root that still contains the
  // directory. A Git repository root legitimately contains subdirectory
  // workspaces, but a project recorded for a child directory must not win.
  let deepestKey = "";
  for (const candidate of candidates) {
    const key = desktopPathKey(candidate.canonical);
    if (key.length > deepestKey.length) deepestKey = key;
  }
  const scoped = candidates.filter((project) => desktopPathKey(project.canonical) === deepestKey);
  if (scoped.length === 0) return undefined;

  const hintMatch =
    hint === undefined ? undefined : scoped.find((project) => project.id === hint.id);
  const newest = newestProject(scoped);
  const chosen = hintMatch ?? newest ?? scoped[0];
  if (chosen === undefined) return undefined;

  return {
    project: chosen,
    current: newest ?? chosen,
    source: hintMatch === undefined ? "project-list" : "location",
    scope: projectScope(directory, chosen.canonical),
    candidateCount: scoped.length,
    ambiguous: scoped.length > 1,
    stale: newest !== undefined && newest.id !== chosen.id,
    worktree: false,
  };
}
