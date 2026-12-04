import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalService } from "../../src/approval/service.js";
import { parseConfig } from "../../src/config/schema.js";
import { WorkspaceManager } from "../../src/core/workspace/index.js";
import { FileChangeSetPolicy } from "../../src/services/filesystem/change-set-policy.js";
import type { BridgeError } from "../../src/shared/errors.js";
import { workspacePermissions } from "../helpers/permissions.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

describe("FileChangeSetPolicy", () => {
  it("maps v6 file permissions and refuses approvals when disabled", async () => {
    const root = await makeTempDirectory("agent-bridge-phase1-policy-");
    tempDirectories.push(root);
    await mkdir(join(root, "workspace"));
    await writeFile(join(root, "workspace", "a.txt"), "alpha\n", "utf8");
    const dataDir = join(root, "data");

    const config = parseConfig({
      version: 6,
      workspaces: [
        {
          id: "policy",
          path: join(root, "workspace"),
          permissions: workspacePermissions({
            filesystem: { write: "allow", move: "approval" },
          }),
        },
      ],
    });
    const workspaceManager = new WorkspaceManager(config);
    const approvals = new ApprovalService({ dataDir });
    const policy = new FileChangeSetPolicy({
      workspaceManager,
      approvals,
      approvalsEnabled: false,
    });

    await expect(policy.decide("policy", "write", "a.txt")).resolves.toBe("allow");
    await expect(policy.decide("policy", "move", "a.txt")).resolves.toBe("approval");

    await expect(
      policy.createApproval({
        workspaceId: "policy",
        operation: "fs.changeset",
        target: "a.txt",
        paramsHash: "a".repeat(64),
        riskSummary: "Move one file.",
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_DISABLED" } satisfies Partial<BridgeError>);
    await expect(
      policy.consumeApproval(`apr_${"0".repeat(36)}`, "a".repeat(64)),
    ).rejects.toMatchObject({
      code: "APPROVAL_DISABLED",
    });
  });
});
