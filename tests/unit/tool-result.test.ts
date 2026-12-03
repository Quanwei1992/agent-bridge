import { describe, expect, it } from "vitest";
import { toolError } from "../../src/mcp/tools/tool-result.js";
import { BridgeError } from "../../src/shared/errors.js";

function parsePayload(result: ReturnType<typeof toolError>): {
  error: { code: string; message: string; details?: Record<string, unknown> };
} {
  const first = result.content[0];
  if (first?.type !== "text") throw new Error("expected text content");
  return JSON.parse(first.text) as {
    error: { code: string; message: string; details?: Record<string, unknown> };
  };
}

describe("toolError", () => {
  it("exposes only safe approval details", () => {
    const result = toolError(
      new BridgeError("Approval is required.", {
        code: "APPROVAL_REQUIRED",
        details: {
          approvalId: "apr_123",
          paramsHash: "a".repeat(64),
          destinationPath: "C:\\Users\\someone\\secret.txt",
          token: "secret-token",
        },
      }),
    );

    expect(result.isError).toBe(true);
    const payload = parsePayload(result);
    expect(payload.error.code).toBe("APPROVAL_REQUIRED");
    expect(payload.error.details).toEqual({
      approvalId: "apr_123",
      paramsHash: "a".repeat(64),
    });
  });

  it("keeps structured conflict details but strips paths", () => {
    const result = toolError(
      new BridgeError("Conflicts.", {
        code: "CHANGESET_CONFLICT",
        details: {
          conflicts: [
            { index: 0, code: "HASH_MISMATCH", message: "Hash differs.", path: "C:\\secret" },
          ],
        },
      }),
    );

    expect(parsePayload(result).error.details).toEqual({
      conflicts: [{ index: 0, code: "HASH_MISMATCH", message: "Hash differs." }],
    });
  });

  it("omits details for unexpected errors", () => {
    const result = toolError(new Error("boom"));
    const payload = parsePayload(result);
    expect(payload.error.code).toBe("INTERNAL_ERROR");
    expect(payload.error.details).toBeUndefined();
  });
});
