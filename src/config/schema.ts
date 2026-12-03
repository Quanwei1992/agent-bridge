import { posix, win32 } from "node:path";
import * as z from "zod/v4";
import { ConfigError } from "../shared/errors.js";

export const CONFIG_VERSION = 4;
export const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1", "[::1]"] as const;

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const WORKSPACE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const DEFAULT_BLOCKED_PATHS = [".env", ".env.*", ".git", "**/*.pem", "**/*.key"] as const;

export const DEFAULT_IGNORED_DIRECTORIES = [
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".next",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  "vendor",
] as const;

function isLoopbackHost(host: string): boolean {
  return (LOOPBACK_HOSTS as readonly string[]).includes(host);
}

function isHttpProxyUrl(value: string): boolean {
  if (value === "") return true;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  return url.hostname.length > 0;
}

function isAbsolutePathAnyPlatform(value: string): boolean {
  return posix.isAbsolute(value) || win32.isAbsolute(value) || /^[A-Za-z]:/.test(value);
}

const hostSchema = z
  .string()
  .trim()
  .min(1, "server.host must not be empty")
  .refine(isLoopbackHost, {
    message: `server.host must be a loopback address (${LOOPBACK_HOSTS.join(", ")})`,
  });

const allowedHostsSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1, "allowed host entries must not be empty")
      .refine((value) => !value.includes("*"), "wildcard hosts are not allowed")
      .refine((value) => !value.includes("://"), "allowed hosts must be hostnames, not URLs"),
  )
  .min(1, "server.allowedHosts must contain at least one entry");

const envNameSchema = z
  .string()
  .trim()
  .regex(ENV_NAME_PATTERN, "must be an environment variable name, not a secret value");

export const serverConfigSchema = z
  .object({
    host: hostSchema.default("127.0.0.1"),
    port: z.number().int().min(1).max(65_535).default(8765),
    allowedHosts: allowedHostsSchema.default(["localhost", "127.0.0.1", "[::1]"]),
    authTokenEnv: envNameSchema.default("AGENT_BRIDGE_HTTP_TOKEN"),
  })
  .strict();

/** Shape written by Phase 0-2 (`version: 1`..`3`). Kept only for migration. */
export const tunnelConfigV3Schema = z
  .object({
    provider: z.literal("openai").default("openai"),
    enabled: z.boolean().default(false),
    tunnelId: z.string().default(""),
    runtimeKeyEnv: envNameSchema.default("OPENAI_TUNNEL_RUNTIME_KEY"),
    proxy: z
      .string()
      .default("")
      .refine(isHttpProxyUrl, "tunnel.proxy must be an http(s) URL without credentials"),
  })
  .strict();

export const tunnelConfigSchema = z
  .object({
    provider: z.literal("openai").default("openai"),
    enabled: z.boolean().default(false),
    tunnelId: z
      .string()
      .trim()
      .max(512, "tunnel.tunnelId must be at most 512 characters")
      .default(""),
    runtimeKey: z
      .string()
      .trim()
      .max(8192, "tunnel.runtimeKey must be at most 8192 characters")
      .refine((value) => !value.includes("\0"), "tunnel.runtimeKey must not contain NUL")
      .default(""),
    command: z
      .string()
      .trim()
      .min(1, "tunnel.command must not be empty")
      .max(4096, "tunnel.command must be at most 4096 characters")
      .refine((value) => !value.includes("\0"), "tunnel.command must not contain NUL")
      .default("tunnel-client"),
    proxy: z
      .string()
      .default("")
      .refine(isHttpProxyUrl, "tunnel.proxy must be an http(s) URL without credentials"),
  })
  .strict();

export const loggingConfigSchema = z
  .object({
    level: z.enum(["debug", "info", "warn", "error"]).default("info"),
  })
  .strict();

const permissionPolicySchema = z.enum(["allow", "deny"]);

const filesystemPermissionsSchema = z
  .object({
    read: permissionPolicySchema.default("allow"),
    write: permissionPolicySchema.default("deny"),
  })
  .strict();

const gitPermissionsSchema = z
  .object({
    read: permissionPolicySchema.default("allow"),
  })
  .strict();

const workspacePermissionsV2Schema = z
  .object({
    filesystem: filesystemPermissionsSchema.default(() => ({
      read: "allow" as const,
      write: "deny" as const,
    })),
    git: gitPermissionsSchema.default(() => ({ read: "allow" as const })),
  })
  .strict()
  .default(() => ({
    filesystem: { read: "allow" as const, write: "deny" as const },
    git: { read: "allow" as const },
  }));

export const workspacePermissionsSchema = z
  .object({
    filesystem: filesystemPermissionsSchema.default(() => ({
      read: "allow" as const,
      write: "deny" as const,
    })),
    git: gitPermissionsSchema.default(() => ({ read: "allow" as const })),
    agent: z
      .object({
        run: permissionPolicySchema.default("deny"),
      })
      .strict()
      .default(() => ({ run: "deny" as const })),
  })
  .strict()
  .default(() => ({
    filesystem: { read: "allow" as const, write: "deny" as const },
    git: { read: "allow" as const },
    agent: { run: "deny" as const },
  }));

export function createDefaultOpenCodeAgentConfig(): OpenCodeAgentConfig {
  return {
    enabled: false,
    command: "opencode",
    model: "",
    mode: "plan",
    timeoutMs: 600_000,
    maxOutputBytes: 1_048_576,
    maxConcurrent: 1,
  };
}

export const openCodeAgentConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    command: z
      .string()
      .trim()
      .min(1, "agents.opencode.command must not be empty")
      .max(4096, "agents.opencode.command must be at most 4096 characters")
      .refine(
        (value) => !value.includes("\0"),
        "agents.opencode.command must not contain NUL characters",
      )
      .default("opencode"),
    model: z
      .string()
      .trim()
      .max(200, "agents.opencode.model must be at most 200 characters")
      .refine(
        (value) => !value.includes("\0"),
        "agents.opencode.model must not contain NUL characters",
      )
      .default(""),
    mode: z.enum(["plan", "build"]).default("plan"),
    timeoutMs: z.number().int().min(10_000).max(1_800_000).default(600_000),
    maxOutputBytes: z.number().int().min(1024).max(4_194_304).default(1_048_576),
    maxConcurrent: z.number().int().min(1).max(4).default(1),
  })
  .strict();

export const agentsConfigSchema = z
  .object({
    opencode: openCodeAgentConfigSchema.default(createDefaultOpenCodeAgentConfig),
  })
  .strict()
  .default(() => ({ opencode: createDefaultOpenCodeAgentConfig() }));

const workspaceIdSchema = z
  .string()
  .regex(
    WORKSPACE_ID_PATTERN,
    "workspace id must match ^[a-z0-9][a-z0-9_-]{0,63}$ (lowercase letters, digits, - and _)",
  );

const workspaceNameSchema = z
  .string()
  .trim()
  .min(1, "workspace name must not be empty")
  .max(100, "workspace name must be at most 100 characters")
  .optional();

const workspacePathSchema = z
  .string()
  .trim()
  .min(1, "workspace path must not be empty")
  .max(4096, "workspace path must be at most 4096 characters")
  .refine((value) => !value.includes("\0"), "workspace path must not contain NUL characters");

export const workspaceConfigSchema = z
  .object({
    id: workspaceIdSchema,
    name: workspaceNameSchema,
    path: workspacePathSchema,
    permissions: workspacePermissionsSchema,
  })
  .strict();

const workspaceConfigV2Schema = z
  .object({
    id: workspaceIdSchema,
    name: workspaceNameSchema,
    path: workspacePathSchema,
    permissions: workspacePermissionsV2Schema,
  })
  .strict();

const blockedPathPatternSchema = z
  .string()
  .trim()
  .min(1, "security.blockedPaths entries must not be empty")
  .max(200, "security.blockedPaths entries must be at most 200 characters")
  .refine(
    (value) => !value.includes("\0"),
    "security.blockedPaths entries must not contain NUL characters",
  )
  .refine(
    (value) => !isAbsolutePathAnyPlatform(value),
    "security.blockedPaths entries must be relative glob patterns",
  )
  .refine(
    (value) => !value.startsWith("!"),
    "negated security.blockedPaths patterns are not supported",
  )
  .refine(
    (value) => !value.split(/[\\/]+/).includes(".."),
    "security.blockedPaths entries must not contain '..' segments",
  );

const ignoredDirectorySchema = z
  .string()
  .trim()
  .min(1, "security.ignoredDirectories entries must not be empty")
  .max(255, "security.ignoredDirectories entries must be at most 255 characters")
  .refine(
    (value) => !value.includes("/") && !value.includes("\\"),
    "security.ignoredDirectories entries must be directory names, not paths",
  )
  .refine(
    (value) => value !== "." && value !== "..",
    "security.ignoredDirectories entries must not be '.' or '..'",
  )
  .refine(
    (value) => !value.includes("\0"),
    "security.ignoredDirectories entries must not contain NUL characters",
  );

export const securityConfigSchema = z
  .object({
    allowOutsideWorkspace: z
      .boolean()
      .default(false)
      .refine((value) => value === false, "security.allowOutsideWorkspace must be false"),
    blockedPaths: z
      .array(blockedPathPatternSchema)
      .max(100, "security.blockedPaths must contain at most 100 entries")
      .default(() => [...DEFAULT_BLOCKED_PATHS]),
    ignoredDirectories: z
      .array(ignoredDirectorySchema)
      .max(100, "security.ignoredDirectories must contain at most 100 entries")
      .default(() => [...DEFAULT_IGNORED_DIRECTORIES]),
    maxFileBytes: z.number().int().min(1024).max(8_388_608).default(1_048_576),
    maxOutputBytes: z.number().int().min(1024).max(1_048_576).default(262_144),
    maxSearchResults: z.number().int().min(1).max(500).default(100),
    maxTreeEntries: z.number().int().min(1).max(2000).default(500),
  })
  .strict();

/** Shape written by Phase 0 (`version: 1`). Kept only for migration. */
const bridgeConfigV1Schema = z
  .object({
    version: z.literal(1),
    server: serverConfigSchema.default(() => ({
      host: "127.0.0.1",
      port: 8765,
      allowedHosts: ["localhost", "127.0.0.1", "[::1]"],
      authTokenEnv: "AGENT_BRIDGE_HTTP_TOKEN",
    })),
    tunnel: tunnelConfigV3Schema.default(() => ({
      provider: "openai" as const,
      enabled: false,
      tunnelId: "",
      runtimeKeyEnv: "OPENAI_TUNNEL_RUNTIME_KEY",
      proxy: "",
    })),
    logging: loggingConfigSchema.default(() => ({ level: "info" as const })),
  })
  .strict();

/** Shape written by Phase 1 (`version: 2`). Kept only for migration. */
const bridgeConfigV2Schema = z
  .object({
    version: z.literal(2),
    server: serverConfigSchema.default(() => ({
      host: "127.0.0.1",
      port: 8765,
      allowedHosts: ["localhost", "127.0.0.1", "[::1]"],
      authTokenEnv: "AGENT_BRIDGE_HTTP_TOKEN",
    })),
    tunnel: tunnelConfigV3Schema.default(() => ({
      provider: "openai" as const,
      enabled: false,
      tunnelId: "",
      runtimeKeyEnv: "OPENAI_TUNNEL_RUNTIME_KEY",
      proxy: "",
    })),
    workspaces: z.array(workspaceConfigV2Schema).default(() => []),
    security: securityConfigSchema.default(() => createDefaultSecurityConfig()),
    logging: loggingConfigSchema.default(() => ({ level: "info" as const })),
  })
  .strict()
  .superRefine((config, context) => {
    const seen = new Set<string>();
    for (const [index, workspace] of config.workspaces.entries()) {
      if (seen.has(workspace.id)) {
        context.addIssue({
          code: "custom",
          message: `workspace id "${workspace.id}" is duplicated`,
          path: ["workspaces", index, "id"],
        });
      }
      seen.add(workspace.id);
    }
  });

/** Shape written by Phase 2 (`version: 3`). Kept only for migration. */
const bridgeConfigV3Schema = z
  .object({
    version: z.literal(3),
    server: serverConfigSchema.default(() => ({
      host: "127.0.0.1",
      port: 8765,
      allowedHosts: ["localhost", "127.0.0.1", "[::1]"],
      authTokenEnv: "AGENT_BRIDGE_HTTP_TOKEN",
    })),
    tunnel: tunnelConfigV3Schema.default(() => ({
      provider: "openai" as const,
      enabled: false,
      tunnelId: "",
      runtimeKeyEnv: "OPENAI_TUNNEL_RUNTIME_KEY",
      proxy: "",
    })),
    agents: agentsConfigSchema.default(() => ({
      opencode: createDefaultOpenCodeAgentConfig(),
    })),
    workspaces: z.array(workspaceConfigSchema).default(() => []),
    security: securityConfigSchema.default(() => createDefaultSecurityConfig()),
    logging: loggingConfigSchema.default(() => ({ level: "info" as const })),
  })
  .strict()
  .superRefine((config, context) => {
    const seen = new Set<string>();
    for (const [index, workspace] of config.workspaces.entries()) {
      if (seen.has(workspace.id)) {
        context.addIssue({
          code: "custom",
          message: `workspace id "${workspace.id}" is duplicated`,
          path: ["workspaces", index, "id"],
        });
      }
      seen.add(workspace.id);
    }
  });

export const bridgeConfigSchema = z
  .object({
    version: z.literal(CONFIG_VERSION),
    server: serverConfigSchema.default(() => ({
      host: "127.0.0.1",
      port: 8765,
      allowedHosts: ["localhost", "127.0.0.1", "[::1]"],
      authTokenEnv: "AGENT_BRIDGE_HTTP_TOKEN",
    })),
    tunnel: tunnelConfigSchema.default(() => ({
      provider: "openai" as const,
      enabled: false,
      tunnelId: "",
      runtimeKey: "",
      command: "tunnel-client",
      proxy: "",
    })),
    agents: agentsConfigSchema.default(() => ({
      opencode: createDefaultOpenCodeAgentConfig(),
    })),
    workspaces: z.array(workspaceConfigSchema).default(() => []),
    security: securityConfigSchema.default(() => createDefaultSecurityConfig()),
    logging: loggingConfigSchema.default(() => ({ level: "info" as const })),
  })
  .strict()
  .superRefine((config, context) => {
    const seen = new Set<string>();
    for (const [index, workspace] of config.workspaces.entries()) {
      if (seen.has(workspace.id)) {
        context.addIssue({
          code: "custom",
          message: `workspace id "${workspace.id}" is duplicated`,
          path: ["workspaces", index, "id"],
        });
      }
      seen.add(workspace.id);
    }
  });

export type BridgeConfig = z.output<typeof bridgeConfigSchema>;
export type ServerConfig = z.output<typeof serverConfigSchema>;
export type TunnelConfig = z.output<typeof tunnelConfigSchema>;
export type LoggingConfig = z.output<typeof loggingConfigSchema>;
export type SecurityConfig = z.output<typeof securityConfigSchema>;
export type WorkspacePermissionsConfig = z.output<typeof workspacePermissionsSchema>;
export type WorkspaceConfig = z.output<typeof workspaceConfigSchema>;
export type OpenCodeAgentConfig = z.output<typeof openCodeAgentConfigSchema>;
export type AgentsConfig = z.output<typeof agentsConfigSchema>;

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

function invalidConfig(error: z.ZodError): ConfigError {
  return new ConfigError(`Invalid Agent Bridge config: ${formatIssues(error)}`);
}

export function createDefaultSecurityConfig(): SecurityConfig {
  return securityConfigSchema.parse({});
}

function migrateTunnelFromV3(tunnel: z.output<typeof tunnelConfigV3Schema>): TunnelConfig {
  return {
    provider: tunnel.provider,
    enabled: tunnel.enabled,
    tunnelId: tunnel.tunnelId,
    runtimeKey: "",
    command: "tunnel-client",
    proxy: tunnel.proxy,
  };
}

/**
 * Parses a config object. Version 4 is current; version 1, 2 and 3 files are
 * migrated to version 4 in memory (the file on disk is left untouched).
 * Unknown or missing versions fail clearly.
 */
export function parseConfig(input: unknown): BridgeConfig {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ConfigError("Invalid Agent Bridge config: expected a JSON object.");
  }

  const version = (input as { version?: unknown }).version;
  if (version === undefined) {
    throw new ConfigError(
      `Invalid Agent Bridge config: missing "version" field (expected ${CONFIG_VERSION}).`,
    );
  }

  if (version === 1) {
    const legacy = bridgeConfigV1Schema.safeParse(input);
    if (!legacy.success) throw invalidConfig(legacy.error);

    return {
      version: CONFIG_VERSION,
      server: legacy.data.server,
      tunnel: migrateTunnelFromV3(legacy.data.tunnel),
      agents: { opencode: createDefaultOpenCodeAgentConfig() },
      workspaces: [],
      security: createDefaultSecurityConfig(),
      logging: legacy.data.logging,
    };
  }

  if (version === 2) {
    const legacy = bridgeConfigV2Schema.safeParse(input);
    if (!legacy.success) throw invalidConfig(legacy.error);

    return {
      version: CONFIG_VERSION,
      server: legacy.data.server,
      tunnel: migrateTunnelFromV3(legacy.data.tunnel),
      agents: { opencode: createDefaultOpenCodeAgentConfig() },
      workspaces: legacy.data.workspaces.map((workspace) => ({
        ...workspace,
        permissions: {
          ...workspace.permissions,
          agent: { run: "deny" as const },
        },
      })),
      security: legacy.data.security,
      logging: legacy.data.logging,
    };
  }

  if (version === 3) {
    const legacy = bridgeConfigV3Schema.safeParse(input);
    if (!legacy.success) throw invalidConfig(legacy.error);

    return {
      version: CONFIG_VERSION,
      server: legacy.data.server,
      tunnel: migrateTunnelFromV3(legacy.data.tunnel),
      agents: legacy.data.agents,
      workspaces: legacy.data.workspaces,
      security: legacy.data.security,
      logging: legacy.data.logging,
    };
  }

  if (version !== CONFIG_VERSION) {
    throw new ConfigError(
      `Unsupported Agent Bridge config version: ${String(version)}. Expected version ${CONFIG_VERSION} (versions 1, 2 and 3 are migrated automatically).`,
    );
  }

  const result = bridgeConfigSchema.safeParse(input);
  if (!result.success) throw invalidConfig(result.error);
  return result.data;
}

export function createDefaultConfig(): BridgeConfig {
  return parseConfig({ version: CONFIG_VERSION });
}
