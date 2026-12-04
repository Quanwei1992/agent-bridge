import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveConfigHome } from "../config/paths.js";

export type TunnelClientSource = "configured" | "bundled" | "installed" | "path";

export interface TunnelClientLocation {
  readonly path: string;
  readonly source: TunnelClientSource;
}

export interface ResolveTunnelCommandOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
  readonly exists?: (path: string) => boolean;
}

const DEFAULT_COMMAND = "tunnel-client";

function executableName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "tunnel-client.exe" : "tunnel-client";
}

/**
 * Resolves the default tunnel-client command to a bundled or locally installed
 * executable before falling back to PATH. An explicitly configured command is
 * always kept as-is so an operator can point at a custom build.
 */
export function resolveTunnelCommand(
  command: string,
  options: ResolveTunnelCommandOptions = {},
): TunnelClientLocation {
  if (command !== DEFAULT_COMMAND) {
    return { path: command, source: "configured" };
  }

  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const exists = options.exists ?? existsSync;
  const name = executableName(platform);

  const bundled = join(dirname(execPath), name);
  if (exists(bundled)) return { path: bundled, source: "bundled" };

  const installed = join(resolveConfigHome({ env }), "bin", name);
  if (exists(installed)) return { path: installed, source: "installed" };

  return { path: command, source: "path" };
}
