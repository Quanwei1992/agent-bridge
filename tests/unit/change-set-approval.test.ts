import { mkdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalService } from "../../src/approval/service.js";
import { parseConfig } from "../../src/config/schema.js";
import { WorkspaceManager } from "../../src/core/workspace/index.js";
import { ChangeSetService } from "../../src/services/filesystem/change-set.js";
import { FileChangeSetPolicy } from "../../src/services/filesystem/change-set-policy.js";
import { FileService } from "../../src/services/filesystem/file-service.js";
import { BridgeError } from "../../src/shared/errors.js";
import { workspacePermissions } from "../helpers/permissions.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

describe("ChangeSet write approval", () => {
  it("uses one ChangeSet approval without double-consuming nested file writes", async () => {
    const root = await makeTempDirectory("agent-bridge-phase1-changeset-approval-");
    tempDirectories.push(root);
    await mkdir(join(root, "workspace"));
    const dataDir = join(root, "data");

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
    const approvals = new ApprovalService({ dataDir });
    const fileService = new FileService({
      workspaceManager,
      security: config.security,
      approvals,
      approvalsEnabled: true,
    });
    const service = new ChangeSetService({
      workspaceManager,
      fileService,
      security: config.security,
      dataDir,
      policy: new FileChangeSetPolicy({
        workspaceManager,
        approvals,
        approvalsEnabled: true,
      }),
    });

    const input = {
      workspaceId: "approval",
      changes: [{ type: "write" as const, path: "created.txt", content: "created\n" }],
    };

    const required = await service.apply(input).catch((error: unknown) => error);
    expect(required).toBeInstanceOf(BridgeError);
    if (!(required instanceof BridgeError)) throw new Error("expected approval error");
    expect(required.code).toBe("APPROVAL_REQUIRED");
    const approvalId = required.details?.approvalId;
    expect(typeof approvalId).toBe("string");
    if (typeof approvalId !== "string") throw new Error("missing approval id");

    await approvals.approve(approvalId);
    const applied = await service.apply({ ...input, approvalId });
    expect(applied.applied[0]?.status).toBe("applied");
    expect(await readFile(join(root, "workspace", "created.txt"), "utf8")).toBe("created\n");

    // Remove the created file so the same change set passes preflight again;
    // the one-shot approval must still refuse a second application.
    await unlink(join(root, "workspace", "created.txt"));
    const reused = await service.apply({ ...input, approvalId }).catch((error: unknown) => error);
    expect(reused).toBeInstanceOf(BridgeError);
    if (!(reused instanceof BridgeError)) throw new Error("expected approval reuse error");
    expect(reused.code).toBe("APPROVAL_ALREADY_USED");
  });
});
