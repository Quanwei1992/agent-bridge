import { Command } from "commander";
import { loadConfig, serviceUrls } from "../../config/index.js";
import { BridgeError, errorMessage } from "../../shared/errors.js";

export function createStatusCommand(): Command {
  return new Command("status")
    .description("Show the health status of a running Agent Bridge server")
    .action(async () => {
      const config = loadConfig({ env: process.env });
      const url = serviceUrls(config).health;

      let response: Response;
      try {
        response = await fetch(url, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(3_000),
        });
      } catch (error) {
        throw new BridgeError(`Agent Bridge is not reachable at ${url}.`, {
          code: "NOT_RUNNING",
          cause: error,
        });
      }

      if (!response.ok) {
        throw new BridgeError(
          `Agent Bridge health check failed with HTTP ${response.status} at ${url}.`,
          { code: "UNHEALTHY" },
        );
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        throw new BridgeError(
          `Agent Bridge returned an invalid health response: ${errorMessage(error)}`,
          {
            code: "INVALID_RESPONSE",
            cause: error,
          },
        );
      }

      if (
        typeof body !== "object" ||
        body === null ||
        (body as { name?: unknown }).name !== "agent-bridge"
      ) {
        throw new BridgeError(`The service at ${url} is not Agent Bridge.`, {
          code: "INVALID_RESPONSE",
        });
      }

      process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
    });
}
