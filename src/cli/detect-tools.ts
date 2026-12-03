import { type Dirent, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export interface DetectToolsOptions {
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

function pathDirs(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATH ?? env.Path ?? "";
  return raw.split(delimiter).filter((entry) => entry.trim().length > 0);
}

/**
 * Finds a directly spawnable executable on PATH. Windows `.cmd`/`.bat` shims are
 * intentionally skipped because agent-bridge starts processes with shell: false.
 */
export function findExecutableOnPath(
  names: readonly string[],
  options: DetectToolsOptions = {},
): string | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const extensions = platform === "win32" ? [".exe", ""] : [""];

  for (const directory of pathDirs(env)) {
    for (const name of names) {
      const candidates =
        platform === "win32" && !name.toLowerCase().endsWith(".exe")
          ? extensions.map((extension) => `${name}${extension}`)
          : [name];
      for (const candidate of candidates) {
        const fullPath = join(directory, candidate);
        if (isFile(fullPath)) return fullPath;
      }
    }
  }

  return undefined;
}

function newestFileInVersionDirectories(root: string, filename: string): string | undefined {
  if (!existsSync(root)) return undefined;

  let newest: { path: string; mtimeMs: number } | undefined;
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return undefined;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = join(root, entry.name, filename);
    if (!isFile(candidate)) continue;
    const mtimeMs = statSync(candidate).mtimeMs;
    if (newest === undefined || mtimeMs > newest.mtimeMs) newest = { path: candidate, mtimeMs };
  }

  return newest?.path;
}

/** Finds the OpenCode CLI from PATH or the desktop app's versioned CLI directory. */
export function findOpenCodeCli(options: DetectToolsOptions = {}): string | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();

  const onPath = findExecutableOnPath(["opencode-cli", "opencode"], {
    env,
    platform,
  });
  if (onPath !== undefined) return onPath;

  const roots: string[] = [];
  if (platform === "win32") {
    if (env.APPDATA !== undefined) {
      roots.push(join(env.APPDATA, "ai.opencode.desktop", "cli"));
    }
    if (env.LOCALAPPDATA !== undefined) {
      roots.push(join(env.LOCALAPPDATA, "Programs", "ai.opencode.desktop", "cli"));
    }
  } else if (platform === "darwin") {
    roots.push(join(home, "Library", "Application Support", "ai.opencode.desktop", "cli"));
  } else {
    roots.push(join(home, ".config", "ai.opencode.desktop", "cli"));
  }

  const filename = platform === "win32" ? "opencode-cli.exe" : "opencode-cli";
  for (const root of roots) {
    const detected = newestFileInVersionDirectories(root, filename);
    if (detected !== undefined) return detected;
  }

  return undefined;
}
