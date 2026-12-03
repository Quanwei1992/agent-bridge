import { realpath } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../../src/config/schema.js";
import { WorkspaceManager } from "../../src/core/workspace/index.js";
import { GitService } from "../../src/services/git/git-service.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const state = vi.hoisted(() => ({
  root: "",
  calls: [] as string[][],
}));

vi.mock("../../src/services/process/run.js", () => ({
  runCommand: vi.fn(async (_command: string, args: readonly string[]) => {
    state.calls.push([...args]);
    const joined = args.join(" ");
    const stdout = joined.includes("--show-toplevel")
      ? `${state.root}\n`
      : joined.includes("--show-object-format")
        ? "sha1\n"
        : "## main\0";

    return {
      exitCode: 0,
      signal: null,
      stdout,
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
    };
  }),
}));

const tempDirectories: string[] = [];

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
  state.calls = [];
  state.root = "";
});

describe("GitService safe.directory", () => {
  it("trusts only the registered workspace root", async () => {
    const directory = await makeTempDirectory("agent-bridge-phase1-git-safe-");
    tempDirectories.push(directory);
    const root = await realpath(directory);
    state.root = root;

    const config = parseConfig({
      version: 4,
      workspaces: [
        {
          id: "test",
          path: root,
          permissions: {
            filesystem: { read: "allow", write: "deny" },
            git: { read: "allow" },
          },
        },
      ],
    });

    const service = new GitService({
      workspaceManager: new WorkspaceManager(config),
      security: config.security,
    });

    await service.status("test");

    const firstCall = state.calls[0] ?? [];
    const expected = process.platform === "win32" ? root.replaceAll("\\", "/") : root;
    expect(firstCall).toContain("-c");
    expect(firstCall).toContain(`safe.directory=${expected}`);
    expect(firstCall[firstCall.indexOf("-C") + 1]).toBe(root);
  });
});
