import type { CallToolResult } from "@modelcontextprotocol/server";
import { BridgeError, errorKind } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";

export interface ToolErrorPayload {
  readonly error: {
    readonly code: string;
    readonly message: string;
  };
}

/**
 * Service errors are designed to be path-free, but MCP responses must never
 * leak local paths even if a lower layer starts including one. A message that
 * contains an absolute-path marker is replaced with a generic one; codes stay
 * available to callers.
 */
function sanitizeMessage(message: string): string {
  const trimmed = message.trim();
  if (trimmed.length === 0) return "The operation failed.";

  if (/[A-Za-z]:[\\/]/.test(trimmed) || /\\\\/.test(trimmed) || /(^|[\s"'(=])\//.test(trimmed)) {
    return "The operation failed.";
  }

  return trimmed;
}

export function toolOk<T extends object>(value: T): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value as unknown as Record<string, unknown>,
  };
}

export function toolError(error: unknown, logger?: Logger): CallToolResult {
  if (error instanceof BridgeError) {
    logger?.debug("tool call failed", { code: error.code });
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: { code: error.code, message: sanitizeMessage(error.message) },
          } satisfies ToolErrorPayload),
        },
      ],
      isError: true,
    };
  }

  logger?.error("tool call failed unexpectedly", { error: errorKind(error) });
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: { code: "INTERNAL_ERROR", message: "An internal error occurred." },
        } satisfies ToolErrorPayload),
      },
    ],
    isError: true,
  };
}

/** Runs a tool action and converts both success and failure into MCP results. */
export async function runTool<T extends object>(
  action: () => T | Promise<T>,
  logger?: Logger,
): Promise<CallToolResult> {
  try {
    return toolOk(await action());
  } catch (error) {
    return toolError(error, logger);
  }
}
