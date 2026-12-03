import { existsSync } from "node:fs";
import { Command } from "commander";
import {
  ApprovalService,
  type ApprovalStatus,
  formatApprovalDetail,
  formatApprovalList,
} from "../../approval/index.js";
import {
  configPath,
  createDefaultConfig,
  loadConfigFile,
  resolveConfigHome,
} from "../../config/index.js";
import { BridgeError } from "../../shared/errors.js";

const APPROVAL_STATUSES: readonly ApprovalStatus[] = [
  "pending",
  "approved",
  "denied",
  "expired",
  "used",
];

function isApprovalStatus(value: string): value is ApprovalStatus {
  return (APPROVAL_STATUSES as readonly string[]).includes(value);
}

function parseStatus(value: string): ApprovalStatus {
  const normalized = value.trim().toLowerCase();
  if (!isApprovalStatus(normalized)) {
    throw new BridgeError(
      `Unknown approval status "${value}". Use one of: ${APPROVAL_STATUSES.join(", ")}.`,
      { code: "INVALID_ARGUMENT" },
    );
  }
  return normalized;
}

/**
 * Uses the same data directory as the Bridge. A missing config falls back to
 * defaults so local approvals remain inspectable before `init` is rerun.
 */
function createService(): ApprovalService {
  const context = { env: process.env };
  const config = existsSync(configPath(context)) ? loadConfigFile(context) : createDefaultConfig();

  return new ApprovalService({
    dataDir: resolveConfigHome(context),
    ttlSeconds: config.approvals.ttlSeconds,
  });
}

function createListCommand(): Command {
  return new Command("list")
    .description("List local approval requests")
    .option("--status <status>", "filter: pending, approved, denied, expired, used")
    .action(async (options: { status?: string }) => {
      const service = createService();
      const status = options.status === undefined ? undefined : parseStatus(options.status);
      const requests = await service.list(status);
      process.stdout.write(formatApprovalList(requests));
    });
}

function createShowCommand(): Command {
  return new Command("show")
    .description("Show one approval request")
    .argument("<id>", "approval id (apr_<uuid>)")
    .action(async (id: string) => {
      const service = createService();
      const request = await service.get(id.trim());
      process.stdout.write(formatApprovalDetail(request));
    });
}

function createApproveCommand(): Command {
  return new Command("approve")
    .description("Approve a pending request once")
    .argument("<id>", "approval id (apr_<uuid>)")
    .action(async (id: string) => {
      const service = createService();
      const request = await service.approve(id.trim());
      process.stdout.write(formatApprovalDetail(request));
    });
}

function createDenyCommand(): Command {
  return new Command("deny")
    .description("Deny a request")
    .argument("<id>", "approval id (apr_<uuid>)")
    .action(async (id: string) => {
      const service = createService();
      const request = await service.deny(id.trim());
      process.stdout.write(formatApprovalDetail(request));
    });
}

export function createApprovalsCommand(): Command {
  const command = new Command("approvals")
    .description("Inspect and resolve local approval requests")
    .showHelpAfterError();

  command.addCommand(createListCommand());
  command.addCommand(createShowCommand());
  command.addCommand(createApproveCommand());
  command.addCommand(createDenyCommand());

  return command;
}
