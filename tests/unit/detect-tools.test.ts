import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findExecutableOnPath, findOpenCodeCli } from "../../src/cli/detect-tools.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

async function tempDir(): Promise<string> {
  const directory = await makeTempDirectory("agent-bridge-phase1-detect-");
  tempDirectories.push(directory);
  return directory;
}

describe("tool detection", () => {
  it("finds a directly spawnable executable on PATH", async () => {
    const directory = await tempDir();
    const filename = process.platform === "win32" ? "opencode-cli.exe" : "opencode-cli";
    const executable = join(directory, filename);
    await writeFile(executable, "fake", "utf8");

    expect(
      findExecutableOnPath(["opencode-cli"], {
        env: { PATH: directory },
        platform: process.platform,
      }),
    ).toBe(executable);
  });

  it("does not select Windows .cmd shims", async () => {
    const directory = await tempDir();
    await writeFile(join(directory, "opencode.cmd"), "fake", "utf8");

    expect(
      findExecutableOnPath(["opencode"], {
        env: { PATH: directory },
        platform: "win32",
      }),
    ).toBeUndefined();
  });

  it("finds the OpenCode desktop CLI", async () => {
    const directory = await tempDir();
    const cli = join(directory, "ai.opencode.desktop", "cli", "2.4.4-x64", "opencode-cli.exe");
    await mkdir(join(cli, ".."), { recursive: true });
    await writeFile(cli, "fake", "utf8");

    expect(
      findOpenCodeCli({
        env: { APPDATA: directory, PATH: "" },
        platform: "win32",
        home: directory,
      }),
    ).toBe(cli);
  });
});
