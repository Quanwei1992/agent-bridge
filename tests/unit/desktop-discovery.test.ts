import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverOpenCodeService, openCodeStatePath } from "../../src/desktop/discovery.js";
import { BridgeError } from "../../src/shared/errors.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const directories: string[] = [];

afterEach(async () => {
  await cleanupTempDirectories(directories);
});

async function stateFile(
  descriptor: Record<string, unknown>,
): Promise<{ home: string; file: string }> {
  const home = await makeTempDirectory("agent-bridge-phase1-desktop-discovery-");
  directories.push(home);
  const file = join(home, "opencode", "service.json");
  const directory = join(home, "opencode");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(directory, { recursive: true });
  writeFileSync(file, JSON.stringify(descriptor), "utf8");
  return { home, file };
}

describe("OpenCode Desktop discovery", () => {
  it("reads the official state descriptor", async () => {
    const { file } = await stateFile({
      id: "service-1",
      version: "2.4.4",
      url: "http://127.0.0.1:28894/",
      pid: 1234,
      password: "secret-value",
    });

    const descriptor = discoverOpenCodeService({ stateFile: file, env: {} });
    expect(descriptor).toEqual({
      id: "service-1",
      version: "2.4.4",
      url: "http://127.0.0.1:28894",
      pid: 1234,
      password: "secret-value",
      source: "discovery",
    });
  });

  it("uses the XDG state path when no explicit file is given", () => {
    expect(
      openCodeStatePath({
        env: { XDG_STATE_HOME: "C:\\state" },
        home: "C:\\home",
      }),
    ).toBe(join("C:\\state", "opencode", "service.json"));
    expect(openCodeStatePath({ env: {}, home: "C:\\home" })).toBe(
      join("C:\\home", ".local", "state", "opencode", "service.json"),
    );
  });

  it("rejects non-loopback and malformed descriptors", async () => {
    const { file } = await stateFile({
      id: "service-1",
      version: "2.4.4",
      url: "http://192.168.1.10:28894",
      pid: 1234,
      password: "secret-value",
    });
    expect(() => discoverOpenCodeService({ stateFile: file, env: {} })).toThrow(BridgeError);
  });

  it("requires a password for an explicit URL that does not match discovery", async () => {
    const { file } = await stateFile({
      id: "service-1",
      version: "2.4.4",
      url: "http://127.0.0.1:28894",
      pid: 1234,
      password: "secret-value",
    });

    expect(() =>
      discoverOpenCodeService({
        stateFile: file,
        explicitUrl: "http://127.0.0.1:30000",
        env: {},
      }),
    ).toThrow(/serverPasswordEnv/);

    const explicit = discoverOpenCodeService({
      stateFile: file,
      explicitUrl: "http://127.0.0.1:30000",
      passwordEnv: "OPENCODE_DESKTOP_PASSWORD",
      env: { OPENCODE_DESKTOP_PASSWORD: "explicit-secret" },
    });
    expect(explicit.url).toBe("http://127.0.0.1:30000");
    expect(explicit.password).toBe("explicit-secret");
    expect(explicit.source).toBe("explicit");
  });

  it("reports a missing discovery file", () => {
    expect(() =>
      discoverOpenCodeService({ stateFile: join(process.cwd(), "missing-service.json"), env: {} }),
    ).toThrow(/service discovery file is missing/);
  });
});
