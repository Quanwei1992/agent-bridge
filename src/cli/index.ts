import { Command, CommanderError } from "commander";
import { errorMessage } from "../shared/errors.js";
import { VERSION } from "../shared/version.js";
import { createApprovalsCommand } from "./commands/approvals.js";
import { createDoctorCommand } from "./commands/doctor.js";
import { createInitCommand } from "./commands/init.js";
import { createSetupCommand } from "./commands/setup.js";
import { createStartCommand } from "./commands/start.js";
import { createStatusCommand } from "./commands/status.js";
import { createTunnelCommand } from "./commands/tunnel.js";
import { createWorkspaceCommand } from "./commands/workspace.js";

export function createProgram(): Command {
  const program = new Command();

  program
    .name("agent-bridge")
    .description("Local-first MCP bridge for agent tools")
    .version(VERSION, "-v, --version")
    .showHelpAfterError()
    .exitOverride();

  program.addCommand(createInitCommand());
  program.addCommand(createSetupCommand());
  program.addCommand(createStartCommand());
  program.addCommand(createStatusCommand());
  program.addCommand(createDoctorCommand());
  program.addCommand(createTunnelCommand());
  program.addCommand(createWorkspaceCommand());
  program.addCommand(createApprovalsCommand());

  return program;
}

export async function runCli(argv: readonly string[]): Promise<void> {
  try {
    await createProgram().parseAsync([...argv]);
  } catch (error) {
    if (error instanceof CommanderError) {
      // Commander has already written help or usage error text.
      process.exitCode = error.exitCode;
      return;
    }

    process.stderr.write(`agent-bridge: ${errorMessage(error)}\n`);
    process.exitCode =
      typeof error === "object" && error !== null && "exitCode" in error
        ? Number((error as { exitCode: unknown }).exitCode) || 1
        : 1;
  }
}
