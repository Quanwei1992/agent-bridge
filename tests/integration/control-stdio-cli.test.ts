import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const entryPath = join(repoRoot, "src", "index.ts");

function findBun(): string {
  if (process.versions.bun !== undefined) return process.execPath;
  if (process.platform !== "win32") return process.env.BUN_EXE ?? "bun";

  const pathCandidates = (process.env.PATH ?? "")
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"|"$/g, ""))
    .filter((entry) => entry.length > 0)
    .map((entry) => join(entry, "bun.exe"));

  const candidates = [
    process.env.BUN_EXE,
    ...pathCandidates,
    join(process.env.APPDATA ?? "", "npm", "node_modules", "bun", "bin", "bun.exe"),
    join(process.env.USERPROFILE ?? "", ".bun", "bin", "bun.exe"),
  ];

  const found = candidates.find(
    (candidate): candidate is string =>
      typeof candidate === "string" && candidate.length > 0 && existsSync(candidate),
  );
  if (found === undefined) {
    throw new Error("Bun executable was not found; set BUN_EXE to run the CLI integration test.");
  }
  return found;
}

const bunCommand = findBun();

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate a test port."));
        return;
      }
      const port = address.port;
      server.close((error) => (error === undefined ? resolve(port) : reject(error)));
    });
  });
}

async function runInit(home: string, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(bunCommand, [entryPath, "init", "--force"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        AGENT_BRIDGE_HOME: home,
        AGENT_BRIDGE_PORT: String(port),
        AGENT_BRIDGE_LOG_LEVEL: "error",
      },
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`init exited with ${code}: ${stderr}`));
    });
  });
}

describe("start --control-stdio", () => {
  const tempDirectories: string[] = [];

  afterAll(async () => {
    await cleanupTempDirectories(tempDirectories);
  });

  it("writes one ready line, accepts shutdown, and exits cleanly", async () => {
    const home = await makeTempDirectory("agent-bridge-phase1-control-");
    tempDirectories.push(home);
    const port = await freePort();
    await runInit(home, port);

    const child = spawn(bunCommand, [entryPath, "start", "--local", "--no-ui", "--control-stdio"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        AGENT_BRIDGE_HOME: home,
        AGENT_BRIDGE_PORT: String(port),
        AGENT_BRIDGE_LOG_LEVEL: "error",
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    const stdout = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve(code));
    });

    try {
      const ready = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for the ready line. stderr: ${stderr}`));
        }, 10_000);
        stdout.once("line", (line) => {
          clearTimeout(timer);
          resolve(line);
        });
        exited.then((code) => {
          clearTimeout(timer);
          reject(new Error(`start exited before ready (${code}). stderr: ${stderr}`));
        }, reject);
      });

      const fields = ready.split("\t");
      expect(fields).toHaveLength(7);
      expect(fields[0]).toBe("AGENT_BRIDGE_READY");
      expect(fields[1]).toBe("1");
      expect(fields[3]).toBe(`http://127.0.0.1:${port}/mcp`);
      expect(fields[4]).toBe(`http://127.0.0.1:${port}/health`);
      expect(fields[5]).toBe("");
      expect(fields[6]).toBe("disabled");
      expect(stderr).not.toContain("AGENT_BRIDGE_READY");

      child.stdin.write("shutdown\n");
      child.stdin.end();

      const exitCode = await exited;
      expect(exitCode).toBe(0);
    } finally {
      stdout.close();
      if (child.exitCode === null) {
        child.kill();
      }
    }
  }, 20_000);
});
