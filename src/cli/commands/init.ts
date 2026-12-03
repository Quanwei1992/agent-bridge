import { Command } from "commander";
import { initConfig } from "../../config/index.js";

export function createInitCommand(): Command {
  return new Command("init")
    .description("Create the Agent Bridge config file")
    .option("--force", "overwrite an existing config file")
    .action((options: { force?: boolean }) => {
      const result = initConfig({ env: process.env }, { force: options.force === true });

      process.stdout.write(`Created config at ${result.path}\n`);
      process.stdout.write("\nNext steps:\n");
      process.stdout.write("  1. Run: agent-bridge setup\n");
      process.stdout.write("  2. Run: agent-bridge start\n");
      process.stdout.write("  3. Or start local-only with: agent-bridge start --local\n");
    });
}
