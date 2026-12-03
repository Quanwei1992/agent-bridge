import { createHash } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { SecurityConfig } from "../../config/schema.js";
import {
  isBlockedPath,
  isIgnoredDirectory,
  type ResolvedWorkspace,
  type ResolvedWorkspacePath,
  resolveWorkspacePath,
} from "../../core/workspace/index.js";
import { BridgeError, isErrnoError } from "../../shared/errors.js";

export type WalkEntryType = "file" | "directory" | "symlink";

export interface WalkedEntry {
  readonly relative: string;
  readonly name: string;
  readonly absolute: string;
  readonly depth: number;
  readonly type: WalkEntryType;
  readonly size?: number;
  readonly mtimeMs?: number;
}

export interface WalkOptions {
  /** Maximum depth of returned entries; root children are depth 1. */
  readonly maxDepth: number;
  /** Maximum number of filesystem entries inspected. */
  readonly maxVisited: number;
  /** Maximum number of returned entries. */
  readonly maxResults: number;
  /** Optional cap on inspected regular files (used by search). */
  readonly maxVisitedFiles?: number;
  readonly includeDirectories: boolean;
  readonly includeSymlinks: boolean;
}

export interface WalkOutcome {
  readonly entries: WalkedEntry[];
  readonly truncated: boolean;
  readonly visited: number;
  readonly visitedFiles: number;
}

export function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

export function isBinaryBuffer(buffer: Buffer): boolean {
  return buffer.includes(0);
}

export interface TextLine {
  readonly text: string;
  readonly ending: "\r\n" | "\n" | "\r" | "";
}

/**
 * Splits text into logical lines while preserving each line's original ending.
 * A trailing newline does not create an extra empty line, and an empty file has
 * zero lines. This lets `file_read` return text that `file_patch` can match
 * byte-for-byte, including CRLF files.
 */
export function splitLinesWithEndings(content: string): TextLine[] {
  if (content.length === 0) return [];

  const lines: TextLine[] = [];
  let index = 0;

  while (index < content.length) {
    let end = index;
    while (end < content.length && content[end] !== "\n" && content[end] !== "\r") end += 1;

    let ending: TextLine["ending"] = "";
    if (end < content.length) {
      if (content[end] === "\r" && content[end + 1] === "\n") {
        ending = "\r\n";
        end += 2;
      } else {
        ending = content[end] === "\r" ? "\r" : "\n";
        end += 1;
      }
    }

    lines.push({ text: content.slice(index, end - ending.length), ending });
    index = end;
  }

  return lines;
}

/** Convenience view without line endings, used by line-oriented search. */
export function splitLines(content: string): string[] {
  return splitLinesWithEndings(content).map((line) => line.text);
}

export function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;

  let count = 0;
  let index = 0;
  while (index <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, index);
    if (found < 0) break;
    count += 1;
    index = found + needle.length;
  }
  return count;
}

export class OutputBudget {
  private used = 0;

  constructor(private readonly limit: number) {}

  /** Reserves bytes for one complete result; returns false when it would overflow. */
  tryConsume(value: unknown): boolean {
    const bytes = Buffer.byteLength(JSON.stringify(value)) + 1;
    if (this.used + bytes > this.limit) return false;
    this.used += bytes;
    return true;
  }
}

/**
 * Walks a workspace subtree without following symlinks, junctions or ignored
 * directories. Every directory is re-resolved through the frozen path-safety
 * helper immediately before it is read, so a swapped directory is rejected.
 */
export async function walkWorkspace(
  workspace: ResolvedWorkspace,
  security: SecurityConfig,
  start: ResolvedWorkspacePath,
  options: WalkOptions,
): Promise<WalkOutcome> {
  const entries: WalkedEntry[] = [];
  let truncated = false;
  let visited = 0;
  let visitedFiles = 0;
  let stopped = false;

  if (options.maxDepth <= 0) {
    return { entries, truncated: true, visited, visitedFiles };
  }

  const add = (entry: WalkedEntry): boolean => {
    if (entries.length >= options.maxResults) {
      truncated = true;
      stopped = true;
      return false;
    }
    entries.push(entry);
    return true;
  };

  const visit = async (relDir: string, depth: number): Promise<void> => {
    if (stopped) return;

    let resolved: ResolvedWorkspacePath;
    try {
      resolved = await resolveWorkspacePath(workspace, security, relDir, {
        allowRoot: relDir === ".",
        requireDirectory: true,
      });
    } catch {
      // A directory that disappeared or became a symlink is not traversed.
      truncated = true;
      return;
    }

    let dirents: Dirent<string>[];
    try {
      dirents = await readdir(resolved.absolute, { withFileTypes: true, encoding: "utf8" });
    } catch {
      truncated = true;
      return;
    }

    dirents.sort((left, right) => {
      const leftDirectory = left.isDirectory() ? 0 : 1;
      const rightDirectory = right.isDirectory() ? 0 : 1;
      if (leftDirectory !== rightDirectory) return leftDirectory - rightDirectory;
      return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
    });

    for (const dirent of dirents) {
      if (stopped) return;

      if (visited >= options.maxVisited) {
        truncated = true;
        return;
      }

      const absolute = join(resolved.absolute, dirent.name);
      const relative = relDir === "." ? dirent.name : `${relDir}/${dirent.name}`;

      let info: Stats;
      try {
        info = await lstat(absolute);
      } catch (error) {
        if (isErrnoError(error, "ENOENT") || isErrnoError(error, "ENOTDIR")) continue;
        truncated = true;
        return;
      }

      visited += 1;

      if (isBlockedPath(relative, security)) continue;

      if (info.isSymbolicLink()) {
        if (options.includeSymlinks) {
          if (!add({ relative, name: dirent.name, absolute, depth, type: "symlink" })) return;
        }
        continue;
      }

      const entryDepth = depth + 1;

      if (info.isDirectory()) {
        if (isIgnoredDirectory(dirent.name, security)) continue;

        if (options.includeDirectories) {
          if (
            !add({
              relative,
              name: dirent.name,
              absolute,
              depth: entryDepth,
              type: "directory",
            })
          ) {
            return;
          }
        }

        if (entryDepth >= options.maxDepth) {
          truncated = true;
          continue;
        }

        await visit(relative, entryDepth);
        continue;
      }

      if (info.isFile()) {
        visitedFiles += 1;
        if (options.maxVisitedFiles !== undefined && visitedFiles > options.maxVisitedFiles) {
          truncated = true;
          stopped = true;
          return;
        }

        if (
          !add({
            relative,
            name: dirent.name,
            absolute,
            depth: entryDepth,
            type: "file",
            size: info.size,
            mtimeMs: info.mtimeMs,
          })
        ) {
          return;
        }
      }
    }
  };

  await visit(start.relative, 0);
  return { entries, truncated, visited, visitedFiles };
}

export function fail(code: string, message: string, cause?: unknown): never {
  throw cause === undefined
    ? new BridgeError(message, { code })
    : new BridgeError(message, { code, cause });
}

export function isFileSystemError(error: unknown, code: string): boolean {
  return isErrnoError(error, code);
}
