import { Command } from "commander";
import { loadConfigFile, saveConfig } from "../../config/index.js";
import { ConfigError } from "../../shared/errors.js";
import { installTunnel } from "../../tunnel/install.js";

interface TunnelInstallOptions {
  readonly release?: string;
  readonly force?: boolean;
}

export function createTunnelCommand(): Command {
  const command = new Command("tunnel").description("Manage the Secure MCP Tunnel client");

  command.addCommand(
    new Command("install")
      .description("Download and verify the official tunnel-client into the local bin directory")
      .option("--release <tag>", "release tag, defaults to the latest GitHub release")
      .option("--force", "download again even if the installed version matches")
      .action(async (options: TunnelInstallOptions) => {
        const result = await installTunnel({
          ...(options.release === undefined ? {} : { version: options.release }),
          force: options.force === true,
        });

        process.stdout.write(
          `${result.downloaded ? "Installed" : "Already installed"} tunnel-client ${result.version}\n`,
        );
        process.stdout.write(`  path: ${result.path}\n`);
        if (result.cloudflaredPath !== undefined) {
          process.stdout.write(`  cloudflared: ${result.cloudflaredPath}\n`);
        }
        if (result.sha256.length > 0) {
          process.stdout.write(`  sha256: ${result.sha256}\n`);
        }

        try {
          const config = loadConfigFile({ env: process.env });
          const next = {
            ...config,
            tunnel: { ...config.tunnel, command: result.path },
          };
          const configFile = saveConfig(next, { env: process.env });
          process.stdout.write(`  config: ${configFile}\n`);
        } catch (error) {
          if (error instanceof ConfigError && error.message.includes("Config not found")) {
            process.stdout.write("\nNext: agb setup\n");
            return;
          }
          throw error;
        }

        process.stdout.write("\nNext: agb start\n");
      }),
  );

  return command;
}
