import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BridgeConfig,
  createDefaultConfig,
  type SecurityConfig,
} from "../../src/config/schema.js";
import {
  isBlockedPath,
  isIgnoredDirectory,
  resolveWorkspacePath,
} from "../../src/core/workspace/path-safety.js";
import type { ResolvedWorkspace } from "../../src/core/workspace/types.js";

const tempDirectories: string[] = [];
const symlinks: string[] = [];

interface Fixture {
  readonly parent: string;
  readonly root: string;
  readonly outside: string;
  readonly workspace: ResolvedWorkspace;
  readonly security: SecurityConfig;
}

function makeTempRoot(): string {
  const directory = mkdtempSync(join(tmpdir(), "agent-bridge-path-"));
  tempDirectories.push(directory);
  return directory;
}

function makeDirectoryLink(target: string, link: string): void {
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  symlinks.push(link);
}

function makeFileLink(target: string, link: string): void {
  symlinkSync(target, link, "file");
  symlinks.push(link);
}

function makeWorkspace(root: string): ResolvedWorkspace {
  return {
    id: "test",
    name: "Test",
    root: realpathSync.native(root),
    permissions: {
      filesystem: { read: "allow", write: "deny" },
      git: { read: "allow" },
      agent: { run: "deny" },
    },
  };
}

function fixture(): Fixture {
  const parent = makeTempRoot();
  const root = join(parent, "workspace");
  const outside = join(parent, "outside");

  mkdirSync(join(root, "dir"), { recursive: true });
  mkdirSync(join(root, "certs"), { recursive: true });
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  mkdirSync(outside, { recursive: true });

  writeFileSync(join(root, "file.txt"), "hello", "utf8");
  writeFileSync(join(root, "dir", "child.txt"), "child", "utf8");
  writeFileSync(join(root, ".env"), "SECRET=1", "utf8");
  writeFileSync(join(root, ".env.local"), "SECRET=1", "utf8");
  writeFileSync(join(root, ".git", "config"), "[core]", "utf8");
  writeFileSync(join(root, ".gitignore"), "ignored", "utf8");
  writeFileSync(join(root, "certs", "server.pem"), "pem", "utf8");
  writeFileSync(join(root, "certs", "server.key"), "key", "utf8");
  writeFileSync(join(root, "node_modules", "pkg", "index.js"), "", "utf8");
  writeFileSync(join(root, "%2e%2e"), "literal", "utf8");
  writeFileSync(join(outside, "secret.txt"), "secret", "utf8");

  const config: BridgeConfig = createDefaultConfig();
  return {
    parent,
    root: realpathSync.native(root),
    outside: realpathSync.native(outside),
    workspace: makeWorkspace(root),
    security: config.security,
  };
}

function securityWith(overrides: Partial<SecurityConfig>): SecurityConfig {
  return { ...createDefaultConfig().security, ...overrides };
}

afterEach(() => {
  while (symlinks.length > 0) {
    const link = symlinks.pop();
    if (link === undefined) continue;
    try {
      unlinkSync(link);
    } catch {
      try {
        rmdirSync(link);
      } catch {
        // Already removed.
      }
    }
  }

  while (tempDirectories.length > 0) {
    const directory = tempDirectories.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("resolveWorkspacePath containment", () => {
  it("resolves a file inside the workspace", async () => {
    const { workspace, security, root } = fixture();
    const resolved = await resolveWorkspacePath(workspace, security, "file.txt");
    expect(resolved.relative).toBe("file.txt");
    expect(resolved.absolute).toBe(join(root, "file.txt"));
  });

  it("resolves nested paths and normalizes backslashes", async () => {
    const { workspace, security } = fixture();
    const resolved = await resolveWorkspacePath(workspace, security, "dir\\child.txt");
    expect(resolved.relative).toBe("dir/child.txt");
    expect(resolved.absolute.endsWith("child.txt")).toBe(true);
  });

  it("requires allowRoot for the workspace root", async () => {
    const { workspace, security, root } = fixture();
    for (const input of [".", "", "   "]) {
      await expect(resolveWorkspacePath(workspace, security, input)).rejects.toMatchObject({
        code: "INVALID_PATH",
      });
    }

    for (const input of [".", "", "   "]) {
      const resolved = await resolveWorkspacePath(workspace, security, input, {
        allowRoot: true,
      });
      expect(resolved.relative).toBe(".");
      expect(resolved.absolute).toBe(root);
    }

    await expect(
      resolveWorkspacePath(workspace, security, ".", { allowRoot: true, requireFile: true }),
    ).rejects.toMatchObject({ code: "NOT_A_FILE" });
  });

  it("rejects traversal attempts", async () => {
    const { workspace, security } = fixture();
    for (const input of [
      "..",
      "../outside/secret.txt",
      "dir/../../outside/secret.txt",
      "..\\outside\\secret.txt",
      "dir/../..",
      "dir/../../",
    ]) {
      await expect(resolveWorkspacePath(workspace, security, input)).rejects.toMatchObject({
        code: "PATH_OUTSIDE_WORKSPACE",
      });
    }
  });

  it("treats percent-encoded traversal as a literal name, never as an escape", async () => {
    const { workspace, security, root } = fixture();

    await expect(
      resolveWorkspacePath(workspace, security, "..%2f..%2foutside/secret.txt"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const literal = await resolveWorkspacePath(workspace, security, "%2e%2e");
    expect(literal.relative).toBe("%2e%2e");
    expect(literal.absolute).toBe(join(root, "%2e%2e"));
  });

  it("rejects absolute POSIX, drive, drive-relative and UNC paths", async () => {
    const { workspace, security } = fixture();
    for (const input of [
      "/etc/passwd",
      "C:\\Windows\\win.ini",
      "C:/Windows/win.ini",
      "C:relative",
      "\\\\server\\share\\file.txt",
      "//server/share/file.txt",
      "\\\\?\\C:\\Windows",
    ]) {
      await expect(resolveWorkspacePath(workspace, security, input)).rejects.toMatchObject({
        code: "INVALID_PATH",
      });
    }
  });

  it("rejects NUL, control characters, tilde paths and file URLs", async () => {
    const { workspace, security } = fixture();
    for (const input of [
      "file.txt\0",
      "bad\u0001name",
      "bad\u007fname",
      "line\nbreak",
      "~/secret.txt",
      "~",
      "file:///C:/secret.txt",
      "FILE:///etc/passwd",
    ]) {
      await expect(resolveWorkspacePath(workspace, security, input)).rejects.toMatchObject({
        code: "INVALID_PATH",
      });
    }
  });

  it("rejects missing paths unless allowMissing is set", async () => {
    const { workspace, security, root } = fixture();

    await expect(resolveWorkspacePath(workspace, security, "missing.txt")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      resolveWorkspacePath(workspace, security, "missing/deep.txt"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const resolved = await resolveWorkspacePath(workspace, security, "missing/deep.txt", {
      allowMissing: true,
    });
    expect(resolved.relative).toBe("missing/deep.txt");
    expect(resolved.absolute).toBe(join(root, "missing", "deep.txt"));
  });

  it("enforces file and directory type requirements", async () => {
    const { workspace, security } = fixture();

    await expect(
      resolveWorkspacePath(workspace, security, "dir", { requireFile: true }),
    ).rejects.toMatchObject({ code: "NOT_A_FILE" });
    await expect(
      resolveWorkspacePath(workspace, security, "file.txt", { requireDirectory: true }),
    ).rejects.toMatchObject({ code: "NOT_A_DIRECTORY" });

    await expect(
      resolveWorkspacePath(workspace, security, "file.txt", { requireFile: true }),
    ).resolves.toMatchObject({ relative: "file.txt" });
    await expect(
      resolveWorkspacePath(workspace, security, "dir", { requireDirectory: true }),
    ).resolves.toMatchObject({ relative: "dir" });
  });

  it("rejects conflicting type requirements", async () => {
    const { workspace, security } = fixture();
    await expect(
      resolveWorkspacePath(workspace, security, "file.txt", {
        requireFile: true,
        requireDirectory: true,
      }),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });
  });

  it("rejects paths that do not match the expected type after an intermediate file", async () => {
    const { workspace, security } = fixture();
    await expect(resolveWorkspacePath(workspace, security, "file.txt/child")).rejects.toMatchObject(
      { code: "NOT_A_DIRECTORY" },
    );
  });
});

describe("resolveWorkspacePath symlink and junction defenses", () => {
  it("rejects a symlinked file", async () => {
    const { workspace, security, root, outside } = fixture();
    makeFileLink(join(outside, "secret.txt"), join(root, "link.txt"));
    makeFileLink(join(root, "file.txt"), join(root, "inner-link.txt"));

    for (const input of ["link.txt", "inner-link.txt"]) {
      await expect(resolveWorkspacePath(workspace, security, input)).rejects.toMatchObject({
        code: "SYMLINK_NOT_ALLOWED",
      });
    }
  });

  it("rejects a directory junction/symlink that escapes the workspace", async () => {
    const { workspace, security, root, outside } = fixture();
    makeDirectoryLink(outside, join(root, "junction"));

    for (const input of ["junction", "junction/secret.txt"]) {
      await expect(resolveWorkspacePath(workspace, security, input)).rejects.toMatchObject({
        code: "SYMLINK_NOT_ALLOWED",
      });
    }

    await expect(
      resolveWorkspacePath(workspace, security, "junction/new-file.txt", { allowMissing: true }),
    ).rejects.toMatchObject({ code: "SYMLINK_NOT_ALLOWED" });
  });

  it("rejects a symlinked directory even when it points inside the workspace", async () => {
    const { workspace, security, root } = fixture();
    makeDirectoryLink(join(root, "dir"), join(root, "dir-link"));

    await expect(
      resolveWorkspacePath(workspace, security, "dir-link/child.txt"),
    ).rejects.toMatchObject({ code: "SYMLINK_NOT_ALLOWED" });
  });

  it("rejects a workspace root that is itself a symlink", async () => {
    const { workspace, security, root, parent } = fixture();
    const rootLink = join(parent, "root-link");
    makeDirectoryLink(root, rootLink);

    await expect(
      resolveWorkspacePath({ ...workspace, root: rootLink }, security, "file.txt"),
    ).rejects.toMatchObject({ code: "SYMLINK_NOT_ALLOWED" });
  });
});

describe("resolveWorkspacePath blocked paths", () => {
  it("blocks secrets before touching the filesystem", async () => {
    const { workspace, security } = fixture();
    for (const input of [
      ".env",
      ".env.local",
      "config/.env",
      ".git/config",
      "certs/server.pem",
      "certs/server.key",
      "server.pem",
      "nested/missing/.env",
    ]) {
      await expect(resolveWorkspacePath(workspace, security, input)).rejects.toMatchObject({
        code: "PATH_BLOCKED",
      });
    }
  });

  it("does not block .gitignore and still blocks .git with an empty blockedPaths list", async () => {
    const { workspace, security } = fixture();
    await expect(resolveWorkspacePath(workspace, security, ".gitignore")).resolves.toMatchObject({
      relative: ".gitignore",
    });

    const noPatterns = securityWith({ blockedPaths: [] });
    await expect(resolveWorkspacePath(workspace, noPatterns, ".env")).resolves.toMatchObject({
      relative: ".env",
    });
    await expect(resolveWorkspacePath(workspace, noPatterns, ".git/config")).rejects.toMatchObject({
      code: "PATH_BLOCKED",
    });
  });

  it("rejects NTFS alternate data streams on Windows", async () => {
    if (process.platform !== "win32") return;
    const { workspace, security } = fixture();
    await expect(
      resolveWorkspacePath(workspace, security, "file.txt:stream"),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });
  });
});

describe("isBlockedPath", () => {
  it("matches defaults by basename and nested glob", () => {
    const security = createDefaultConfig().security;
    for (const input of [
      ".env",
      ".env.local",
      "config/.env",
      "config/.env.production",
      ".git",
      ".git/config",
      "deep/nested/.git/objects",
      "cert.pem",
      "certs/server.pem",
      "private.key",
      "keys/deep/private.key",
    ]) {
      expect(isBlockedPath(input, security), input).toBe(true);
    }

    for (const input of [".", "", ".gitignore", "src/.envrc", "file.txt", "certs/readme.md"]) {
      expect(isBlockedPath(input, security), input).toBe(false);
    }
  });

  it("normalizes backslashes and honors custom patterns", () => {
    const security = securityWith({ blockedPaths: ["secrets/**"] });
    expect(isBlockedPath(".git\\config", security)).toBe(true);
    expect(isBlockedPath("secrets/token.txt", security)).toBe(true);
    expect(isBlockedPath("deep/secrets/token.txt", security)).toBe(false);
  });

  it("is case-insensitive on Windows", () => {
    const security = createDefaultConfig().security;
    if (process.platform === "win32") {
      expect(isBlockedPath(".ENV", security)).toBe(true);
      expect(isBlockedPath(".Git/config", security)).toBe(true);
    } else {
      expect(isBlockedPath(".ENV", security)).toBe(false);
    }
  });
});

describe("isIgnoredDirectory", () => {
  it("matches default directory names", () => {
    const security = createDefaultConfig().security;
    for (const name of ["node_modules", ".git", "dist", "build", "coverage", "__pycache__"]) {
      expect(isIgnoredDirectory(name, security), name).toBe(true);
    }
    for (const name of ["src", "tests", "docs", "node_modules-copy"]) {
      expect(isIgnoredDirectory(name, security), name).toBe(false);
    }
  });

  it("always ignores .git and rejects path-like names", () => {
    const security = securityWith({ ignoredDirectories: [] });
    expect(isIgnoredDirectory(".git", security)).toBe(true);
    expect(isIgnoredDirectory("node_modules", security)).toBe(false);

    for (const name of ["", ".", "..", "a/b", "a\\b"]) {
      expect(isIgnoredDirectory(name, security), name).toBe(false);
    }
  });

  it("uses custom entries and is case-insensitive on Windows", () => {
    const security = securityWith({ ignoredDirectories: ["tmp-cache"] });
    expect(isIgnoredDirectory("tmp-cache", security)).toBe(true);
    expect(isIgnoredDirectory("TMP-CACHE", security)).toBe(process.platform === "win32");
  });
});
