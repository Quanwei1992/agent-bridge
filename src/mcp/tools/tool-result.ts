import type { CallToolResult } from "@modelcontextprotocol/server";
import { BridgeError, errorKind } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";

export interface ToolErrorPayload {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: Record<string, unknown>;
  };
}

const UNSAFE_DETAIL_KEY =
  /path|token|secret|prompt|content|authorization|cookie|private[-_]?key|runtime[-_]?key/i;

/**
 * Details are optional machine-readable fields (approval id, hashes, counts).
 * Drop path/secret-bearing keys and sanitize strings with the same fallback
 * used for error messages. This is deliberately conservative.
 */
function sanitizeDetails(
  details: Record<string, unknown> | undefined,
  depth = 0,
): Record<string, unknown> | undefined {
  if (details === undefined || depth > 3) return undefined;

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (UNSAFE_DETAIL_KEY.test(key)) continue;

    if (typeof value === "string") {
      result[key] = sanitizeMessage(value);
      continue;
    }
    if (typeof value === "number" || typeof value === "boolean" || value === null) {
      result[key] = value;
      continue;
    }
    if (Array.isArray(value)) {
      result[key] = value
        .slice(0, 50)
        .map((item) => {
          if (typeof item === "string") return sanitizeMessage(item);
          if (typeof item === "number" || typeof item === "boolean" || item === null) {
            return item;
          }
          if (typeof item === "object") {
            return sanitizeDetails(item as Record<string, unknown>, depth + 1) ?? {};
          }
          return undefined;
        })
        .filter((item) => item !== undefined);
      continue;
    }
    if (typeof value === "object") {
      const nested = sanitizeDetails(value as Record<string, unknown>, depth + 1);
      if (nested !== undefined) result[key] = nested;
    }
  }

  return Object.keys(result).length > 0 ? result : undefined;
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
    const details = sanitizeDetails(error.details);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: {
              code: error.code,
              message: sanitizeMessage(error.message),
              ...(details === undefined ? {} : { details }),
            },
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
