import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONFIG_VERSION,
  createDefaultConfig,
  parseConfig,
  type SecurityConfig,
} from "../../src/config/schema.js";
import { WorkspaceManager } from "../../src/core/workspace/index.js";
import { FileService } from "../../src/services/filesystem/file-service.js";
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
  options: { read?: boolean; security?: Partial<SecurityConfig> } = {},
): Promise<Fixture> {
  const parent = await makeTempDirectory("agent-bridge-phase1-batch-");
  tempDirectories.push(parent);
  const root = join(parent, "workspace");
  await mkdir(root, { recursive: true });

  const security: SecurityConfig = { ...createDefaultConfig().security, ...options.security };
  const template = parseConfig({
    version: CONFIG_VERSION,
    workspaces: [{ id: "template", path: root }],
  });
  const permissions = template.workspaces[0]?.permissions;
  if (permissions === undefined) throw new Error("Template workspace permissions are missing.");
  permissions.filesystem.read = options.read === false ? "deny" : "allow";

  const config = parseConfig({
    version: CONFIG_VERSION,
    workspaces: [{ id: "test", path: root, permissions }],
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

describe("FileService.readBatch", () => {
  it("reads multiple files, line ranges and CRLF content with hashes", async () => {
    const { service, root, security } = await makeFixture();
    const alpha = "alpha\n";
    const crlf = "one\r\ntwo\r\nthree\r\n";
    await writeFile(join(root, "alpha.txt"), alpha, "utf8");
    await writeFile(join(root, "crlf.txt"), crlf, "utf8");

    const result = await service.readBatch("test", {
      files: [{ path: "alpha.txt" }, { path: "crlf.txt", startLine: 1, maxLines: 2 }],
    });

    expect(result.workspaceId).toBe("test");
    expect(result.maxBytes).toBe(security.maxOutputBytes);
    expect(result.truncated).toBe(false);
    expect(result.files).toHaveLength(2);

    expect(result.files[0]).toMatchObject({
      path: "alpha.txt",
      content: "alpha",
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncated: false,
      sha256: hashOf(alpha),
      size: Buffer.byteLength(alpha),
      encoding: "utf-8",
    });
    expect(result.files[0]?.error).toBeUndefined();

    expect(result.files[1]).toMatchObject({
      path: "crlf.txt",
      content: "one\r\ntwo",
      startLine: 1,
      endLine: 2,
      totalLines: 3,
      truncated: true,
      sha256: hashOf(crlf),
      size: Buffer.byteLength(crlf),
      encoding: "utf-8",
    });

    expect(result.totalBytes).toBe(
      Buffer.byteLength("alpha", "utf8") + Buffer.byteLength("one\r\ntwo", "utf8"),
    );
  });

  it("captures per-file errors without failing the batch", async () => {
    const { service, root, parent } = await makeFixture();
    await writeFile(join(root, "binary.bin"), Buffer.from([0x61, 0x00, 0x62]));
    await writeFile(join(root, ".env"), "SECRET=1", "utf8");
    await mkdir(join(parent, "outside"), { recursive: true });
    await writeFile(join(parent, "outside", "secret.txt"), "secret", "utf8");
    await directoryLink(join(parent, "outside"), join(root, "linked"));

    const absoluteInput = join(root, "binary.bin");
    const result = await service.readBatch("test", {
      files: [
        { path: "binary.bin" },
        { path: "missing.txt" },
        { path: ".env" },
        { path: "linked/secret.txt" },
        { path: absoluteInput },
        { path: "alpha.txt", startLine: 0 },
        { path: "linked" },
      ],
    });

    expect(result.files).toHaveLength(7);
    expect(result.files.map((entry) => entry.error?.code)).toEqual([
      "BINARY_FILE",
      "NOT_FOUND",
      "PATH_BLOCKED",
      "SYMLINK_NOT_ALLOWED",
      "INVALID_PATH",
      "INVALID_ARGUMENT",
      "SYMLINK_NOT_ALLOWED",
    ]);
    expect(result.files[4]?.path).toBe("");
    expect(result.files[2]?.path).toBe(".env");
    expect(result.totalBytes).toBe(0);
    expect(result.truncated).toBe(false);

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain(parent);
  });

  it("returns duplicate paths independently and counts their bytes twice", async () => {
    const { service, root } = await makeFixture();
    await writeFile(join(root, "same.txt"), "same", "utf8");

    const result = await service.readBatch("test", {
      files: [{ path: "same.txt" }, { path: "./same.txt" }],
    });

    expect(result.files.map((entry) => entry.path)).toEqual(["same.txt", "same.txt"]);
    expect(result.files.map((entry) => entry.content)).toEqual(["same", "same"]);
    expect(result.totalBytes).toBe(8);
  });

  it("stops at the total byte budget and includes only complete files", async () => {
    const { service, root } = await makeFixture();
    await writeFile(join(root, "one.txt"), "12345", "utf8");
    await writeFile(join(root, "two.txt"), "67890", "utf8");
    await writeFile(join(root, "three.txt"), "abc", "utf8");

    const result = await service.readBatch("test", {
      files: [{ path: "one.txt" }, { path: "two.txt" }, { path: "three.txt" }],
      maxBytes: 8,
    });

    expect(result.maxBytes).toBe(8);
    expect(result.totalBytes).toBe(5);
    expect(result.truncated).toBe(true);
    expect(result.files).toHaveLength(2);
    expect(result.files[0]).toMatchObject({ path: "one.txt", content: "12345" });
    expect(result.files[1]).toMatchObject({
      path: "two.txt",
      truncated: true,
      sha256: hashOf("67890"),
      size: 5,
    });
    expect(result.files[1]?.content).toBeUndefined();
    expect(result.files.some((entry) => entry.path === "three.txt")).toBe(false);
  });

  it("clamps maxBytes to security.maxOutputBytes", async () => {
    const { service, root } = await makeFixture({ security: { maxOutputBytes: 1_024 } });
    await writeFile(join(root, "file.txt"), "content", "utf8");

    const result = await service.readBatch("test", {
      files: [{ path: "file.txt" }],
      maxBytes: 1_000_000,
    });

    expect(result.maxBytes).toBe(1_024);
  });

  it("rejects more than 50 files and a denied workspace read permission", async () => {
    const { service } = await makeFixture();
    const tooMany = Array.from({ length: 51 }, (_, index) => ({ path: `file-${index}.txt` }));

    await expect(service.readBatch("test", { files: tooMany })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });

    const denied = await makeFixture({ read: false });
    await expect(
      denied.service.readBatch("test", { files: [{ path: "file.txt" }] }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("does not create or modify files while reading", async () => {
    const { service, root } = await makeFixture();
    await writeFile(join(root, "plain.txt"), "plain", "utf8");

    await service.readBatch("test", { files: [{ path: "plain.txt" }] });

    expect(existsSync(join(root, "plain.txt"))).toBe(true);
  });
});
