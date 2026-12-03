import { describe, expect, it } from "vitest";
import { isSensitiveKey, REDACTED, redactRecord, redactValue } from "../../src/shared/redact.js";

describe("redact", () => {
  it("recognizes sensitive key names case-insensitively", () => {
    for (const key of [
      "token",
      "authToken",
      "authTokenEnv",
      "Authorization",
      "apiKey",
      "api_key",
      "PASSWORD",
      "passwd",
      "clientSecret",
      "cookie",
      "set-cookie",
      "runtimeKeyEnv",
      "runtimeKey",
      "privateKey",
      "credentials",
    ]) {
      expect(isSensitiveKey(key), key).toBe(true);
    }

    for (const key of ["name", "host", "port", "level", "version", "allowedHosts"]) {
      expect(isSensitiveKey(key), key).toBe(false);
    }
  });

  it("redacts nested sensitive keys without mutating the input", () => {
    const input = {
      name: "agent-bridge",
      token: "abc123",
      nested: {
        apiKey: "secret",
        keep: 42,
        list: [{ password: "hunter2" }, { safe: true }],
      },
    };
    const snapshot = structuredClone(input);

    expect(redactValue(input)).toEqual({
      name: "agent-bridge",
      token: REDACTED,
      nested: {
        apiKey: REDACTED,
        keep: 42,
        list: [{ password: REDACTED }, { safe: true }],
      },
    });
    expect(input).toEqual(snapshot);
  });

  it("handles cycles", () => {
    const input: Record<string, unknown> = { name: "cycle" };
    input.self = input;
    expect(redactValue(input)).toEqual({ name: "cycle", self: "[Circular]" });
  });

  it("serializes errors without leaking stack traces", () => {
    const error = new Error("boom") as Error & { code: string };
    error.code = "E_BOOM";

    expect(redactValue(error)).toEqual({
      name: "Error",
      message: "boom",
      code: "E_BOOM",
    });
  });

  it("handles dates and bigints", () => {
    expect(redactValue({ when: new Date(0), big: 123n })).toEqual({
      when: "1970-01-01T00:00:00.000Z",
      big: "123",
    });
  });

  it("returns a plain record from redactRecord", () => {
    expect(redactRecord({ token: "x", ok: true })).toEqual({ token: REDACTED, ok: true });
  });
});
