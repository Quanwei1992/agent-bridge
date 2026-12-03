import { describe, expect, it } from "vitest";
import {
  type ApprovalRequest,
  formatApprovalDetail,
  formatApprovalList,
} from "../../src/approval/index.js";
import { createApprovalsCommand } from "../../src/cli/commands/approvals.js";
import { createProgram } from "../../src/cli/index.js";

const REQUEST: ApprovalRequest = {
  approvalId: "apr_00000000-0000-4000-8000-000000000000",
  workspaceId: "demo",
  operation: "filesystem.write",
  target: "src/index.ts",
  paramsHash: "a".repeat(64),
  riskSummary: "Overwrite one tracked source file.",
  createdAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-01-01T00:05:00.000Z",
  status: "pending",
  requestedBy: "agent:opencode",
  taskId: "task_00000000-0000-4000-8000-000000000000",
};

describe("approvals CLI", () => {
  it("registers list, show, approve and deny subcommands", () => {
    const command = createApprovalsCommand();
    expect(command.name()).toBe("approvals");
    expect(command.commands.map((child) => child.name()).sort()).toEqual([
      "approve",
      "deny",
      "list",
      "show",
    ]);
  });

  it("is registered on the root CLI program", () => {
    expect(createProgram().commands.map((command) => command.name())).toContain("approvals");
  });

  it("formats an empty list", () => {
    expect(formatApprovalList([])).toBe("No approval requests.\n");
  });

  it("formats list rows without absolute paths", () => {
    const text = formatApprovalList([REQUEST]);
    expect(text).toContain(REQUEST.approvalId);
    expect(text).toContain("pending");
    expect(text).toContain("demo");
    expect(text).toContain("filesystem.write");
    expect(text).toContain("src/index.ts");
    expect(text).not.toContain("C:\\");
  });

  it("formats detail fields", () => {
    const text = formatApprovalDetail(REQUEST);
    expect(text).toContain(`approval:   ${REQUEST.approvalId}`);
    expect(text).toContain(`workspace:  ${REQUEST.workspaceId}`);
    expect(text).toContain(`operation:  ${REQUEST.operation}`);
    expect(text).toContain(`target:     ${REQUEST.target}`);
    expect(text).toContain(`params:     ${REQUEST.paramsHash}`);
    expect(text).toContain(`risk:       ${REQUEST.riskSummary}`);
    expect(text).toContain("requested:  agent:opencode");
    expect(text).toContain("task:       task_00000000-0000-4000-8000-000000000000");
  });
});
