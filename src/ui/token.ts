import { randomBytes, timingSafeEqual } from "node:crypto";

/** Generates a per-start UI bearer token. It is never written to disk or logs. */
export function createUiToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Constant-time comparison that tolerates missing or differently sized values. */
export function uiTokenMatches(expected: string, provided: string | undefined): boolean {
  if (typeof provided !== "string" || provided.length === 0 || expected.length === 0) {
    return false;
  }

  const expectedBytes = Buffer.from(expected, "utf8");
  const providedBytes = Buffer.from(provided, "utf8");
  if (expectedBytes.length !== providedBytes.length) return false;
  return timingSafeEqual(expectedBytes, providedBytes);
}
