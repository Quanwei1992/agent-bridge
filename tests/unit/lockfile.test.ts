import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("bun.lock registry policy", () => {
  it("uses only the public npm registry", () => {
    const lockfile = readFileSync(new URL("../../bun.lock", import.meta.url), "utf8");
    const npmrc = readFileSync(new URL("../../.npmrc", import.meta.url), "utf8");

    expect(npmrc).toContain("registry=https://registry.npmjs.org/");
    expect(npmrc).not.toMatch(/_authToken|_auth\s*=|always-auth\s*=\s*true/i);

    // Bun may omit explicit registry URLs for default-registry packages; any
    // URL that is present must still point at the public registry.
    const urls = [...lockfile.matchAll(/https?:\/\/[^"\\]+/g)].map((match) => match[0]);
    for (const value of urls) {
      expect(new URL(value).hostname).toBe("registry.npmjs.org");
    }
  });
});
