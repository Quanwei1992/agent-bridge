import { describe, expect, it } from "vitest";
import { createUiToken, uiTokenMatches } from "../../src/ui/token.js";

describe("UI token", () => {
  it("generates a non-empty URL-safe token", () => {
    const token = createUiToken();
    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(createUiToken()).not.toBe(token);
  });

  it("matches only the exact token", () => {
    const token = createUiToken();
    expect(uiTokenMatches(token, token)).toBe(true);
    expect(uiTokenMatches(token, `${token}x`)).toBe(false);
    expect(uiTokenMatches(token, token.slice(0, -1))).toBe(false);
    expect(uiTokenMatches(token, "wrong-token")).toBe(false);
    expect(uiTokenMatches(token, undefined)).toBe(false);
    expect(uiTokenMatches("", "")).toBe(false);
  });
});
