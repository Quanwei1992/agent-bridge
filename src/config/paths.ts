import { homedir } from "node:os";
import { type PlatformPath, posix, win32 } from "node:path";

export const APP_DIR_NAME = "agent-bridge";
export const CONFIG_FILE_NAME = "config.json";
export const TUNNEL_HEALTH_FILE_NAME = "tunnel-health.url";

/**
 * Injection points that make path resolution testable on any host platform.
 */
export interface PathContext {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
}

function pathFor(platform: NodeJS.Platform): PlatformPath {
  return platform === "win32" ? win32 : posix;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Resolves the Agent Bridge data directory:
 *
 * - `AGENT_BRIDGE_HOME` override when set
 * - Windows: `%APPDATA%\agent-bridge` (fallback `~/AppData/Roaming`)
 * - macOS: `~/Library/Application Support/agent-bridge`
 * - Linux: `$XDG_DATA_HOME/agent-bridge` (absolute values only) or
 *   `~/.local/share/agent-bridge`
 */
export function resolveConfigHome(context: PathContext = {}): string {
  const platform = context.platform ?? process.platform;
  const env = context.env ?? process.env;
  const paths = pathFor(platform);

  const override = nonEmpty(env.AGENT_BRIDGE_HOME);
  if (override !== undefined) return override;

  const home = context.home ?? homedir();

  if (platform === "win32") {
    const appData = nonEmpty(env.APPDATA);
    const base = appData ?? paths.join(home, "AppData", "Roaming");
    return paths.join(base, APP_DIR_NAME);
  }

  if (platform === "darwin") {
    return paths.join(home, "Library", "Application Support", APP_DIR_NAME);
  }

  const xdgDataHome = nonEmpty(env.XDG_DATA_HOME);
  const base =
    xdgDataHome !== undefined && paths.isAbsolute(xdgDataHome)
      ? xdgDataHome
      : paths.join(home, ".local", "share");
  return paths.join(base, APP_DIR_NAME);
}

export function configPath(context: PathContext = {}): string {
  const platform = context.platform ?? process.platform;
  return pathFor(platform).join(resolveConfigHome(context), CONFIG_FILE_NAME);
}

/**
 * Runtime file written by `tunnel-client --health.url-file`. It contains the
 * loopback health base URL for the current tunnel-client process.
 */
export function tunnelHealthUrlPath(context: PathContext = {}): string {
  const platform = context.platform ?? process.platform;
  return pathFor(platform).join(resolveConfigHome(context), TUNNEL_HEALTH_FILE_NAME);
}
