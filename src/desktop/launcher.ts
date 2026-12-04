import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createAgentEnvironment } from "../agents/process.js";
import { findExecutableOnPath } from "../cli/detect-tools.js";
import { BridgeError, isErrnoError } from "../shared/errors.js";

export interface DesktopCommandDetection {
  readonly command?: string;
  readonly source: "configured" | "detected" | "none";
}

export interface DetectDesktopOptions {
  readonly command?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function looksLikePath(value: string): boolean {
  return value.includes("/") || value.includes("\\") || /^[A-Za-z]:/.test(value);
}

function windowsCandidates(env: NodeJS.ProcessEnv): string[] {
  const candidates: string[] = [];
  if (env.LOCALAPPDATA !== undefined) {
    candidates.push(join(env.LOCALAPPDATA, "Programs", "ai.opencode.desktop", "OpenCode.exe"));
    candidates.push(join(env.LOCALAPPDATA, "Programs", "opencode", "OpenCode.exe"));
    candidates.push(join(env.LOCALAPPDATA, "Programs", "OpenCode", "OpenCode.exe"));
  }
  if (env.PROGRAMFILES !== undefined) {
    candidates.push(join(env.PROGRAMFILES, "OpenCode", "OpenCode.exe"));
  }
  if (env["PROGRAMFILES(X86)"] !== undefined) {
    candidates.push(join(env["PROGRAMFILES(X86)"], "OpenCode", "OpenCode.exe"));
  }
  return candidates;
}

export function detectDesktopCommand(options: DetectDesktopOptions = {}): DesktopCommandDetection {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const configured = options.command?.trim();

  if (configured !== undefined && configured.length > 0) {
    if (looksLikePath(configured)) {
      return isFile(configured)
        ? { command: configured, source: "configured" }
        : { source: "none" };
    }
    const onPath = findExecutableOnPath([configured], { env, platform });
    return onPath === undefined ? { source: "none" } : { command: onPath, source: "configured" };
  }

  if (platform === "win32") {
    for (const candidate of windowsCandidates(env)) {
      if (isFile(candidate)) return { command: candidate, source: "detected" };
    }
    return { source: "none" };
  }

  if (platform === "darwin") {
    const candidate = "/Applications/OpenCode.app/Contents/MacOS/OpenCode";
    if (isFile(candidate)) return { command: candidate, source: "detected" };
    return { source: "none" };
  }

  const onPath = findExecutableOnPath(["opencode-desktop"], { env, platform });
  if (onPath !== undefined) return { command: onPath, source: "detected" };

  const candidate = join(home, ".local", "bin", "opencode-desktop");
  return isFile(candidate) ? { command: candidate, source: "detected" } : { source: "none" };
}

export interface LaunchDesktopOptions {
  readonly command?: string;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly sensitiveEnvNames?: readonly string[];
}

export interface LaunchDesktopResult {
  readonly launched: boolean;
}

/**
 * Launches the Desktop executable with a single deep-link argument. Fixed
 * arguments, no shell, and a scrubbed environment; a successful spawn only
 * means the request was handed to the app, not that navigation completed.
 */
export function launchDesktopDeepLink(
  url: string,
  options: LaunchDesktopOptions = {},
): Promise<LaunchDesktopResult> {
  return new Promise((resolve, reject) => {
    const command = options.command?.trim();
    if (command === undefined || command.length === 0) {
      reject(
        new BridgeError("OpenCode Desktop executable was not found.", {
          code: "DESKTOP_COMMAND_NOT_FOUND",
        }),
      );
      return;
    }

    let child: ChildProcess;
    try {
      child = spawn(command, [url], {
        shell: false,
        windowsHide: true,
        detached: true,
        stdio: "ignore",
        env: createAgentEnvironment(options.env ?? process.env, options.sensitiveEnvNames ?? []),
      });
    } catch (error) {
      reject(
        new BridgeError("OpenCode Desktop could not be started.", {
          code: "DESKTOP_LAUNCH_FAILED",
          cause: error,
        }),
      );
      return;
    }

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve({ launched: true });
    }, options.timeoutMs ?? 5_000);
    timer.unref?.();

    child.once("error", (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new BridgeError(
          isErrnoError(error, "ENOENT")
            ? "OpenCode Desktop executable was not found."
            : "OpenCode Desktop could not be started.",
          {
            code: isErrnoError(error, "ENOENT")
              ? "DESKTOP_COMMAND_NOT_FOUND"
              : "DESKTOP_LAUNCH_FAILED",
            cause: error,
          },
        ),
      );
    });

    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.unref();
      resolve({ launched: true });
    });
  });
}

export function desktopExecutableExists(command: string | undefined): boolean {
  if (command === undefined || command.trim().length === 0) return false;
  return existsSync(command);
}
