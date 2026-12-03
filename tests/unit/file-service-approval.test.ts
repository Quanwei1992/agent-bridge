import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalService } from "../../src/approval/service.js";
import { parseConfig } from "../../src/config/schema.js";
import { WorkspaceManager } from "../../src/core/workspace/index.js";
import { FileService } from "../../src/services/filesystem/file-service.js";
import { BridgeError } from "../../src/shared/errors.js";
import { workspacePermissions } from "../helpers/permissions.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

describe("FileService direct write approvals", () => {
  it("requires a one-shot approval for write and patch", async () => {
    const root = await makeTempDirectory("agent-bridge-phase1-file-approval-");
    tempDirectories.push(root);
    await mkdir(join(root, "workspace"));
    await mkdir(join(root, "data"));

    const config = parseConfig({
      version: 5,
      workspaces: [
        {
          id: "approval",
          path: join(root, "workspace"),
          permissions: workspacePermissions({ filesystem: { write: "approval" } }),
        },
      ],
    });
    const workspaceManager = new WorkspaceManager(config);
    const approvals = new ApprovalService({ dataDir: join(root, "data") });
    const service = new FileService({
      workspaceManager,
      security: config.security,
      approvals,
      approvalsEnabled: true,
    });

    const original = "one\n";
    const required = await service
      .write("approval", { path: "created.txt", content: original })
      .catch((error: unknown) => error);
    expect(required).toBeInstanceOf(BridgeError);
    if (!(required instanceof BridgeError)) throw new Error("expected approval error");
    expect(required.code).toBe("APPROVAL_REQUIRED");
    const writeApprovalId = required.details?.approvalId;
    expect(typeof writeApprovalId).toBe("string");
    await expect(readFile(join(root, "workspace", "created.txt"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });

    await approvals.approve(String(writeApprovalId));
    const written = await service.write("approval", {
      path: "created.txt",
      content: original,
      approvalId: String(writeApprovalId),
    });
    expect(written.created).toBe(true);
    expect(await readFile(join(root, "workspace", "created.txt"), "utf8")).toBe(original);

    const expectedHash = createHash("sha256").update(original).digest("hex");
    const patchRequired = await service
      .patch("approval", {
        path: "created.txt",
        expectedHash,
        edits: [{ oldText: "one", newText: "two" }],
      })
      .catch((error: unknown) => error);
    expect(patchRequired).toBeInstanceOf(BridgeError);
    if (!(patchRequired instanceof BridgeError)) throw new Error("expected approval error");
    expect(patchRequired.code).toBe("APPROVAL_REQUIRED");
    const patchApprovalId = patchRequired.details?.approvalId;
    expect(typeof patchApprovalId).toBe("string");

    await approvals.approve(String(patchApprovalId));
    const patched = await service.patch("approval", {
      path: "created.txt",
      expectedHash,
      edits: [{ oldText: "one", newText: "two" }],
      approvalId: String(patchApprovalId),
    });
    expect(patched.changed).toBe(true);
    expect(await readFile(join(root, "workspace", "created.txt"), "utf8")).toBe("two\n");
  });
});
