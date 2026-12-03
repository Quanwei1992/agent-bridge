import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("bun.lock registry policy", () => {
  it("uses only the public npm registry", () => {
    const lockfile = readFileSync(new URL("../../bun.lock", import.meta.url), "utf8");

    const urls = [...lockfile.matchAll(/https?:\/\/[^"\\]+/g)].map((match) => match[0]);
    expect(urls.length).toBeGreaterThan(0);
    for (const value of urls) {
      expect(new URL(value).hostname).toBe("registry.npmjs.org");
    }
  });
});
