import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compareDesktopPaths,
  describeDirectoryForDiagnostics,
  desktopPathKey,
  directoryFingerprint,
  normalizeDesktopPath,
  projectScope,
  resolveProjectIdentity,
  sameDesktopPath,
} from "../../src/desktop/project-identity.js";
import type { NativeProjectInfo } from "../../src/desktop/types.js";

const WINDOWS = process.platform === "win32";

describe("desktop path identity", () => {
  it("normalizes separators, case and trailing separators", () => {
    if (WINDOWS) {
      expect(sameDesktopPath("d:/GITHUB/Demo/", "D:\\github\\demo")).toBe(true);
      expect(sameDesktopPath("\\\\?\\D:\\github\\demo", "D:\\github\\demo")).toBe(true);
      expect(sameDesktopPath("D:\\github\\demo\\\\", "D:\\github\\demo")).toBe(true);
      expect(normalizeDesktopPath("D:\\")).toBe("D:\\");
    } else {
      expect(sameDesktopPath("/repo/demo/", "/repo/demo")).toBe(true);
      expect(sameDesktopPath("/repo/./demo", "/repo/demo")).toBe(true);
      expect(normalizeDesktopPath("/repo/demo///")).toBe("/repo/demo");
    }

    expect(sameDesktopPath("", "")).toBe(false);
    expect(sameDesktopPath("relative/path", "relative/path")).toBe(true);
    expect(sameDesktopPath("a/b", "a/c")).toBe(false);
  });

  it("classifies ancestor and descendant relations without prefix confusion", () => {
    const root = WINDOWS ? "D:\\github\\demo" : "/repo/demo";
    const child = join(root, "src");
    const sibling = WINDOWS ? "D:\\github\\demo2" : "/repo/demo2";

    expect(compareDesktopPaths(root, child)).toBe("ancestor");
    expect(compareDesktopPaths(child, root)).toBe("descendant");
    expect(compareDesktopPaths(root, sibling)).toBe("unrelated");
    expect(compareDesktopPaths(root, root)).toBe("same");
  });

  it("resolves the project scope for exact, parent Git roots and unrelated roots", () => {
    const root = WINDOWS ? "D:\\github\\demo" : "/repo/demo";
    expect(projectScope(root, root)).toBe("exact");
    expect(projectScope(root, dirname(root))).toBe("ancestor");
    expect(projectScope(root, join(root, "src"))).toBe("outside");
    expect(projectScope(root, WINDOWS ? "D:\\github\\other" : "/repo/other")).toBe("outside");
  });

  it("prefers the newest project record when no location hint exists", () => {
    const root = WINDOWS ? "D:\\github\\demo" : "/repo/demo";
    const projects: NativeProjectInfo[] = [
      { id: "old", canonical: root, updatedAt: 1_000 },
      { id: "new", canonical: root, updatedAt: 2_000 },
    ];
    const resolution = resolveProjectIdentity(projects, root);
    expect(resolution?.project.id).toBe("new");
    expect(resolution?.current.id).toBe("new");
    expect(resolution?.source).toBe("project-list");
    expect(resolution?.ambiguous).toBe(true);
    expect(resolution?.stale).toBe(false);
  });

  it("keeps a valid location hint but reports it as stale", () => {
    const root = WINDOWS ? "D:\\github\\demo" : "/repo/demo";
    const projects: NativeProjectInfo[] = [
      { id: "old", canonical: root, updatedAt: 1_000 },
      { id: "new", canonical: root, updatedAt: 2_000 },
    ];
    const resolution = resolveProjectIdentity(projects, root, {
      id: "old",
      canonical: root,
    });
    expect(resolution?.project.id).toBe("old");
    expect(resolution?.current.id).toBe("new");
    expect(resolution?.source).toBe("location");
    expect(resolution?.stale).toBe(true);
    expect(resolution?.candidateCount).toBe(2);
  });

  it("prefers the most specific project root for a workspace subdirectory", () => {
    const projectRoot = WINDOWS ? "D:\\github\\repo" : "/repo";
    const workspace = join(projectRoot, "packages", "app");
    const projects: NativeProjectInfo[] = [
      { id: "parent", canonical: dirname(projectRoot), updatedAt: 5_000 },
      { id: "repo", canonical: projectRoot, updatedAt: 1_000 },
      { id: "unrelated", canonical: WINDOWS ? "D:\\github\\other" : "/repo-other" },
    ];
    const resolution = resolveProjectIdentity(projects, workspace);
    expect(resolution?.project.id).toBe("repo");
    expect(resolution?.scope).toBe("ancestor");
    expect(relative(projectRoot, workspace)).toBe(join("packages", "app"));
  });

  it("ignores a project recorded for a child directory", () => {
    const root = WINDOWS ? "D:\\github\\demo" : "/repo/demo";
    const projects: NativeProjectInfo[] = [{ id: "child", canonical: join(root, "src") }];
    expect(resolveProjectIdentity(projects, root)).toBeUndefined();
  });

  it("returns undefined when nothing maps to the directory", () => {
    const root = WINDOWS ? "D:\\github\\demo" : "/repo/demo";
    expect(resolveProjectIdentity([], root)).toBeUndefined();
    expect(
      resolveProjectIdentity([{ id: "x", canonical: WINDOWS ? "D:\\other" : "/other" }], root),
    ).toBeUndefined();
  });

  it("produces path-free diagnostics with stable fingerprints", () => {
    const root = WINDOWS ? "D:\\github\\demo" : "/repo/demo";
    const inside = join(root, "src");
    const outside = WINDOWS ? "D:\\github\\other" : "/other";

    expect(describeDirectoryForDiagnostics(root, root)).toBe("<workspace>");
    expect(describeDirectoryForDiagnostics(inside, root)).toContain("<workspace>");
    expect(describeDirectoryForDiagnostics(outside, root)).toBe("<external>");
    expect(describeDirectoryForDiagnostics(outside, root)).not.toContain("D:");
    expect(describeDirectoryForDiagnostics(outside, root)).not.toContain("/other");

    if (WINDOWS) {
      expect(directoryFingerprint("D:/GITHUB/DEMO/")).toBe(directoryFingerprint(root));
    }
    expect(directoryFingerprint(inside)).not.toBe(directoryFingerprint(root));
    expect(desktopPathKey(root)).not.toContain("/");
  });

  it("rejects empty and NUL-bearing paths", () => {
    expect(normalizeDesktopPath("   ")).toBe("");
    expect(normalizeDesktopPath("D:\\demo\0evil")).toBe("");
  });
});
