import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONFIG_VERSION,
  createDefaultConfig,
  parseConfig,
  type SecurityConfig,
} from "../../src/config/schema.js";
import { WorkspaceManager } from "../../src/core/workspace/index.js";
import {
  type ChangeJournal,
  changeSetDirectory,
  writeChangeJournal,
} from "../../src/services/filesystem/change-journal.js";
import { ChangeSetService } from "../../src/services/filesystem/change-set.js";
import {
  type Change,
  type ChangeSetApprovalDecision,
  ChangeSetError,
  type ChangeSetPolicy,
  type ChangeSetPolicyOperation,
} from "../../src/services/filesystem/change-set-types.js";
import { FileService } from "../../src/services/filesystem/file-service.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

function hashOf(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

class FakePolicy implements ChangeSetPolicy {
  decisionFor: (
    operation: ChangeSetPolicyOperation,
    relativePath: string,
  ) => ChangeSetApprovalDecision = () => "allow";

  readonly created: Array<{
    workspaceId: string;
    operation: string;
    target: string;
    paramsHash: string;
    riskSummary: string;
  }> = [];

  readonly consumed: Array<{ approvalId: string; paramsHash: string }> = [];

  async decide(
    _workspaceId: string,
    operation: ChangeSetPolicyOperation,
    relativePath: string,
  ): Promise<ChangeSetApprovalDecision> {
    return this.decisionFor(operation, relativePath);
  }

  async createApproval(input: {
    workspaceId: string;
    operation: string;
    target: string;
    paramsHash: string;
    riskSummary: string;
  }): Promise<string> {
    this.created.push(input);
    return "ap_test";
  }

  async consumeApproval(approvalId: string, paramsHash: string): Promise<void> {
    this.consumed.push({ approvalId, paramsHash });
  }
}

interface Fixture {
  readonly parent: string;
  readonly root: string;
  readonly dataDir: string;
  readonly service: ChangeSetService;
  readonly workspaceManager: WorkspaceManager;
  readonly fileService: FileService;
  readonly security: SecurityConfig;
  readonly policy: FakePolicy;
}

async function makeFixture(
  options: { security?: Partial<SecurityConfig>; failAfter?: number; policy?: FakePolicy } = {},
): Promise<Fixture> {
  const parent = await makeTempDirectory("agent-bridge-phase1-changeset-");
  tempDirectories.push(parent);
  const root = join(parent, "workspace");
  const dataDir = join(parent, "data");
  await mkdir(root, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const security: SecurityConfig = { ...createDefaultConfig().security, ...options.security };
  const template = parseConfig({
    version: CONFIG_VERSION,
    workspaces: [{ id: "template", path: root }],
  });
  const permissions = template.workspaces[0]?.permissions;
  if (permissions === undefined) throw new Error("Template workspace permissions are missing.");
  permissions.filesystem.write = "allow";

  const config = parseConfig({
    version: CONFIG_VERSION,
    workspaces: [{ id: "test", path: root, permissions }],
    security,
  });

  const workspaceManager = new WorkspaceManager(config);
  const fileService = new FileService({
    workspaceManager,
    security: config.security,
  });
  const policy = options.policy ?? new FakePolicy();
  const service = new ChangeSetService({
    workspaceManager,
    fileService,
    security: config.security,
    dataDir,
    policy,
    ...(options.failAfter === undefined ? {} : { failAfter: options.failAfter }),
  });

  return {
    parent,
    root,
    dataDir,
    service,
    workspaceManager,
    fileService,
    security: config.security,
    policy,
  };
}

async function directoryLink(target: string, link: string): Promise<void> {
  await symlink(target, link, process.platform === "win32" ? "junction" : "dir");
}

async function readJournal(fixture: Fixture, transactionId: string): Promise<ChangeJournal> {
  const raw = await readFile(
    join(changeSetDirectory(fixture.dataDir, transactionId), "journal.json"),
    "utf8",
  );
  return JSON.parse(raw) as ChangeJournal;
}

async function expectChangeSetError(
  promise: Promise<unknown>,
  code: string,
): Promise<ChangeSetError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ChangeSetError);
    const changeSetError = error as ChangeSetError;
    expect(changeSetError.code).toBe(code);
    return changeSetError;
  }
  throw new Error(`Expected ChangeSetError ${code}.`);
}

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

describe("ChangeSetService dry run", () => {
  it("plans changes without writing files, journals, or approval requests", async () => {
    const fixture = await makeFixture();
    await writeFile(join(fixture.root, "target.txt"), "old", "utf8");
    await writeFile(join(fixture.root, "source.txt"), "copy me", "utf8");
    await writeFile(join(fixture.root, "move.txt"), "move me", "utf8");
    await writeFile(join(fixture.root, "delete.txt"), "delete me", "utf8");

    const changes: Change[] = [
      { type: "write", path: "new.txt", content: "new" },
      {
        type: "patch",
        path: "target.txt",
        expectedHash: hashOf("old"),
        edits: [{ oldText: "old", newText: "new" }],
      },
      { type: "copy", source: "source.txt", destination: "copied.txt" },
      {
        type: "move",
        source: "move.txt",
        destination: "moved.txt",
        expectedHash: hashOf("move me"),
      },
      { type: "delete", path: "delete.txt", expectedHash: hashOf("delete me") },
    ];

    const result = await fixture.service.apply({
      workspaceId: "test",
      changes,
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    expect(result.approvalRequired).toBe(false);
    expect(result.wouldChange).toBe(true);
    expect(result.conflicts).toEqual([]);
    expect(result.paramsHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.applied.map((entry) => entry.status)).toEqual([
      "would_apply",
      "would_apply",
      "would_apply",
      "would_apply",
      "would_apply",
    ]);
    expect(result.applied.map((entry) => entry.type)).toEqual([
      "write",
      "patch",
      "copy",
      "move",
      "delete",
    ]);

    expect(existsSync(join(fixture.root, "new.txt"))).toBe(false);
    expect(await readFile(join(fixture.root, "target.txt"), "utf8")).toBe("old");
    expect(await readFile(join(fixture.root, "source.txt"), "utf8")).toBe("copy me");
    expect(await readFile(join(fixture.root, "move.txt"), "utf8")).toBe("move me");
    expect(await readFile(join(fixture.root, "delete.txt"), "utf8")).toBe("delete me");
    expect(existsSync(join(fixture.dataDir, "changesets"))).toBe(false);
    expect(fixture.policy.created).toEqual([]);
    expect(fixture.policy.consumed).toEqual([]);
  });

  it("reports changes that would not change content as unchanged", async () => {
    const fixture = await makeFixture();
    await writeFile(join(fixture.root, "same.txt"), "same", "utf8");

    const result = await fixture.service.apply({
      workspaceId: "test",
      dryRun: true,
      changes: [
        {
          type: "patch",
          path: "same.txt",
          expectedHash: hashOf("same"),
          edits: [{ oldText: "same", newText: "same" }],
        },
      ],
    });

    expect(result.wouldChange).toBe(false);
    expect(result.applied[0]).toMatchObject({
      status: "unchanged",
      path: "same.txt",
    });
  });
});

describe("ChangeSetService apply", () => {
  it("applies write, patch, copy, move and delete with a journal", async () => {
    const fixture = await makeFixture();
    await writeFile(join(fixture.root, "target.txt"), "old", "utf8");
    await writeFile(join(fixture.root, "source.txt"), "copy me", "utf8");
    await writeFile(join(fixture.root, "copy-source.txt"), "copy me", "utf8");
    await writeFile(join(fixture.root, "move.txt"), "move me", "utf8");
    await writeFile(join(fixture.root, "delete.txt"), "delete me", "utf8");

    const result = await fixture.service.apply({
      workspaceId: "test",
      changes: [
        { type: "write", path: "new.txt", content: "new" },
        {
          type: "write",
          path: "target.txt",
          content: "written",
          expectedHash: hashOf("old"),
        },
        {
          type: "patch",
          path: "source.txt",
          expectedHash: hashOf("copy me"),
          edits: [{ oldText: "copy", newText: "patched" }],
        },
        { type: "copy", source: "copy-source.txt", destination: "copied.txt" },
        {
          type: "move",
          source: "move.txt",
          destination: "moved.txt",
          expectedHash: hashOf("move me"),
        },
        { type: "delete", path: "delete.txt", expectedHash: hashOf("delete me") },
      ],
    });

    expect(result.dryRun).toBe(false);
    expect(result.conflicts).toEqual([]);
    expect(result.applied.map((entry) => entry.status)).toEqual([
      "applied",
      "applied",
      "applied",
      "applied",
      "applied",
      "applied",
    ]);
    expect(result.wouldChange).toBe(true);

    expect(await readFile(join(fixture.root, "new.txt"), "utf8")).toBe("new");
    expect(await readFile(join(fixture.root, "target.txt"), "utf8")).toBe("written");
    expect(await readFile(join(fixture.root, "source.txt"), "utf8")).toBe("patched me");
    expect(await readFile(join(fixture.root, "copied.txt"), "utf8")).toBe("copy me");
    expect(await readFile(join(fixture.root, "moved.txt"), "utf8")).toBe("move me");
    expect(existsSync(join(fixture.root, "move.txt"))).toBe(false);
    expect(existsSync(join(fixture.root, "delete.txt"))).toBe(false);
    expect(
      await readFile(join(fixture.dataDir, "trash", result.transactionId, "delete.txt"), "utf8"),
    ).toBe("delete me");

    const journal = await readJournal(fixture, result.transactionId);
    expect(journal.status).toBe("completed");
    expect(journal.txnId).toBe(result.transactionId);
    expect(journal.steps).toHaveLength(6);
    expect(journal.steps.every((step) => step.status === "applied")).toBe(true);
    expect(journal.steps.map((step) => step.type)).toEqual([
      "write",
      "write",
      "patch",
      "copy",
      "move",
      "delete",
    ]);

    const serializedResult = JSON.stringify(result);
    const serializedJournal = JSON.stringify(journal);
    expect(serializedResult).not.toContain(fixture.root);
    expect(serializedResult).not.toContain(fixture.dataDir);
    expect(serializedJournal).not.toContain(fixture.root);
    expect(serializedJournal).not.toContain(fixture.dataDir);

    const rootEntries = await readdir(fixture.root);
    expect(rootEntries.some((entry) => entry.startsWith(".agent-bridge-"))).toBe(false);
    const transactionEntries = await readdir(
      join(fixture.dataDir, "changesets", result.transactionId),
    );
    expect(transactionEntries).toEqual(["journal.json"]);
  });

  it("does not overwrite by default and reports expected-hash conflicts", async () => {
    const fixture = await makeFixture();
    await writeFile(join(fixture.root, "target.txt"), "original", "utf8");
    await writeFile(join(fixture.root, "source.txt"), "source", "utf8");
    await writeFile(join(fixture.root, "destination.txt"), "destination", "utf8");

    const result = await fixture.service.apply({
      workspaceId: "test",
      dryRun: true,
      changes: [
        { type: "write", path: "target.txt", content: "next" },
        {
          type: "write",
          path: "target.txt",
          content: "next",
          expectedHash: "0".repeat(64),
        },
        {
          type: "copy",
          source: "source.txt",
          destination: "destination.txt",
        },
        {
          type: "move",
          source: "source.txt",
          destination: "destination.txt",
          expectedHash: hashOf("source"),
        },
      ],
    });

    const codes = result.conflicts.map((conflict) => conflict.code);
    expect(codes).toContain("HASH_REQUIRED");
    expect(codes).toContain("HASH_MISMATCH");
    expect(codes).toContain("DESTINATION_EXISTS");
    expect(result.wouldChange).toBe(false);
    expect(await readFile(join(fixture.root, "target.txt"), "utf8")).toBe("original");
    expect(await readFile(join(fixture.root, "destination.txt"), "utf8")).toBe("destination");

    const error = await expectChangeSetError(
      fixture.service.apply({
        workspaceId: "test",
        changes: [{ type: "copy", source: "source.txt", destination: "destination.txt" }],
      }),
      "CHANGESET_CONFLICT",
    );
    expect(error.details.conflicts?.length).toBeGreaterThan(0);
    expect(await readFile(join(fixture.root, "destination.txt"), "utf8")).toBe("destination");
  });

  it("overwrites copy and move destinations only with the exact expected hash", async () => {
    const fixture = await makeFixture();
    await writeFile(join(fixture.root, "copy-source.bin"), Buffer.from([0x01, 0x00, 0x02]));
    await writeFile(join(fixture.root, "copy-destination.bin"), "old destination", "utf8");
    await writeFile(join(fixture.root, "move-source.txt"), "new destination", "utf8");
    await writeFile(join(fixture.root, "move-destination.txt"), "old destination", "utf8");

    const wrongHash = await fixture.service.apply({
      workspaceId: "test",
      dryRun: true,
      changes: [
        {
          type: "copy",
          source: "copy-source.bin",
          destination: "copy-destination.bin",
          overwrite: true,
          expectedHash: "0".repeat(64),
        },
      ],
    });
    expect(wrongHash.conflicts.map((conflict) => conflict.code)).toContain("HASH_MISMATCH");

    const result = await fixture.service.apply({
      workspaceId: "test",
      changes: [
        {
          type: "copy",
          source: "copy-source.bin",
          destination: "copy-destination.bin",
          overwrite: true,
          expectedHash: hashOf("old destination"),
        },
        {
          type: "move",
          source: "move-source.txt",
          destination: "move-destination.txt",
          expectedHash: hashOf("new destination"),
          overwrite: true,
          destinationExpectedHash: hashOf("old destination"),
        },
      ],
    });

    expect(result.applied.map((entry) => entry.status)).toEqual(["applied", "applied"]);
    expect(await readFile(join(fixture.root, "copy-destination.bin"))).toEqual(
      Buffer.from([0x01, 0x00, 0x02]),
    );
    expect(await readFile(join(fixture.root, "move-destination.txt"), "utf8")).toBe(
      "new destination",
    );
    expect(existsSync(join(fixture.root, "move-source.txt"))).toBe(false);
  });

  it("rejects traversal, blocked paths and symlink components in dry runs", async () => {
    const fixture = await makeFixture();
    await mkdir(join(fixture.parent, "outside"), { recursive: true });
    await directoryLink(join(fixture.parent, "outside"), join(fixture.root, "linked"));

    const result = await fixture.service.apply({
      workspaceId: "test",
      dryRun: true,
      changes: [
        { type: "write", path: "../escape.txt", content: "escape" },
        { type: "write", path: ".env", content: "secret" },
        { type: "write", path: "linked/file.txt", content: "linked" },
      ],
    });

    expect(result.conflicts.map((conflict) => conflict.code)).toEqual(
      expect.arrayContaining(["PATH_OUTSIDE_WORKSPACE", "PATH_BLOCKED", "SYMLINK_NOT_ALLOWED"]),
    );
    expect(result.wouldChange).toBe(false);
    expect(existsSync(join(fixture.parent, "escape.txt"))).toBe(false);
    expect(JSON.stringify(result)).not.toContain(fixture.root);
  });

  it("rejects too many changes and duplicate or conflicting paths", async () => {
    const fixture = await makeFixture();
    const tooMany = Array.from({ length: 51 }, (_, index) => ({
      type: "write" as const,
      path: `file-${index}.txt`,
      content: "content",
    }));

    const tooManyError = await expectChangeSetError(
      fixture.service.apply({ workspaceId: "test", changes: tooMany, dryRun: true }),
      "TOO_MANY_CHANGES",
    );
    expect(tooManyError.details.limit).toBe(50);

    const duplicate = await fixture.service.apply({
      workspaceId: "test",
      dryRun: true,
      changes: [
        { type: "write", path: "same.txt", content: "one" },
        { type: "write", path: "same.txt", content: "two" },
      ],
    });
    expect(duplicate.conflicts.some((conflict) => conflict.code === "CONFLICTING_TARGET")).toBe(
      true,
    );

    await writeFile(join(fixture.root, "same-target.txt"), "content", "utf8");
    const sameTarget = await fixture.service.apply({
      workspaceId: "test",
      dryRun: true,
      changes: [
        {
          type: "write",
          path: "same-target.txt",
          content: "next",
          expectedHash: hashOf("content"),
        },
        {
          type: "move",
          source: "same-target.txt",
          destination: "same-target.txt",
          expectedHash: hashOf("content"),
        },
      ],
    });
    expect(sameTarget.conflicts.some((conflict) => conflict.code === "SAME_PATH")).toBe(true);
  });

  it("rejects a change set above security.maxBatchBytes", async () => {
    const fixture = await makeFixture({ security: { maxBatchBytes: 1_024 } });

    const result = await fixture.service.apply({
      workspaceId: "test",
      dryRun: true,
      changes: [{ type: "write", path: "large.txt", content: "x".repeat(2_000) }],
    });

    expect(result.conflicts.map((conflict) => conflict.code)).toContain("CHANGESET_TOO_LARGE");
    expect(result.wouldChange).toBe(false);
    expect(existsSync(join(fixture.root, "large.txt"))).toBe(false);
  });

  it("uses security.maxBatchChanges when configured", async () => {
    const fixture = await makeFixture({ security: { maxBatchChanges: 2 } });
    const error = await expectChangeSetError(
      fixture.service.apply({
        workspaceId: "test",
        dryRun: true,
        changes: [
          { type: "write", path: "a.txt", content: "a" },
          { type: "write", path: "b.txt", content: "b" },
          { type: "write", path: "c.txt", content: "c" },
        ],
      }),
      "TOO_MANY_CHANGES",
    );
    expect(error.details.limit).toBe(2);
  });
});

describe("ChangeSetService approval", () => {
  it("creates an approval before any journal or file change", async () => {
    const fixture = await makeFixture();
    await writeFile(join(fixture.root, "delete.txt"), "delete me", "utf8");
    fixture.policy.decisionFor = () => "approval";

    const changes: Change[] = [
      { type: "delete", path: "delete.txt", expectedHash: hashOf("delete me") },
    ];

    const dryRun = await fixture.service.apply({
      workspaceId: "test",
      changes,
      dryRun: true,
    });
    expect(dryRun.approvalRequired).toBe(true);
    expect(dryRun.wouldChange).toBe(true);
    expect(fixture.policy.created).toEqual([]);

    const error = await expectChangeSetError(
      fixture.service.apply({ workspaceId: "test", changes }),
      "APPROVAL_REQUIRED",
    );
    expect(error.details.approvalId).toBe("ap_test");
    expect(error.details.paramsHash).toBe(dryRun.paramsHash);
    expect(fixture.policy.created).toHaveLength(1);
    expect(fixture.policy.created[0]).toMatchObject({
      workspaceId: "test",
      operation: "fs.changeset",
      target: "delete.txt",
      paramsHash: dryRun.paramsHash,
    });
    expect(await readFile(join(fixture.root, "delete.txt"), "utf8")).toBe("delete me");
    expect(existsSync(join(fixture.dataDir, "changesets"))).toBe(false);
    expect(fixture.policy.consumed).toEqual([]);
  });

  it("applies an approved change set after consuming the exact paramsHash", async () => {
    const fixture = await makeFixture();
    await writeFile(join(fixture.root, "delete.txt"), "delete me", "utf8");
    fixture.policy.decisionFor = () => "approval";

    const changes: Change[] = [
      { type: "delete", path: "delete.txt", expectedHash: hashOf("delete me") },
    ];

    const dryRun = await fixture.service.apply({
      workspaceId: "test",
      changes,
      dryRun: true,
    });
    const result = await fixture.service.apply({
      workspaceId: "test",
      changes,
      approvalId: "ap_test",
    });

    expect(fixture.policy.consumed).toEqual([
      { approvalId: "ap_test", paramsHash: dryRun.paramsHash },
    ]);
    expect(result.approvalRequired).toBe(true);
    expect(result.applied).toHaveLength(1);
    expect(existsSync(join(fixture.root, "delete.txt"))).toBe(false);
    expect(
      await readFile(join(fixture.dataDir, "trash", result.transactionId, "delete.txt"), "utf8"),
    ).toBe("delete me");
  });

  it("denies operations without writing", async () => {
    const fixture = await makeFixture();
    await writeFile(join(fixture.root, "denied.txt"), "original", "utf8");
    fixture.policy.decisionFor = () => "deny";

    const result = await fixture.service.apply({
      workspaceId: "test",
      dryRun: true,
      changes: [
        {
          type: "write",
          path: "denied.txt",
          content: "next",
          expectedHash: hashOf("original"),
        },
      ],
    });
    expect(result.conflicts.map((conflict) => conflict.code)).toContain("POLICY_DENIED");
    expect(result.wouldChange).toBe(false);

    await expectChangeSetError(
      fixture.service.apply({
        workspaceId: "test",
        changes: [
          {
            type: "write",
            path: "denied.txt",
            content: "next",
            expectedHash: hashOf("original"),
          },
        ],
      }),
      "POLICY_DENIED",
    );
    expect(await readFile(join(fixture.root, "denied.txt"), "utf8")).toBe("original");
  });
});

describe("ChangeSetService rollback and recovery", () => {
  it("rolls back applied files when a later step fails", async () => {
    const fixture = await makeFixture({ failAfter: 2 });
    await writeFile(join(fixture.root, "target.txt"), "original", "utf8");

    const error = await expectChangeSetError(
      fixture.service.apply({
        workspaceId: "test",
        changes: [
          {
            type: "write",
            path: "target.txt",
            content: "replacement",
            expectedHash: hashOf("original"),
          },
          { type: "write", path: "created.txt", content: "created" },
        ],
      }),
      "CHANGESET_FAILED",
    );

    const transactionId = error.details.transactionId;
    expect(typeof transactionId).toBe("string");
    if (typeof transactionId !== "string") throw new Error("Missing transaction id.");

    expect(await readFile(join(fixture.root, "target.txt"), "utf8")).toBe("original");
    expect(existsSync(join(fixture.root, "created.txt"))).toBe(false);

    const journal = await readJournal(fixture, transactionId);
    expect(journal.status).toBe("rolled_back");
    expect(journal.steps.map((step) => step.status)).toEqual(["rolled_back", "rolled_back"]);
    expect(JSON.stringify(journal)).not.toContain(fixture.root);
    expect(JSON.stringify(error)).not.toContain(fixture.root);
  });

  it("moves deleted files back from trash during rollback", async () => {
    const fixture = await makeFixture({ failAfter: 1 });
    await writeFile(join(fixture.root, "delete.txt"), "delete me", "utf8");

    const error = await expectChangeSetError(
      fixture.service.apply({
        workspaceId: "test",
        changes: [{ type: "delete", path: "delete.txt", expectedHash: hashOf("delete me") }],
      }),
      "CHANGESET_FAILED",
    );

    expect(await readFile(join(fixture.root, "delete.txt"), "utf8")).toBe("delete me");
    const transactionId = error.details.transactionId;
    if (typeof transactionId !== "string") throw new Error("Missing transaction id.");
    expect(existsSync(join(fixture.dataDir, "trash", transactionId, "delete.txt"))).toBe(false);
  });

  it("rolls back copy and move steps in reverse order", async () => {
    const fixture = await makeFixture({ failAfter: 3 });
    await writeFile(join(fixture.root, "copy-source.txt"), "copy source", "utf8");
    await writeFile(join(fixture.root, "move-source.txt"), "move source", "utf8");
    await writeFile(join(fixture.root, "target.txt"), "original", "utf8");

    await expectChangeSetError(
      fixture.service.apply({
        workspaceId: "test",
        changes: [
          { type: "copy", source: "copy-source.txt", destination: "copied.txt" },
          {
            type: "move",
            source: "move-source.txt",
            destination: "moved.txt",
            expectedHash: hashOf("move source"),
          },
          {
            type: "write",
            path: "target.txt",
            content: "replacement",
            expectedHash: hashOf("original"),
          },
        ],
      }),
      "CHANGESET_FAILED",
    );

    expect(existsSync(join(fixture.root, "copied.txt"))).toBe(false);
    expect(existsSync(join(fixture.root, "moved.txt"))).toBe(false);
    expect(await readFile(join(fixture.root, "move-source.txt"), "utf8")).toBe("move source");
    expect(await readFile(join(fixture.root, "target.txt"), "utf8")).toBe("original");
    expect(await readFile(join(fixture.root, "copy-source.txt"), "utf8")).toBe("copy source");
  });

  it("recovers an incomplete journal, restores backups and removes created files", async () => {
    const fixture = await makeFixture();
    const transactionId = `cs_${randomUUID()}`;
    const txnDir = changeSetDirectory(fixture.dataDir, transactionId);
    const original = "original";
    const modified = "modified";
    const created = "created";

    await writeFile(join(fixture.root, "recover.txt"), modified, "utf8");
    await writeFile(join(fixture.root, "created.txt"), created, "utf8");
    await mkdir(join(txnDir, "backups"), { recursive: true });
    await writeFile(join(txnDir, "backups", "0-target"), original, "utf8");

    const timestamp = Date.now();
    const journal: ChangeJournal = {
      version: 1,
      txnId: transactionId,
      workspaceId: "test",
      status: "applying",
      paramsHash: hashOf("params"),
      createdAt: timestamp,
      updatedAt: timestamp,
      steps: [
        {
          index: 0,
          type: "write",
          status: "applied",
          path: "recover.txt",
          hadOriginal: true,
          beforeHash: hashOf(original),
          afterHash: hashOf(modified),
          backupPath: "backups/0-target",
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        {
          index: 1,
          type: "write",
          status: "applied",
          path: "created.txt",
          hadOriginal: false,
          afterHash: hashOf(created),
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
    };
    await writeChangeJournal(txnDir, journal);

    const recovery = await fixture.service.recoverPendingChangesets();

    expect(recovery.recovered).toEqual([transactionId]);
    expect(recovery.failed).toEqual([]);
    expect(await readFile(join(fixture.root, "recover.txt"), "utf8")).toBe(original);
    expect(existsSync(join(fixture.root, "created.txt"))).toBe(false);

    const recoveredJournal = await readJournal(fixture, transactionId);
    expect(recoveredJournal.status).toBe("rolled_back");
    expect(recoveredJournal.steps.map((step) => step.status)).toEqual([
      "rolled_back",
      "rolled_back",
    ]);
    expect(existsSync(join(txnDir, "backups"))).toBe(false);
    expect(JSON.stringify(recovery)).not.toContain(fixture.root);
    expect(JSON.stringify(recovery)).not.toContain(fixture.dataDir);
  });

  it("cleans completed transaction temp files and reports corrupt journals", async () => {
    const fixture = await makeFixture();
    const completedId = `cs_${randomUUID()}`;
    const completedDir = changeSetDirectory(fixture.dataDir, completedId);
    await mkdir(join(completedDir, "backups"), { recursive: true });
    await writeFile(join(completedDir, "backups", "0-target"), "backup", "utf8");

    const timestamp = Date.now();
    await writeChangeJournal(completedDir, {
      version: 1,
      txnId: completedId,
      workspaceId: "test",
      status: "completed",
      paramsHash: hashOf("params"),
      createdAt: timestamp,
      updatedAt: timestamp,
      steps: [
        {
          index: 0,
          type: "write",
          status: "applied",
          path: "done.txt",
          hadOriginal: true,
          backupPath: "backups/0-target",
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
    });

    const corruptId = `cs_${randomUUID()}`;
    const corruptDir = changeSetDirectory(fixture.dataDir, corruptId);
    await mkdir(corruptDir, { recursive: true });
    await writeFile(join(corruptDir, "journal.json"), "{not-json", "utf8");

    const recovery = await fixture.service.recoverPendingChangesets();

    expect(recovery.cleaned).toEqual([completedId]);
    expect(recovery.failed.map((entry) => entry.transactionId)).toEqual([corruptId]);
    expect(existsSync(join(completedDir, "backups", "0-target"))).toBe(false);
    expect(existsSync(join(completedDir, "journal.json"))).toBe(true);
    expect(JSON.stringify(recovery)).not.toContain(fixture.root);
  });

  it("leaves files and reports when recovery cannot validate a journal", async () => {
    const fixture = await makeFixture();
    const transactionId = `cs_${randomUUID()}`;
    const txnDir = changeSetDirectory(fixture.dataDir, transactionId);
    await mkdir(txnDir, { recursive: true });
    await writeFile(join(txnDir, "journal.json"), JSON.stringify({ version: 1 }), "utf8");
    await writeFile(join(fixture.root, "untouched.txt"), "untouched", "utf8");

    const recovery = await fixture.service.recoverPendingChangesets();

    expect(recovery.failed.map((entry) => entry.transactionId)).toEqual([transactionId]);
    expect(await readFile(join(fixture.root, "untouched.txt"), "utf8")).toBe("untouched");

    const entries = await readdir(txnDir);
    expect(entries).toContain("journal.json");
  });
});
