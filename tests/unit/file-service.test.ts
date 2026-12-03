import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BridgeConfig,
  createDefaultConfig,
  parseConfig,
  type SecurityConfig,
} from "../../src/config/schema.js";
import { WorkspaceManager } from "../../src/core/workspace/index.js";
import { FileService } from "../../src/services/filesystem/file-service.js";
import { workspacePermissions } from "../helpers/permissions.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

interface Fixture {
  readonly parent: string;
  readonly root: string;
  readonly service: FileService;
  readonly security: SecurityConfig;
}

function hashOf(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

async function makeFixture(
  options: { write?: boolean; read?: boolean; security?: Partial<SecurityConfig> } = {},
): Promise<Fixture> {
  const parent = await makeTempDirectory("agent-bridge-phase1-files-");
  tempDirectories.push(parent);
  const root = join(parent, "workspace");
  await mkdir(root, { recursive: true });

  const security: SecurityConfig = { ...createDefaultConfig().security, ...options.security };
  const config: BridgeConfig = parseConfig({
    version: 5,
    workspaces: [
      {
        id: "test",
        path: root,
        permissions: workspacePermissions({
          filesystem: {
            read: options.read === false ? "deny" : "allow",
            write: options.write === true ? "allow" : "deny",
          },
        }),
      },
    ],
    security,
  });

  const workspaceManager = new WorkspaceManager(config);
  const service = new FileService({ workspaceManager, security: config.security });

  return { parent, root, service, security: config.security };
}

async function directoryLink(target: string, link: string): Promise<void> {
  await symlink(target, link, process.platform === "win32" ? "junction" : "dir");
}

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

describe("FileService.tree", () => {
  async function makeTreeFixture(): Promise<Fixture> {
    const fixture = await makeFixture();
    const { root, parent } = fixture;

    await mkdir(join(root, "a-dir"), { recursive: true });
    await mkdir(join(root, "b-dir"), { recursive: true });
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(parent, "outside"), { recursive: true });

    await writeFile(join(root, "a-dir", "x.txt"), "x", "utf8");
    await writeFile(join(root, "b-dir", "y.txt"), "y", "utf8");
    await writeFile(join(root, "a.txt"), "a", "utf8");
    await writeFile(join(root, ".env"), "SECRET=1", "utf8");
    await writeFile(join(root, "node_modules", "pkg", "index.js"), "ignored", "utf8");
    await writeFile(join(parent, "outside", "secret.txt"), "secret", "utf8");
    await directoryLink(join(parent, "outside"), join(root, "linked"));

    return fixture;
  }

  it("returns sorted entries, skips blocked and ignored paths, and does not recurse links", async () => {
    const { service } = await makeTreeFixture();

    const result = await service.tree("test", {});
    const paths = result.entries.map((entry) => entry.path);

    expect(result.path).toBe(".");
    expect(result.truncated).toBe(false);
    expect(paths).toContain("a-dir");
    expect(paths).toContain("a-dir/x.txt");
    expect(paths).toContain("b-dir/y.txt");
    expect(paths).toContain("a.txt");
    expect(paths).toContain("linked");
    expect(paths).not.toContain(".env");
    expect(paths).not.toContain("node_modules");
    expect(paths.some((path) => path.startsWith("linked/"))).toBe(false);

    const linked = result.entries.find((entry) => entry.path === "linked");
    expect(linked).toMatchObject({ type: "symlink", name: "linked" });
    expect(linked).not.toHaveProperty("size");

    const directories = result.entries.filter((entry) => entry.type === "directory");
    const files = result.entries.filter((entry) => entry.type === "file");
    expect(directories.map((entry) => entry.path)).toEqual(["a-dir", "b-dir"]);
    expect(files.map((entry) => entry.path)).toEqual(["a-dir/x.txt", "b-dir/y.txt", "a.txt"]);
  });

  it("honors depth and entry limits and reports truncation", async () => {
    const { service } = await makeTreeFixture();

    const shallow = await service.tree("test", { depth: 1 });
    expect(shallow.entries.map((entry) => entry.path)).toContain("a-dir");
    expect(shallow.entries.map((entry) => entry.path)).not.toContain("a-dir/x.txt");
    expect(shallow.truncated).toBe(true);

    const limited = await service.tree("test", { maxEntries: 2 });
    expect(limited.entries).toHaveLength(2);
    expect(limited.truncated).toBe(true);
  });

  it("returns workspace-relative paths when starting from a subdirectory", async () => {
    const { service } = await makeTreeFixture();

    const result = await service.tree("test", { path: "a-dir", depth: 2 });
    expect(result.path).toBe("a-dir");
    expect(result.entries.map((entry) => entry.path)).toEqual(["a-dir/x.txt"]);
  });

  it("rejects a file as the tree root and blocked roots", async () => {
    const { service, root } = await makeTreeFixture();
    await writeFile(join(root, "file.txt"), "content", "utf8");

    await expect(service.tree("test", { path: "file.txt" })).rejects.toMatchObject({
      code: "NOT_A_DIRECTORY",
    });
    await expect(service.tree("test", { path: ".env" })).rejects.toMatchObject({
      code: "PATH_BLOCKED",
    });
  });
});

describe("FileService.read", () => {
  it("reads line ranges, returns the full-file hash and reports truncation", async () => {
    const { service, root } = await makeFixture();
    const content = "one\ntwo\nthree\nfour\nfive\n";
    await writeFile(join(root, "file.txt"), content, "utf8");

    const partial = await service.read("test", {
      path: "file.txt",
      startLine: 2,
      maxLines: 2,
    });

    expect(partial).toMatchObject({
      workspaceId: "test",
      path: "file.txt",
      content: "two\nthree",
      startLine: 2,
      endLine: 3,
      totalLines: 5,
      truncated: true,
      sha256: hashOf(content),
    });

    const full = await service.read("test", { path: "file.txt", maxLines: 200 });
    expect(full.content).toBe("one\ntwo\nthree\nfour\nfive");
    expect(full.truncated).toBe(false);

    const beyond = await service.read("test", { path: "file.txt", startLine: 99 });
    expect(beyond.content).toBe("");
    expect(beyond.endLine).toBe(98);
    expect(beyond.truncated).toBe(false);
  });

  it("preserves CRLF between selected lines for exact patching", async () => {
    const { service, root } = await makeFixture();
    const content = "one\r\ntwo\r\nthree\r\n";
    await writeFile(join(root, "crlf.txt"), content, "utf8");

    const partial = await service.read("test", { path: "crlf.txt", maxLines: 2 });
    expect(partial.content).toBe("one\r\ntwo");
    expect(partial.totalLines).toBe(3);
    expect(partial.sha256).toBe(hashOf(content));
  });

  it("rejects binary files and files above maxFileBytes", async () => {
    const binary = await makeFixture();
    await writeFile(join(binary.root, "binary.bin"), Buffer.from([0x61, 0x00, 0x62]));

    await expect(binary.service.read("test", { path: "binary.bin" })).rejects.toMatchObject({
      code: "BINARY_FILE",
    });

    const small = await makeFixture({ security: { maxFileBytes: 1_024 } });
    await writeFile(join(small.root, "large.txt"), "x".repeat(2_000), "utf8");

    await expect(small.service.read("test", { path: "large.txt" })).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
    });
  });

  it("truncates output at complete lines", async () => {
    const { service, root } = await makeFixture({ security: { maxOutputBytes: 1_024 } });
    const lines = Array.from({ length: 20 }, (_, index) => `${index}`.padStart(3, "0").repeat(33));
    await writeFile(join(root, "many-lines.txt"), `${lines.join("\n")}\n`, "utf8");

    const result = await service.read("test", { path: "many-lines.txt" });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(1_024);

    const returned = result.content.split("\n");
    expect(returned.length).toBeGreaterThan(0);
    for (const line of returned) expect(line).toHaveLength(99);
  });

  it("rejects directories and denied read permission", async () => {
    const { service, root } = await makeFixture();
    await mkdir(join(root, "dir"));

    await expect(service.read("test", { path: "dir" })).rejects.toMatchObject({
      code: "NOT_A_FILE",
    });

    const denied = await makeFixture({ read: false });
    await writeFile(join(denied.root, "file.txt"), "content", "utf8");
    await expect(denied.service.read("test", { path: "file.txt" })).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
  });
});

describe("FileService.write", () => {
  it("creates files, requires hashes for existing files and overwrites atomically", async () => {
    const { service, root } = await makeFixture({ write: true });

    const created = await service.write("test", { path: "new.txt", content: "hello" });
    expect(created).toMatchObject({
      workspaceId: "test",
      path: "new.txt",
      created: true,
      bytesWritten: 5,
      sha256: hashOf("hello"),
    });
    expect(await readFile(join(root, "new.txt"), "utf8")).toBe("hello");

    await expect(service.write("test", { path: "new.txt", content: "next" })).rejects.toMatchObject(
      { code: "HASH_REQUIRED" },
    );

    const current = await service.stat("test", { path: "new.txt" });
    await expect(
      service.write("test", {
        path: "new.txt",
        content: "next",
        expectedHash: "0".repeat(64),
      }),
    ).rejects.toMatchObject({
      code: "HASH_MISMATCH",
      details: { currentHash: current.sha256 },
    });

    const overwritten = await service.write("test", {
      path: "new.txt",
      content: "next",
      expectedHash: current.sha256,
    });
    expect(overwritten).toMatchObject({
      created: false,
      bytesWritten: 4,
      sha256: hashOf("next"),
    });
    expect(await readFile(join(root, "new.txt"), "utf8")).toBe("next");

    const entries = await readdir(root);
    expect(entries.some((entry) => entry.startsWith(".agent-bridge-"))).toBe(false);
  });

  it("rejects an expectedHash for a new file and accepts createParents", async () => {
    const { service, root } = await makeFixture({ write: true });

    await expect(
      service.write("test", {
        path: "brand-new.txt",
        content: "content",
        expectedHash: hashOf("content"),
      }),
    ).rejects.toMatchObject({ code: "HASH_MISMATCH" });

    await expect(
      service.write("test", { path: "nested/deep/file.txt", content: "content" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const created = await service.write("test", {
      path: "nested/deep/file.txt",
      content: "content",
      createParents: true,
    });
    expect(created.created).toBe(true);
    expect(await readFile(join(root, "nested", "deep", "file.txt"), "utf8")).toBe("content");
  });

  it("rejects blocked paths, symlink components and invalid hashes", async () => {
    const { service, root, parent } = await makeFixture({ write: true });
    await mkdir(join(parent, "outside"), { recursive: true });
    await directoryLink(join(parent, "outside"), join(root, "linked-dir"));

    await expect(service.write("test", { path: ".env", content: "secret" })).rejects.toMatchObject({
      code: "PATH_BLOCKED",
    });

    await expect(
      service.write("test", { path: "linked-dir/file.txt", content: "x" }),
    ).rejects.toMatchObject({ code: "SYMLINK_NOT_ALLOWED" });

    await expect(
      service.write("test", {
        path: "file.txt",
        content: "x",
        expectedHash: "not-a-hash",
      }),
    ).rejects.toMatchObject({ code: "INVALID_HASH" });
  });

  it("requires write permission", async () => {
    const { service } = await makeFixture();
    await expect(
      service.write("test", { path: "file.txt", content: "content" }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });
});

describe("FileService.patch", () => {
  async function patchFixture(): Promise<{ service: FileService; root: string; hash: string }> {
    const fixture = await makeFixture({ write: true });
    const content = "hello world\nhello again\n";
    await writeFile(join(fixture.root, "file.txt"), content, "utf8");
    return { service: fixture.service, root: fixture.root, hash: hashOf(content) };
  }

  it("applies literal replacements sequentially", async () => {
    const { service, root, hash } = await patchFixture();

    const result = await service.patch("test", {
      path: "file.txt",
      expectedHash: hash,
      edits: [
        { oldText: "hello", newText: "hi", replaceAll: true },
        { oldText: "again", newText: "later" },
      ],
    });

    expect(result).toMatchObject({
      editsApplied: 2,
      changed: true,
      sha256: hashOf("hi world\nhi later\n"),
    });
    expect(await readFile(join(root, "file.txt"), "utf8")).toBe("hi world\nhi later\n");
  });

  it("reports ambiguous, missing and invalid edits", async () => {
    const { service, hash } = await patchFixture();

    await expect(
      service.patch("test", {
        path: "file.txt",
        expectedHash: hash,
        edits: [{ oldText: "hello", newText: "hi" }],
      }),
    ).rejects.toMatchObject({
      code: "PATCH_AMBIGUOUS",
      details: { index: 0, count: 2 },
    });

    await expect(
      service.patch("test", {
        path: "file.txt",
        expectedHash: hash,
        edits: [{ oldText: "missing", newText: "x" }],
      }),
    ).rejects.toMatchObject({ code: "PATCH_NOT_APPLIED", details: { index: 0 } });

    await expect(
      service.patch("test", {
        path: "file.txt",
        expectedHash: hash,
        edits: [{ oldText: "", newText: "x" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_PATCH", details: { index: 0 } });
  });

  it("detects hash conflicts and avoids writes when nothing changes", async () => {
    const { service, root, hash } = await patchFixture();

    await expect(
      service.patch("test", {
        path: "file.txt",
        expectedHash: "0".repeat(64),
        edits: [{ oldText: "hello", newText: "hi", replaceAll: true }],
      }),
    ).rejects.toMatchObject({ code: "HASH_MISMATCH", details: { currentHash: hash } });

    const unchanged = await service.patch("test", {
      path: "file.txt",
      expectedHash: hash,
      edits: [{ oldText: "hello", newText: "hello", replaceAll: true }],
    });
    expect(unchanged).toMatchObject({
      changed: false,
      editsApplied: 1,
      sha256: hash,
      bytesWritten: 24,
    });
    expect(await readFile(join(root, "file.txt"), "utf8")).toBe("hello world\nhello again\n");
  });

  it("requires write permission", async () => {
    const fixture = await makeFixture();
    await writeFile(join(fixture.root, "file.txt"), "hello", "utf8");
    const hash = hashOf("hello");

    await expect(
      fixture.service.patch("test", {
        path: "file.txt",
        expectedHash: hash,
        edits: [{ oldText: "hello", newText: "hi" }],
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });
});

describe("FileService.find", () => {
  async function findFixture(options: { security?: Partial<SecurityConfig> } = {}) {
    const fixture = await makeFixture(options);
    await mkdir(join(fixture.root, "src"), { recursive: true });
    await mkdir(join(fixture.root, "docs"), { recursive: true });
    await mkdir(join(fixture.root, "node_modules", "pkg"), { recursive: true });

    await writeFile(join(fixture.root, "src", "a.ts"), "a", "utf8");
    await writeFile(join(fixture.root, "src", "b.js"), "b", "utf8");
    await writeFile(join(fixture.root, "src", "binary.ts"), Buffer.from([0x00, 0x01]));
    await writeFile(join(fixture.root, "docs", "a.md"), "docs", "utf8");
    await writeFile(join(fixture.root, "node_modules", "pkg", "ignored.ts"), "ignored", "utf8");
    await writeFile(join(fixture.root, ".env"), "secret", "utf8");

    return fixture;
  }

  it("matches basenames and paths while skipping blocked and ignored entries", async () => {
    const { service } = await findFixture();

    const result = await service.find("test", { pattern: "*.ts" });
    const paths = result.results.map((entry) => entry.path);
    expect(paths).toEqual(["src/a.ts", "src/binary.ts"]);
    expect(result.truncated).toBe(false);
    expect(result.scannedEntries).toBeGreaterThan(result.results.length);
    expect(result.results[0]?.mtime).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const base = await service.find("test", { pattern: "a.*", path: "src" });
    expect(base.results.map((entry) => entry.path)).toEqual(["src/a.ts"]);
  });

  it("honors maxResults and output byte bounds", async () => {
    const { service } = await findFixture();

    const limited = await service.find("test", { pattern: "*.ts", maxResults: 1 });
    expect(limited.results).toHaveLength(1);
    expect(limited.truncated).toBe(true);

    const exact = await service.find("test", { pattern: "*.js", maxResults: 1 });
    expect(exact.results.map((entry) => entry.path)).toEqual(["src/b.js"]);
    expect(exact.truncated).toBe(false);

    const bytes = await findFixture({ security: { maxOutputBytes: 1_024 } });
    for (let index = 0; index < 30; index += 1) {
      const name = `generated-${index.toString().padStart(2, "0")}-${"x".repeat(30)}.txt`;
      await writeFile(join(bytes.root, name), "x", "utf8");
    }

    const bounded = await bytes.service.find("test", { pattern: "*" });
    expect(bounded.truncated).toBe(true);
    expect(bounded.results.length).toBeLessThan(30);
  });
});

describe("FileService.search", () => {
  async function searchFixture(options: { security?: Partial<SecurityConfig> } = {}) {
    const fixture = await makeFixture(options);
    await mkdir(join(fixture.root, "node_modules"), { recursive: true });

    await writeFile(join(fixture.root, "a.txt"), "Hello World\nsecond line\n", "utf8");
    await writeFile(join(fixture.root, "b.txt"), "hello again\nHELLO", "utf8");
    await writeFile(join(fixture.root, "literal.txt"), "aXb a.b\n", "utf8");
    await writeFile(join(fixture.root, "binary.bin"), Buffer.from("hello\u0000"));
    await writeFile(join(fixture.root, "node_modules", "ignored.txt"), "hello", "utf8");
    await writeFile(join(fixture.root, ".env"), "hello", "utf8");
    await writeFile(join(fixture.root, "long.txt"), `Hello ${"x".repeat(300)}\n`, "utf8");

    return fixture;
  }

  it("searches literally and case-insensitively by default", async () => {
    const { service } = await searchFixture();

    const result = await service.search("test", { query: "hello" });
    expect(result.results).toEqual(
      expect.arrayContaining([
        { path: "a.txt", line: 1, column: 1, preview: "Hello World" },
        { path: "b.txt", line: 1, column: 1, preview: "hello again" },
        { path: "b.txt", line: 2, column: 1, preview: "HELLO" },
      ]),
    );
    expect(result.results.some((entry) => entry.path === "binary.bin")).toBe(false);
    expect(result.results.some((entry) => entry.path === "node_modules/ignored.txt")).toBe(false);
    expect(result.results.some((entry) => entry.path === ".env")).toBe(false);
    expect(result.scannedFiles).toBeGreaterThan(0);

    const sensitive = await service.search("test", { query: "hello", caseSensitive: true });
    expect(sensitive.results).toEqual([
      { path: "b.txt", line: 1, column: 1, preview: "hello again" },
    ]);

    const literal = await service.search("test", { query: "a.b" });
    expect(literal.results).toEqual([
      { path: "literal.txt", line: 1, column: 5, preview: "aXb a.b" },
    ]);

    const regexLike = await service.search("test", { query: "a.*b" });
    expect(regexLike.results).toHaveLength(0);
  });

  it("truncates previews, honors maxResults and output bounds", async () => {
    const { service } = await searchFixture();
    const all = await service.search("test", { query: "hello" });
    const long = all.results.find((entry) => entry.path === "long.txt");
    expect(long?.preview).toHaveLength(200);

    const limited = await service.search("test", { query: "hello", maxResults: 1 });
    expect(limited.results).toHaveLength(1);
    expect(limited.truncated).toBe(true);

    const bytes = await searchFixture({ security: { maxOutputBytes: 1_024 } });
    for (let index = 0; index < 30; index += 1) {
      await writeFile(
        join(bytes.root, `match-${index.toString().padStart(2, "0")}.txt`),
        "hello\n",
        "utf8",
      );
    }

    const bounded = await bytes.service.search("test", { query: "hello" });
    expect(bounded.truncated).toBe(true);
    expect(bounded.results.length).toBeLessThan(30);
  });
});

describe("FileService.stat", () => {
  it("returns file and directory metadata with optional hashes", async () => {
    const { service, root } = await makeFixture();
    await writeFile(join(root, "file.txt"), "content", "utf8");
    await mkdir(join(root, "dir"));

    const file = await service.stat("test", { path: "file.txt" });
    expect(file).toMatchObject({
      path: "file.txt",
      type: "file",
      size: 7,
      sha256: hashOf("content"),
    });
    expect(file.mtime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(file.mode).toBeGreaterThan(0);

    const withoutHash = await service.stat("test", { path: "file.txt", includeHash: false });
    expect(withoutHash.sha256).toBeUndefined();

    const directory = await service.stat("test", { path: "dir" });
    expect(directory).toMatchObject({ path: "dir", type: "directory" });
    expect(directory.sha256).toBeUndefined();
  });

  it("rejects symlinks, roots, missing paths and omits hashes for large files", async () => {
    const { service, root, parent } = await makeFixture({
      security: { maxFileBytes: 1_024 },
    });
    await mkdir(join(parent, "outside"), { recursive: true });
    await writeFile(join(parent, "outside", "secret.txt"), "secret", "utf8");
    await directoryLink(join(parent, "outside"), join(root, "linked"));
    await writeFile(join(root, "large.txt"), "x".repeat(2_000), "utf8");

    await expect(service.stat("test", { path: "linked" })).rejects.toMatchObject({
      code: "SYMLINK_NOT_ALLOWED",
    });
    await expect(service.stat("test", { path: "." })).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
    await expect(service.stat("test", { path: "missing.txt" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    const large = await service.stat("test", { path: "large.txt" });
    expect(large.sha256).toBeUndefined();
  });
});

describe("FileService temporary files", () => {
  it("removes temporary files after failed writes", async () => {
    const { service, root } = await makeFixture({ write: true });
    await writeFile(join(root, "file.txt"), "original", "utf8");

    await expect(
      service.write("test", {
        path: "file.txt",
        content: "replacement",
        expectedHash: "0".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "HASH_MISMATCH" });

    const entries = await readdir(root);
    expect(entries.some((entry) => entry.startsWith(".agent-bridge-"))).toBe(false);
  });

  it("keeps the original file when a patch hash check fails after editing", async () => {
    const { service, root } = await makeFixture({ write: true });
    await writeFile(join(root, "file.txt"), "original", "utf8");

    await expect(
      service.patch("test", {
        path: "file.txt",
        expectedHash: "0".repeat(64),
        edits: [{ oldText: "original", newText: "changed" }],
      }),
    ).rejects.toMatchObject({ code: "HASH_MISMATCH" });

    expect(await readFile(join(root, "file.txt"), "utf8")).toBe("original");
  });
});
