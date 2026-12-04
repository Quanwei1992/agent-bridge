import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import {
  applyEnvOverrides,
  type BridgeConfig,
  configPath,
  createDefaultConfig,
  loadConfig,
  resolveConfigHome,
  serviceUrls,
} from "../../config/index.js";
import { WorkspaceManager } from "../../core/workspace/index.js";
import { OpenCodeServerClient } from "../../desktop/client.js";
import { discoverOpenCodeService } from "../../desktop/discovery.js";
import { detectDesktopCommand } from "../../desktop/launcher.js";
import { probeCommand } from "../../services/process/probe.js";
import { ConfigError, errorMessage } from "../../shared/errors.js";
import { detectTunnelClient } from "../../tunnel/detect.js";
import { resolveTunnelCommand } from "../../tunnel/resolve.js";

type CheckStatus = "PASS" | "WARN" | "FAIL" | "INFO";

export interface DoctorCheck {
  readonly status: CheckStatus;
  readonly name: string;
  readonly detail: string;
}

function parseVersion(value: string): number[] {
  return value
    .replace(/^v/i, "")
    .split(".")
    .map((part) => Number.parseInt(part, 10) || 0);
}

function meetsMinimum(actual: string, minimum: string): boolean {
  const left = parseVersion(actual);
  const right = parseVersion(minimum);

  for (let index = 0; index < 3; index += 1) {
    const leftPart = left[index] ?? 0;
    const rightPart = right[index] ?? 0;
    if (leftPart !== rightPart) return leftPart > rightPart;
  }
  return true;
}

function nodeCheck(): DoctorCheck {
  const version = process.versions.node;
  if (meetsMinimum(version, "22.12.0")) {
    return { status: "PASS", name: "node", detail: `v${version}` };
  }
  return { status: "FAIL", name: "node", detail: `v${version} (requires >=22.12.0)` };
}

function bunExecutableCandidates(env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== "win32") return [];

  const home = env.USERPROFILE ?? homedir();
  const candidates: string[] = [];
  const appData = env.APPDATA;
  const localAppData = env.LOCALAPPDATA;

  // npm global install of the `bun` package (bun.cmd shim -> bun.exe).
  if (appData !== undefined) {
    candidates.push(join(appData, "npm", "node_modules", "bun", "bin", "bun.exe"));
  }
  // Official Bun installer.
  candidates.push(join(home, ".bun", "bin", "bun.exe"));
  if (localAppData !== undefined) {
    candidates.push(join(localAppData, "bun", "bin", "bun.exe"));
  }

  return [...new Set(candidates)];
}

async function detectBunVersion(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const embedded = (process.versions as Record<string, string | undefined>).bun;
  if (embedded !== undefined) return embedded;

  // On Windows, Bun is often installed as an npm .cmd shim, which execFile
  // cannot launch without a shell. Fall back to the real executable path.
  const direct = await probeCommand("bun", ["--version"], { timeoutMs: 1_500 });
  if (direct.available) return direct.stdout.replace(/^bun\s+/i, "").trim();

  for (const candidate of bunExecutableCandidates(env)) {
    if (!existsSync(candidate)) continue;
    const result = await probeCommand(candidate, ["--version"], { timeoutMs: 1_500 });
    if (result.available) return result.stdout.replace(/^bun\s+/i, "").trim();
  }

  return undefined;
}

async function bunCheck(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  const version = await detectBunVersion(env);
  if (version === undefined) {
    return {
      status: "WARN",
      name: "bun",
      detail: "not found (optional runtime; Bun is used for development)",
    };
  }

  return meetsMinimum(version, "1.3.0")
    ? { status: "PASS", name: "bun", detail: `v${version}` }
    : { status: "WARN", name: "bun", detail: `v${version} (recommended >=1.3.0)` };
}

function configCheck(env: NodeJS.ProcessEnv): {
  readonly config: BridgeConfig;
  readonly check: DoctorCheck;
} {
  const path = configPath({ env });

  try {
    const config = loadConfig({ env });
    return {
      config,
      check: { status: "PASS", name: "config", detail: `valid at ${path}` },
    };
  } catch (error) {
    const detail = error instanceof ConfigError ? error.message : errorMessage(error);
    let fallback = createDefaultConfig();
    try {
      fallback = applyEnvOverrides(fallback, env);
    } catch {
      // An invalid env override is already reported by the failed config check.
    }
    return {
      config: fallback,
      check: { status: "FAIL", name: "config", detail },
    };
  }
}

function dataDirCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const directory = resolveConfigHome({ env });
  const probePath = join(directory, `.doctor-${process.pid}-${Date.now()}.tmp`);

  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(probePath, "ok", { encoding: "utf8", mode: 0o600 });
    rmSync(probePath, { force: true });
    return { status: "PASS", name: "data-dir", detail: `${directory} is writable` };
  } catch (error) {
    return {
      status: "FAIL",
      name: "data-dir",
      detail: `${directory} is not writable (${errorMessage(error)})`,
    };
  }
}

/**
 * Summarizes workspace availability. Missing or moved workspaces are a WARN,
 * not a failure: the bridge can still start and other workspaces remain usable.
 */
export function workspaceCheck(config: BridgeConfig): DoctorCheck {
  if (config.workspaces.length === 0) {
    return {
      status: "INFO",
      name: "workspaces",
      detail: "none registered (add one with: agent-bridge workspace add <path>)",
    };
  }

  let summaries: ReturnType<WorkspaceManager["list"]>;
  try {
    summaries = new WorkspaceManager(config).list();
  } catch (error) {
    return {
      status: "WARN",
      name: "workspaces",
      detail: `could not load workspaces (${errorMessage(error)})`,
    };
  }

  const unavailable = summaries.filter((summary) => !summary.available);
  if (unavailable.length === 0) {
    return {
      status: "PASS",
      name: "workspaces",
      detail: `${summaries.length} workspace(s) available: ${summaries.map((summary) => summary.id).join(", ")}`,
    };
  }

  const detail = unavailable
    .map((summary) => `${summary.id} (${summary.unavailableReason ?? "unavailable"})`)
    .join(", ");
  return {
    status: "WARN",
    name: "workspaces",
    detail: `${summaries.length - unavailable.length}/${summaries.length} available; unavailable: ${detail}`,
  };
}

function unbracket(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function isPortAvailable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createNetServer();
    const timer = setTimeout(() => {
      probe.close();
      resolve(false);
    }, 2_000);
    timer.unref();

    probe.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });

    probe.listen(port, unbracket(host), () => {
      clearTimeout(timer);
      probe.close(() => resolve(true));
    });
  });
}

async function portCheck(config: BridgeConfig): Promise<DoctorCheck> {
  const urls = serviceUrls(config);

  try {
    const response = await fetch(urls.health, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(1_500),
    });
    if (response.ok) {
      const body = (await response.json().catch(() => undefined)) as { name?: unknown } | undefined;
      if (body?.name === "agent-bridge") {
        return { status: "PASS", name: "port", detail: `server responding at ${urls.base}` };
      }
      return {
        status: "FAIL",
        name: "port",
        detail: `${urls.base} is in use by another service`,
      };
    }
    return {
      status: "FAIL",
      name: "port",
      detail: `${urls.base} is in use (health returned HTTP ${response.status})`,
    };
  } catch {
    // Not running; probe whether the port is free to bind.
  }

  const available = await isPortAvailable(config.server.host, config.server.port);
  return available
    ? { status: "PASS", name: "port", detail: `${urls.base} is available` }
    : { status: "FAIL", name: "port", detail: `${urls.base} is already in use` };
}

async function tunnelClientCheck(config: BridgeConfig): Promise<DoctorCheck> {
  const location = resolveTunnelCommand(config.tunnel.command);
  const status = await detectTunnelClient(location.path);
  if (status.available) {
    return { status: "PASS", name: "tunnel-client", detail: status.detail };
  }

  return {
    status: config.tunnel.enabled ? "FAIL" : "INFO",
    name: "tunnel-client",
    detail: `not found at "${location.path}"`,
  };
}

export function tunnelKeyCheck(config: BridgeConfig): DoctorCheck {
  if (!config.tunnel.enabled) {
    return {
      status: "INFO",
      name: "tunnel-key",
      detail: "tunnel disabled",
    };
  }

  if (config.tunnel.runtimeKey.length === 0) {
    return {
      status: "FAIL",
      name: "tunnel-key",
      detail: "tunnel.runtimeKey is empty",
    };
  }

  if (config.tunnel.tunnelId.length === 0) {
    return {
      status: "FAIL",
      name: "tunnel-key",
      detail: "tunnel.tunnelId is empty",
    };
  }

  return {
    status: "PASS",
    name: "tunnel-key",
    detail: "tunnel ID and runtime key are configured",
  };
}

async function gitCheck(): Promise<DoctorCheck> {
  const result = await probeCommand("git", ["--version"], { timeoutMs: 1_500 });
  return result.available
    ? { status: "PASS", name: "git", detail: result.stdout.split(/\r?\n/)[0] ?? "installed" }
    : { status: "WARN", name: "git", detail: "not found" };
}

export async function agentCheck(config: BridgeConfig): Promise<DoctorCheck> {
  const agent = config.agents.opencode;
  if (!agent.enabled) {
    return {
      status: "INFO",
      name: "agents",
      detail: "opencode disabled (agents.opencode.enabled=false)",
    };
  }

  const result = await probeCommand(agent.command, ["--version"], { timeoutMs: 3_000 });
  if (!result.available) {
    return {
      status: "FAIL",
      name: "agents",
      detail:
        "opencode command not found; set agents.opencode.command to an executable (not a .cmd shim)",
    };
  }

  const version = result.stdout.split(/\r?\n/)[0] ?? "installed";
  const label = /^opencode\b/i.test(version) ? version : `opencode ${version}`;
  const detail = `${label} (mode=${agent.mode}, model=${agent.model || "default"})`;
  if (agent.mode === "build") {
    return {
      status: "WARN",
      name: "agents",
      detail: `${detail}; build mode auto-approves file and shell tools`,
    };
  }
  return { status: "PASS", name: "agents", detail };
}

export async function desktopCheck(
  config: BridgeConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DoctorCheck> {
  const desktop = config.agents.opencode.desktop;
  if (!desktop.enabled) {
    return {
      status: "INFO",
      name: "desktop",
      detail: "Desktop Handoff disabled (agents.opencode.desktop.enabled=false)",
    };
  }

  const detection = detectDesktopCommand({ command: desktop.command, env });
  if (detection.command === undefined) {
    return {
      status: "WARN",
      name: "desktop",
      detail: "OpenCode Desktop executable not found; set agents.opencode.desktop.command",
    };
  }

  const probe = await new OpenCodeServerClient({
    discover: () =>
      discoverOpenCodeService({
        env,
        ...(desktop.serverUrl.length === 0 ? {} : { explicitUrl: desktop.serverUrl }),
        ...(desktop.serverPasswordEnv.length === 0
          ? {}
          : { passwordEnv: desktop.serverPasswordEnv }),
      }),
  }).probe();

  if (!probe.available) {
    return {
      status: "WARN",
      name: "desktop",
      detail: `OpenCode Desktop service unavailable (${probe.errorCode ?? "unknown"})`,
    };
  }

  return {
    status: "PASS",
    name: "desktop",
    detail: `OpenCode Desktop ${probe.version ?? "unknown"}; composer draft=${probe.capabilities.composerDraftExistingSession}; navigation confirmation=${probe.capabilities.desktopOpenConfirmed}`,
  };
}

async function safeCheck(
  name: string,
  check: () => DoctorCheck | Promise<DoctorCheck>,
): Promise<DoctorCheck> {
  try {
    return await check();
  } catch (error) {
    return { status: "FAIL", name, detail: errorMessage(error) };
  }
}

async function runDoctor(env: NodeJS.ProcessEnv): Promise<DoctorCheck[]> {
  const { config, check: configResult } = configCheck(env);

  return [
    await safeCheck("node", nodeCheck),
    await safeCheck("bun", () => bunCheck(env)),
    configResult,
    await safeCheck("data-dir", () => dataDirCheck(env)),
    await safeCheck("workspaces", () => workspaceCheck(config)),
    await safeCheck("port", () => portCheck(config)),
    await safeCheck("tunnel-client", () => tunnelClientCheck(config)),
    await safeCheck("tunnel-key", () => tunnelKeyCheck(config)),
    await safeCheck("git", gitCheck),
    await safeCheck("agents", () => agentCheck(config)),
    await safeCheck("desktop", () => desktopCheck(config, env)),
    {
      status: "INFO",
      name: "database",
      detail: "persistence is not implemented (Phase 3)",
    },
  ];
}

export function createDoctorCommand(): Command {
  return new Command("doctor")
    .description("Check the local Agent Bridge environment")
    .action(async () => {
      const checks = await runDoctor(process.env);
      const nameWidth = Math.max(...checks.map((check) => check.name.length));

      for (const check of checks) {
        process.stdout.write(
          `[${check.status}] ${check.name.padEnd(nameWidth)}  ${check.detail}\n`,
        );
      }

      const failures = checks.filter((check) => check.status === "FAIL").length;
      if (failures > 0) {
        process.stdout.write(`\nDoctor found ${failures} failure(s).\n`);
        process.exitCode = 1;
        return;
      }

      process.stdout.write("\nNo failures found.\n");
    });
}
