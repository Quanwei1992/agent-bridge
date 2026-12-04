import { Command } from "commander";
import { loadConfig } from "../../config/index.js";
import { tunnelHealthUrlPath } from "../../config/paths.js";
import type { BridgeConfig } from "../../config/schema.js";
import { createBridgeServices } from "../../mcp/services.js";
import { type RunningBridgeServer, startBridgeServer } from "../../mcp/transport.js";
import { BridgeError, ConfigError, errorMessage, isErrnoError } from "../../shared/errors.js";
import { createLogger } from "../../shared/logger.js";
import { VERSION } from "../../shared/version.js";
import { TunnelSupervisor } from "../../tunnel/supervisor.js";
import { type ControlChannel, createControlChannel } from "../control-stdio.js";
import { runSetup } from "./setup.js";

export function createStartCommand(): Command {
  return new Command("start")
    .description("Start the local MCP server and the configured tunnel")
    .option("--local", "start only the local MCP server; do not start tunnel-client")
    .option("--ui", "serve the local Web UI at /ui (default)")
    .option("--no-ui", "disable the local Web UI")
    .option("--control-stdio", "use a line-based control channel on stdin/stdout (desktop tray)")
    .action(async (options: { local?: boolean; ui?: boolean; controlStdio?: boolean }) => {
      let config: BridgeConfig;
      try {
        config = loadConfig({ env: process.env });
      } catch (error) {
        if (error instanceof ConfigError && error.message.includes("Config not found")) {
          if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
            throw new ConfigError(
              "Config not found. Run agent-bridge setup (interactive) or agent-bridge setup --yes with tunnel/workspace flags.",
            );
          }
          await runSetup({ local: options.local === true }, process.env);
          config = loadConfig({ env: process.env });
        } else {
          throw error;
        }
      }

      if (
        options.local !== true &&
        config.tunnel.enabled &&
        (config.tunnel.tunnelId.length === 0 || config.tunnel.runtimeKey.length === 0)
      ) {
        throw new ConfigError(
          "Tunnel is enabled but tunnel ID/runtime key is missing. Run agent-bridge setup.",
        );
      }

      const logger = createLogger({ level: config.logging.level });
      const supervisor = new TunnelSupervisor({
        config: config.tunnel,
        logger,
        authTokenEnv: config.server.authTokenEnv,
        healthUrlFile: tunnelHealthUrlPath({ env: process.env }),
      });
      const tunnelStatus = (): ReturnType<TunnelSupervisor["status"]> =>
        options.local === true
          ? { state: "disabled", detail: "started with --local" }
          : supervisor.status();

      // WorkspaceManager records unavailable workspaces instead of throwing, so
      // a missing or moved workspace cannot prevent the server from starting.
      const services = createBridgeServices(config, logger, tunnelStatus);

      let running: RunningBridgeServer;
      try {
        running = await startBridgeServer({
          config,
          env: process.env,
          logger,
          services,
          ui: { enabled: options.ui !== false },
        });
      } catch (error) {
        if (isErrnoError(error, "EADDRINUSE")) {
          throw new BridgeError(
            `Port ${config.server.port} on ${config.server.host} is already in use. Stop the other process or change server.port in config.json.`,
            { code: "EADDRINUSE", cause: error },
          );
        }
        throw error;
      }

      if (options.local !== true && config.tunnel.enabled) {
        try {
          await supervisor.start(running.mcpUrl);
          await new Promise((resolve) => setTimeout(resolve, 300));
          const tunnelState = supervisor.status();
          if (tunnelState.state !== "running") {
            throw new BridgeError(
              `tunnel-client failed to stay running${tunnelState.detail === undefined ? "." : `: ${tunnelState.detail}`}`,
              { code: "TUNNEL_START_FAILED" },
            );
          }
        } catch (error) {
          await supervisor.stop().catch(() => undefined);
          await running.close().catch(() => undefined);
          throw error;
        }
      }

      const tunnel = supervisor.status();
      const controlMode = options.controlStdio === true;
      const tunnelLabel =
        config.tunnel.enabled && options.local !== true
          ? `${tunnel.state}${tunnel.detail !== undefined && tunnel.state !== "running" ? ` (${tunnel.detail})` : ""}`
          : "disabled";

      let control: ControlChannel | undefined;
      let shuttingDown = false;
      let resolveStopped: (() => void) | undefined;
      const stopped = new Promise<void>((resolve) => {
        resolveStopped = resolve;
      });

      const cleanup = (): void => {
        process.off("SIGINT", shutdownForSignal);
        process.off("SIGTERM", shutdownForSignal);
        control?.dispose();
        resolveStopped?.();
      };

      const stopServices = async (): Promise<void> => {
        try {
          await supervisor.stop();
        } catch (error) {
          logger.warn("tunnel shutdown failed", { error: errorMessage(error) });
        }
        try {
          await running.close();
        } catch (error) {
          logger.error("server shutdown failed", { error: errorMessage(error) });
          process.exitCode = 1;
        }
      };

      const requestShutdown = (reason: string): void => {
        if (shuttingDown) return;
        shuttingDown = true;
        logger.info("shutdown requested", { reason });
        void stopServices().then(
          () => cleanup(),
          (error: unknown) => {
            logger.error("shutdown failed", { error: errorMessage(error) });
            process.exitCode = 1;
            cleanup();
          },
        );
      };

      const shutdownForSignal = (signal: NodeJS.Signals): void => {
        if (shuttingDown) {
          logger.warn("second shutdown signal; forcing exit", { signal });
          process.exit(130);
        }
        requestShutdown(`signal:${signal}`);
      };

      process.on("SIGINT", shutdownForSignal);
      process.on("SIGTERM", shutdownForSignal);

      if (controlMode) {
        control = createControlChannel({
          input: process.stdin,
          output: process.stdout,
          onShutdown: (reason) => requestShutdown(`control:${reason}`),
          onError: (error) => logger.warn("control channel error", { error: errorMessage(error) }),
        });
      }

      if (controlMode) {
        // A supervisor may close stdin while startup is still finishing. In
        // that case the shutdown path is already running and there is no point
        // writing a token-bearing ready line.
        if (!shuttingDown) {
          control?.ready({
            version: VERSION,
            mcpUrl: running.mcpUrl,
            healthUrl: running.healthUrl,
            uiUrl: running.uiUrl,
            tunnelState: tunnel.state,
          });
        }
      } else {
        process.stdout.write(`Agent Bridge ${VERSION}\n`);
        process.stdout.write(`  MCP:    ${running.mcpUrl}\n`);
        process.stdout.write(`  Health: ${running.healthUrl}\n`);
        if (running.uiUrl !== undefined) {
          process.stdout.write(`  UI:     ${running.uiUrl}\n`);
        }
        process.stdout.write(`  Tunnel: ${tunnelLabel}\n`);
        if (config.tunnel.enabled && options.local !== true && tunnel.uiUrl !== undefined) {
          process.stdout.write(`  Tunnel UI: ${tunnel.uiUrl}\n`);
        }
        process.stdout.write("\nPress Ctrl+C to stop.\n");
      }

      await stopped;

      // The stdin pipe belongs to the control channel. Destroying it after a
      // graceful stop prevents a pending read handle from keeping the process
      // alive; the tray has already received the shutdown acknowledgement by
      // observing process exit.
      if (controlMode) process.stdin.destroy();
    });
}
