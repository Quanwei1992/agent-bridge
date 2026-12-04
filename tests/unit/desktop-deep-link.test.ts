import { describe, expect, it } from "vitest";
import {
  buildNewSessionLink,
  buildSessionOpenLink,
  isSafeDesktopDirectory,
} from "../../src/desktop/deep-link.js";
import { BridgeError } from "../../src/shared/errors.js";

describe("desktop deep links", () => {
  it("builds a session open link", () => {
    expect(buildSessionOpenLink("ses_0123456789abcdefghijklmnop")).toBe(
      "opencode://session/ses_0123456789abcdefghijklmnop",
    );
  });

  it("rejects invalid native session ids", () => {
    expect(() => buildSessionOpenLink("ags_0123")).toThrow(BridgeError);
    expect(() => buildSessionOpenLink("ses_../escape")).toThrow(BridgeError);
  });

  it("preserves Chinese, Markdown and Unicode in a draft link", () => {
    const content = "# 设计\n\n```ts\nconst x = 1;\n```\n\n你好，世界 🚀";
    const link = buildNewSessionLink("C:\\projects\\演示", content, 10_000);
    expect(link).toContain("opencode://new-session?directory=");
    expect(link).toContain("prompt=");
    expect(decodeURIComponent(link.split("prompt=")[1] ?? "")).toBe(content);
  });

  it("rejects unsafe directories and oversized content", () => {
    expect(isSafeDesktopDirectory("C:\\projects\\demo")).toBe(true);
    expect(isSafeDesktopDirectory("relative\\demo")).toBe(false);
    expect(isSafeDesktopDirectory("\\\\server\\share")).toBe(false);
    expect(isSafeDesktopDirectory("C:\\projects\\..\\demo")).toBe(false);
    expect(() => buildNewSessionLink("C:\\demo", "x".repeat(20), 10)).toThrow(BridgeError);
  });
});
