import type { ApprovalRequest } from "./types.js";

function truncate(value: string, width: number): string {
  if (value.length <= width) return value;
  if (width <= 3) return value.slice(0, width);
  return `${value.slice(0, width - 3)}...`;
}

function row(values: readonly string[], widths: readonly number[]): string {
  return values.map((value, index) => value.padEnd(widths[index] ?? 0)).join("  ");
}

/** Local CLI table. Targets are validated as workspace-relative/safe strings. */
export function formatApprovalList(requests: readonly ApprovalRequest[]): string {
  if (requests.length === 0) return "No approval requests.\n";

  const widths = [40, 8, 16, 20, 32, 32, 24];
  const lines = [
    row(["ID", "STATUS", "WORKSPACE", "OPERATION", "TARGET", "RISK", "EXPIRES"], widths),
  ];

  for (const request of requests) {
    lines.push(
      row(
        [
          request.approvalId,
          request.status,
          request.workspaceId,
          truncate(request.operation, widths[3] ?? 20),
          truncate(request.target, widths[4] ?? 32),
          truncate(request.riskSummary, widths[5] ?? 32),
          request.expiresAt,
        ],
        widths,
      ),
    );
  }

  return `${lines.join("\n")}\n`;
}

export function formatApprovalDetail(request: ApprovalRequest): string {
  const lines = [
    `approval:   ${request.approvalId}`,
    `status:     ${request.status}`,
    `workspace:  ${request.workspaceId}`,
    `operation:  ${request.operation}`,
    `target:     ${request.target}`,
    `params:     ${request.paramsHash}`,
    `risk:       ${request.riskSummary}`,
    `created:    ${request.createdAt}`,
    `expires:    ${request.expiresAt}`,
  ];

  if (request.requestedBy !== undefined) lines.push(`requested:  ${request.requestedBy}`);
  if (request.taskId !== undefined) lines.push(`task:       ${request.taskId}`);
  if (request.resolvedAt !== undefined) lines.push(`resolved:   ${request.resolvedAt}`);
  if (request.usedAt !== undefined) lines.push(`used:       ${request.usedAt}`);

  return `${lines.join("\n")}\n`;
}
