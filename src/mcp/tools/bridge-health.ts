import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { HealthService } from "../../core/health.js";
import { APP_NAME, LEGACY_PROTOCOL_MODE, MODERN_PROTOCOL_VERSION } from "../../shared/version.js";
import { desktopProbeOutputSchema } from "./desktop-schemas.js";

export const BRIDGE_HEALTH_TOOL_NAME = "bridge_health";

/**
 * Output schema for `bridge_health`. Mirrors `HealthSnapshot` and is also used
 * by the SDK to validate `structuredContent`.
 */
export const bridgeHealthOutputSchema = z
  .object({
    status: z.literal("ok"),
    name: z.literal(APP_NAME),
    version: z.string().min(1),
    uptimeSeconds: z.number().int().nonnegative(),
    transport: z.literal("streamable-http"),
    protocol: z
      .object({
        modern: z.literal(MODERN_PROTOCOL_VERSION),
        legacy: z.literal(LEGACY_PROTOCOL_MODE),
      })
      .strict(),
    tunnel: z
      .object({
        enabled: z.boolean(),
        state: z.enum([
          "disabled",
          "unavailable",
          "starting",
          "running",
          "stopping",
          "failed",
          "stopped",
        ]),
        detail: z.string().min(1).optional(),
      })
      .strict(),
    runtime: z
      .object({
        node: z.string().min(1),
        bun: z.string().min(1).optional(),
        platform: z.string().min(1),
        arch: z.string().min(1),
      })
      .strict(),
    capabilities: z.array(z.string().min(1)).min(1),
    desktopHandoff: desktopProbeOutputSchema.optional(),
  })
  .strict();

export function registerBridgeHealthTool(server: McpServer, health: HealthService): void {
  server.registerTool(
    BRIDGE_HEALTH_TOOL_NAME,
    {
      title: "Bridge Health",
      description:
        "Report Agent Bridge status, supported protocol eras, tunnel state and runtime versions.",
      outputSchema: bridgeHealthOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const snapshot = health.snapshot();
      return {
        content: [{ type: "text", text: JSON.stringify(snapshot) }],
        structuredContent: { ...snapshot },
      };
    },
  );
}
