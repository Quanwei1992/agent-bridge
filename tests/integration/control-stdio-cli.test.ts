import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfigFile, saveConfig } from "../../src/config/index.js";
import { UI_TOKEN_HEADER } from "../../src/ui/contracts.js";
import { httpRequest } from "../helpers/http.js";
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

  it("keeps the local server running when tunnel-client is missing and allowed", async () => {
    const home = await makeTempDirectory("agent-bridge-phase1-control-tunnel-");
    tempDirectories.push(home);
    const port = await freePort();
    await runInit(home, port);

    const config = loadConfigFile({ env: { AGENT_BRIDGE_HOME: home } });
    saveConfig(
      {
        ...config,
        tunnel: {
          ...config.tunnel,
          enabled: true,
          tunnelId: "tunnel-test",
          runtimeKey: "runtime-test",
          command: join(home, "missing-tunnel-client.exe"),
        },
      },
      { env: { AGENT_BRIDGE_HOME: home } },
    );

    const child = spawn(
      bunCommand,
      [entryPath, "start", "--no-ui", "--control-stdio", "--keep-running-on-tunnel-failure"],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          AGENT_BRIDGE_HOME: home,
          AGENT_BRIDGE_PORT: String(port),
          AGENT_BRIDGE_LOG_LEVEL: "error",
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );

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
      expect(fields[6]).toBe("failed");

      const health = await httpRequest(`http://127.0.0.1:${port}/health`);
      expect(health.status).toBe(200);
      const body = JSON.parse(health.body) as {
        tunnel: { enabled: boolean; state: string };
      };
      expect(body.tunnel).toMatchObject({ enabled: true, state: "failed" });
      expect(health.body).not.toContain("runtime-test");

      child.stdin.write("shutdown\n");
      child.stdin.end();
      expect(await exited).toBe(0);
    } finally {
      stdout.close();
      if (child.exitCode === null) child.kill();
    }
  }, 20_000);

  it("applies UI setup through the real CLI and keeps the server/token", async () => {
    const home = await makeTempDirectory("agent-bridge-phase1-control-setup-");
    tempDirectories.push(home);
    const workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });
    const port = await freePort();
    await runInit(home, port);

    const child = spawn(bunCommand, [entryPath, "start", "--control-stdio"], {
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
        }, 15_000);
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
      const uiUrl = new URL(fields[5] ?? "");
      const token = new URLSearchParams(uiUrl.hash.slice(1)).get("token");
      expect(token).toBeTruthy();

      const rpc = (body: unknown) =>
        httpRequest(`http://127.0.0.1:${port}/api/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [UI_TOKEN_HEADER]: token ?? "",
          },
          body: JSON.stringify(body),
        });

      const status = await rpc({ op: "setup.status" });
      expect(status.status).toBe(200);
      expect(status.body).toContain('"runtimeKeyConfigured":false');

      const apply = await rpc({
        op: "setup.apply",
        params: {
          tunnel: { enabled: false, proxy: "" },
          workspace: { path: workspace, preset: "review" },
          agent: { enabled: false },
          desktop: { enabled: false },
        },
      });
      expect(apply.status).toBe(200);
      expect(apply.body).toContain('"applied":true');

      const list = await rpc({ op: "workspaces.list" });
      expect(list.status).toBe(200);
      const parsed = JSON.parse(list.body) as {
        data?: { workspaces?: unknown[] };
      };
      expect(parsed.data?.workspaces).toHaveLength(1);

      const health = await httpRequest(`http://127.0.0.1:${port}/health`);
      expect(health.status).toBe(200);

      child.stdin.write("shutdown\n");
      child.stdin.end();
      expect(await exited).toBe(0);
    } finally {
      stdout.close();
      if (child.exitCode === null) child.kill();
    }
  }, 30_000);
});
