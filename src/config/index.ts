import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ConfigError, errorMessage, isErrnoError } from "../shared/errors.js";
import type { LogLevel } from "../shared/logger.js";
import { configPath, type PathContext } from "./paths.js";
import {
  type BridgeConfig,
  createDefaultConfig,
  createInitialConfig,
  parseConfig,
} from "./schema.js";

export type ConfigContext = PathContext;

const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];

function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

/**
 * Applies `AGENT_BRIDGE_HOST`, `AGENT_BRIDGE_PORT` and
 * `AGENT_BRIDGE_LOG_LEVEL` on top of a parsed config, then re-validates the
 * result so env overrides cannot bypass the loopback-only rule.
 */
export function applyEnvOverrides(
  config: BridgeConfig,
  env: NodeJS.ProcessEnv = process.env,
): BridgeConfig {
  const host = env.AGENT_BRIDGE_HOST?.trim();
  const portValue = env.AGENT_BRIDGE_PORT?.trim();
  const levelValue = env.AGENT_BRIDGE_LOG_LEVEL?.trim();

  if (!host && !portValue && !levelValue) return config;

  const next: BridgeConfig = {
    ...config,
    server: { ...config.server },
    logging: { ...config.logging },
  };

  if (host) next.server.host = host;

  if (portValue) {
    if (!/^\d+$/.test(portValue)) {
      throw new ConfigError("AGENT_BRIDGE_PORT must be an integer between 1 and 65535.");
    }
    const port = Number(portValue);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new ConfigError("AGENT_BRIDGE_PORT must be an integer between 1 and 65535.");
    }
    next.server.port = port;
  }

  if (levelValue) {
    if (!isLogLevel(levelValue)) {
      throw new ConfigError("AGENT_BRIDGE_LOG_LEVEL must be one of: debug, info, warn, error.");
    }
    next.logging.level = levelValue;
  }

  return parseConfig(next);
}

function readConfigText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (isErrnoError(error, "ENOENT")) {
      throw new ConfigError(`Config not found at ${path}. Run "agent-bridge init" to create it.`, {
        cause: error,
      });
    }
    throw new ConfigError(`Could not read config at ${path}: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

export interface LoadConfigOptions {
  /** Set to false for config edits so env overrides are never persisted. */
  readonly applyEnv?: boolean;
}

/**
 * Reads and parses the config file without applying environment overrides or
 * writing anything back. Versions 1-5 are migrated to version 6 in memory.
 */
export function loadConfigFile(context: ConfigContext = {}): BridgeConfig {
  const path = configPath(context);
  const text = readConfigText(path);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`Config file at ${path} is not valid JSON.`, { cause: error });
  }

  return parseConfig(parsed);
}

export function loadConfig(
  context: ConfigContext = {},
  options: LoadConfigOptions = {},
): BridgeConfig {
  const config = loadConfigFile(context);
  if (options.applyEnv === false) return config;
  return applyEnvOverrides(config, context.env ?? process.env);
}

export interface InitConfigOptions {
  readonly force?: boolean;
}

export interface InitConfigResult {
  readonly path: string;
  readonly config: BridgeConfig;
}

/**
 * Creates a default config file with owner-only permissions (best effort on
 * Windows). Refuses to replace an existing file unless `force` is set.
 */
export function initConfig(
  context: ConfigContext = {},
  options: InitConfigOptions = {},
): InitConfigResult {
  const path = configPath(context);

  if (!options.force && existsSync(path)) {
    throw new ConfigError(`Config already exists at ${path}. Use --force to overwrite it.`);
  }

  const config = createInitialConfig();
  const directory = dirname(path);

  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new ConfigError(
      `Could not create config directory ${directory}: ${errorMessage(error)}`,
      { cause: error },
    );
  }

  try {
    writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: options.force ? "w" : "wx",
    });
  } catch (error) {
    if (isErrnoError(error, "EEXIST")) {
      throw new ConfigError(`Config already exists at ${path}. Use --force to overwrite it.`, {
        cause: error,
      });
    }
    throw new ConfigError(`Could not write config at ${path}: ${errorMessage(error)}`, {
      cause: error,
    });
  }

  return { path, config };
}

/**
 * Validates and writes a version 6 config atomically: a temporary file in the
 * config directory is renamed over the target. Windows `rename` replaces an
 * existing file, and the temporary file is created with owner-only permissions
 * as a best effort. Returns the config path.
 */
export function saveConfig(config: BridgeConfig, context: ConfigContext = {}): string {
  const validated = parseConfig(config);
  const path = configPath(context);
  const directory = dirname(path);

  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new ConfigError(
      `Could not create config directory ${directory}: ${errorMessage(error)}`,
      { cause: error },
    );
  }

  const temporaryPath = join(
    directory,
    `.config-${process.pid}-${randomBytes(8).toString("hex")}.tmp`,
  );

  try {
    writeFileSync(temporaryPath, `${JSON.stringify(validated, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporaryPath, path);
  } catch (error) {
    try {
      rmSync(temporaryPath, { force: true });
    } catch {
      // Best-effort cleanup; the original error is more useful.
    }
    throw new ConfigError(`Could not write config at ${path}: ${errorMessage(error)}`, {
      cause: error,
    });
  }

  return path;
}

export interface ServiceUrls {
  readonly base: string;
  readonly mcp: string;
  readonly health: string;
}

/** Formats a host for inclusion in an HTTP URL, bracketing IPv6 literals. */
export function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed;
  return trimmed.includes(":") ? `[${trimmed}]` : trimmed;
}

export function serviceUrls(config: BridgeConfig, port = config.server.port): ServiceUrls {
  const base = `http://${formatHostForUrl(config.server.host)}:${port}`;
  return {
    base,
    mcp: `${base}/mcp`,
    health: `${base}/health`,
  };
}

export { configPath, resolveConfigHome } from "./paths.js";
export type {
  AgentsConfig,
  ApprovalConfig,
  BridgeConfig,
  OpenCodeAgentConfig,
  OpenCodeDesktopConfig,
  PermissionPolicy,
  SecurityConfig,
  WorkspaceConfig,
  WorkspacePermissionsConfig,
  WorkspacePermissionsV5,
} from "./schema.js";
export {
  createDefaultApprovalsConfig,
  createDefaultConfig,
  createDefaultOpenCodeAgentConfig,
  createInitialConfig,
  createDefaultSecurityConfig,
  DEFAULT_APPROVAL_TTL_SECONDS,
  DEFAULT_BLOCKED_PATHS,
  DEFAULT_IGNORED_DIRECTORIES,
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_BATCH_CHANGES,
  DEFAULT_MAX_CONTEXT_BYTES,
  MAX_APPROVAL_TTL_SECONDS,
  MIN_APPROVAL_TTL_SECONDS,
} from "./schema.js";
