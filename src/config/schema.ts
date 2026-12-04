import { posix, win32 } from "node:path";
import * as z from "zod/v4";
import { ConfigError } from "../shared/errors.js";

export const CONFIG_VERSION = 6;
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

export const DEFAULT_APPROVAL_TTL_SECONDS = 300;
export const MIN_APPROVAL_TTL_SECONDS = 30;
export const MAX_APPROVAL_TTL_SECONDS = 3600;

export const DEFAULT_MAX_BATCH_CHANGES = 50;
export const DEFAULT_MAX_BATCH_BYTES = 4_194_304;
export const DEFAULT_MAX_CONTEXT_BYTES = 65_536;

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

function isLoopbackServerUrl(value: string): boolean {
  if (value === "") return true;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  if (url.pathname !== "" && url.pathname !== "/") return false;
  if (url.search !== "" || url.hash !== "") return false;

  const host = url.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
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

/** Current permission policy. `approval` means the owner must approve once. */
const permissionPolicySchema = z.enum(["allow", "deny", "approval"]);

/** Reads have no approval flow; keep them explicit allow/deny. */
const directReadPolicySchema = z.enum(["allow", "deny"]);

/** Frozen v2/v3/v4 permission policy. `approval` did not exist before v5. */
const legacyPermissionPolicySchema = z.enum(["allow", "deny"]);

const filesystemPermissionsV4Schema = z
  .object({
    read: legacyPermissionPolicySchema.default("allow"),
    write: legacyPermissionPolicySchema.default("deny"),
  })
  .strict();

const gitPermissionsV4Schema = z
  .object({
    read: legacyPermissionPolicySchema.default("allow"),
  })
  .strict();

/**
 * Frozen v4 workspace permissions. Do not add v5 actions here: a v4 file must
 * not silently accept `copy`, `stage`, `plan` or other v5-only fields.
 */
const workspacePermissionsV4Schema = z
  .object({
    filesystem: filesystemPermissionsV4Schema.default(() => ({
      read: "allow" as const,
      write: "deny" as const,
    })),
    git: gitPermissionsV4Schema.default(() => ({ read: "allow" as const })),
    agent: z
      .object({
        run: legacyPermissionPolicySchema.default("deny"),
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

const workspacePermissionsV2Schema = z
  .object({
    filesystem: filesystemPermissionsV4Schema.default(() => ({
      read: "allow" as const,
      write: "deny" as const,
    })),
    git: gitPermissionsV4Schema.default(() => ({ read: "allow" as const })),
  })
  .strict()
  .default(() => ({
    filesystem: { read: "allow" as const, write: "deny" as const },
    git: { read: "allow" as const },
  }));

const filesystemPermissionsSchema = z
  .object({
    // Read operations have no approval flow; requireApproval is supported for
    // write/copy/move/delete and the agent/command/artifact groups.
    read: directReadPolicySchema.default("allow"),
    write: permissionPolicySchema.default("deny"),
    copy: permissionPolicySchema.default("deny"),
    move: permissionPolicySchema.default("deny"),
    delete: permissionPolicySchema.default("deny"),
  })
  .strict();

const gitPermissionsSchema = z
  .object({
    read: directReadPolicySchema.default("allow"),
    stage: permissionPolicySchema.default("deny"),
    commit: permissionPolicySchema.default("deny"),
  })
  .strict();

const agentPermissionsSchema = z
  .object({
    plan: permissionPolicySchema.default("deny"),
    build: permissionPolicySchema.default("deny"),
  })
  .strict();

const commandPermissionsSchema = z
  .object({
    profiles: permissionPolicySchema.default("deny"),
    arbitrary: permissionPolicySchema
      .refine((value) => value === "deny", {
        message: "workspace command.arbitrary must be denied",
      })
      .default("deny"),
  })
  .strict();

const artifactPermissionsSchema = z
  .object({
    read: directReadPolicySchema.default("allow"),
    upload: permissionPolicySchema.default("deny"),
  })
  .strict();

const desktopPermissionsSchema = z
  .object({
    create: permissionPolicySchema.default("deny"),
    draft: permissionPolicySchema.default("deny"),
    open: permissionPolicySchema.default("deny"),
    read: directReadPolicySchema.default("deny"),
  })
  .strict();

function createDefaultDesktopPermissions(): DesktopPermissionsConfig {
  return { create: "deny", draft: "deny", open: "deny", read: "deny" };
}

function createDefaultWorkspacePermissionsV5(): WorkspacePermissionsV5 {
  return {
    filesystem: { read: "allow", write: "deny", copy: "deny", move: "deny", delete: "deny" },
    git: { read: "allow", stage: "deny", commit: "deny" },
    agent: { plan: "deny", build: "deny" },
    command: { profiles: "deny", arbitrary: "deny" },
    artifact: { read: "allow", upload: "deny" },
  };
}

function createDefaultWorkspacePermissions(): WorkspacePermissionsConfig {
  return {
    ...createDefaultWorkspacePermissionsV5(),
    desktop: createDefaultDesktopPermissions(),
  };
}

const workspacePermissionsBaseSchema = z
  .object({
    filesystem: filesystemPermissionsSchema.default(() => ({
      read: "allow" as const,
      write: "deny" as const,
      copy: "deny" as const,
      move: "deny" as const,
      delete: "deny" as const,
    })),
    git: gitPermissionsSchema.default(() => ({
      read: "allow" as const,
      stage: "deny" as const,
      commit: "deny" as const,
    })),
    agent: agentPermissionsSchema.default(() => ({
      plan: "deny" as const,
      build: "deny" as const,
    })),
    command: commandPermissionsSchema.default(() => ({
      profiles: "deny" as const,
      arbitrary: "deny" as const,
    })),
    artifact: artifactPermissionsSchema.default(() => ({
      read: "allow" as const,
      upload: "deny" as const,
    })),
  })
  .strict();

/** Frozen v5 workspace permissions. Do not add v6-only desktop fields here. */
export const workspacePermissionsV5Schema = workspacePermissionsBaseSchema.default(
  createDefaultWorkspacePermissionsV5,
);

/** Current v6 workspace permissions, adding the Desktop Handoff policy. */
export const workspacePermissionsSchema = workspacePermissionsBaseSchema
  .extend({
    desktop: desktopPermissionsSchema.default(createDefaultDesktopPermissions),
  })
  .strict()
  .default(createDefaultWorkspacePermissions);

export function createDefaultOpenCodeDesktopConfig(): OpenCodeDesktopConfig {
  return {
    enabled: false,
    command: "",
    serverUrl: "",
    serverPasswordEnv: "",
    maxHandoffsPerMinute: 5,
    contentMaxChars: 100_000,
    allowComposerDraftLink: false,
    draftLinkMaxChars: 4_000,
    openTimeoutMs: 5_000,
  };
}

const serverPasswordEnvSchema = z
  .string()
  .trim()
  .max(128)
  .refine(
    (value) => value === "" || ENV_NAME_PATTERN.test(value),
    "agents.opencode.desktop.serverPasswordEnv must be an environment variable name or empty",
  )
  .default("");

export const openCodeDesktopConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    command: z
      .string()
      .trim()
      .max(4096, "agents.opencode.desktop.command must be at most 4096 characters")
      .refine(
        (value) => !value.includes("\0"),
        "agents.opencode.desktop.command must not contain NUL characters",
      )
      .default(""),
    serverUrl: z
      .string()
      .trim()
      .max(2048, "agents.opencode.desktop.serverUrl must be at most 2048 characters")
      .refine(
        (value) => !value.includes("\0"),
        "agents.opencode.desktop.serverUrl must not contain NUL characters",
      )
      .refine(isLoopbackServerUrl, "agents.opencode.desktop.serverUrl must be a loopback HTTP URL")
      .default(""),
    serverPasswordEnv: serverPasswordEnvSchema,
    maxHandoffsPerMinute: z.number().int().min(1).max(60).default(5),
    contentMaxChars: z.number().int().min(1024).max(200_000).default(100_000),
    allowComposerDraftLink: z.boolean().default(false),
    draftLinkMaxChars: z.number().int().min(512).max(8_000).default(4_000),
    openTimeoutMs: z.number().int().min(1_000).max(30_000).default(5_000),
  })
  .strict();

function createDefaultOpenCodeAgentConfigV5(): OpenCodeAgentConfigV5 {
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

export function createDefaultOpenCodeAgentConfig(): OpenCodeAgentConfig {
  return {
    ...createDefaultOpenCodeAgentConfigV5(),
    desktop: createDefaultOpenCodeDesktopConfig(),
  };
}

const openCodeAgentBaseSchema = z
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

/** Frozen v5 OpenCode agent config. Do not add v6 desktop fields here. */
export const openCodeAgentConfigV5Schema = openCodeAgentBaseSchema.default(
  createDefaultOpenCodeAgentConfigV5,
);

export const openCodeAgentConfigSchema = openCodeAgentBaseSchema
  .extend({
    desktop: openCodeDesktopConfigSchema.default(createDefaultOpenCodeDesktopConfig),
  })
  .strict()
  .default(createDefaultOpenCodeAgentConfig);

export const agentsConfigV5Schema = z
  .object({
    opencode: openCodeAgentConfigV5Schema.default(createDefaultOpenCodeAgentConfigV5),
  })
  .strict()
  .default(() => ({ opencode: createDefaultOpenCodeAgentConfigV5() }));

export const agentsConfigSchema = z
  .object({
    opencode: openCodeAgentConfigSchema.default(createDefaultOpenCodeAgentConfig),
  })
  .strict()
  .default(() => ({ opencode: createDefaultOpenCodeAgentConfig() }));

/** Approval requests are stored under the data directory, never configured here. */
export const approvalsConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    ttlSeconds: z
      .number()
      .int()
      .min(MIN_APPROVAL_TTL_SECONDS)
      .max(MAX_APPROVAL_TTL_SECONDS)
      .default(DEFAULT_APPROVAL_TTL_SECONDS),
  })
  .strict();

export function createDefaultApprovalsConfig(): ApprovalConfig {
  return { enabled: true, ttlSeconds: DEFAULT_APPROVAL_TTL_SECONDS };
}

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

/** Frozen v5 workspace config. */
export const workspaceConfigV5Schema = z
  .object({
    id: workspaceIdSchema,
    name: workspaceNameSchema,
    path: workspacePathSchema,
    permissions: workspacePermissionsV5Schema,
  })
  .strict();

/** Current v6 workspace config. */
export const workspaceConfigSchema = z
  .object({
    id: workspaceIdSchema,
    name: workspaceNameSchema,
    path: workspacePathSchema,
    permissions: workspacePermissionsSchema,
  })
  .strict();

const workspaceConfigV4Schema = z
  .object({
    id: workspaceIdSchema,
    name: workspaceNameSchema,
    path: workspacePathSchema,
    permissions: workspacePermissionsV4Schema,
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

export function createDefaultSecurityConfig(): SecurityConfig {
  return {
    allowOutsideWorkspace: false,
    blockedPaths: [...DEFAULT_BLOCKED_PATHS],
    ignoredDirectories: [...DEFAULT_IGNORED_DIRECTORIES],
    maxFileBytes: 1_048_576,
    maxOutputBytes: 262_144,
    maxSearchResults: 100,
    maxTreeEntries: 500,
    maxBatchChanges: DEFAULT_MAX_BATCH_CHANGES,
    maxBatchBytes: DEFAULT_MAX_BATCH_BYTES,
    maxContextBytes: DEFAULT_MAX_CONTEXT_BYTES,
  };
}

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
    maxBatchChanges: z.number().int().min(1).max(200).default(DEFAULT_MAX_BATCH_CHANGES),
    maxBatchBytes: z.number().int().min(1024).max(16_777_216).default(DEFAULT_MAX_BATCH_BYTES),
    maxContextBytes: z.number().int().min(1024).max(1_048_576).default(DEFAULT_MAX_CONTEXT_BYTES),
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
    security: securityConfigSchema.default(createDefaultSecurityConfig),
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
    agents: agentsConfigV5Schema.default(() => ({
      opencode: createDefaultOpenCodeAgentConfigV5(),
    })),
    workspaces: z.array(workspaceConfigV4Schema).default(() => []),
    security: securityConfigSchema.default(createDefaultSecurityConfig),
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

/** Shape written by Phase 2 final slice (`version: 4`). Kept only for migration. */
const bridgeConfigV4Schema = z
  .object({
    version: z.literal(4),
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
    agents: agentsConfigV5Schema.default(() => ({
      opencode: createDefaultOpenCodeAgentConfigV5(),
    })),
    workspaces: z.array(workspaceConfigV4Schema).default(() => []),
    security: securityConfigSchema.default(createDefaultSecurityConfig),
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

/** Shape written by v0.4.0 (`version: 5`). Kept only for migration. */
const bridgeConfigV5Schema = z
  .object({
    version: z.literal(5),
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
    agents: agentsConfigV5Schema.default(() => ({
      opencode: createDefaultOpenCodeAgentConfigV5(),
    })),
    workspaces: z.array(workspaceConfigV5Schema).default(() => []),
    security: securityConfigSchema.default(createDefaultSecurityConfig),
    approvals: approvalsConfigSchema.default(createDefaultApprovalsConfig),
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
    security: securityConfigSchema.default(createDefaultSecurityConfig),
    approvals: approvalsConfigSchema.default(createDefaultApprovalsConfig),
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

export type PermissionPolicy = z.output<typeof permissionPolicySchema>;
export type ApprovalConfig = z.output<typeof approvalsConfigSchema>;
export type BridgeConfig = z.output<typeof bridgeConfigSchema>;
export type ServerConfig = z.output<typeof serverConfigSchema>;
export type TunnelConfig = z.output<typeof tunnelConfigSchema>;
export type LoggingConfig = z.output<typeof loggingConfigSchema>;
export type SecurityConfig = z.output<typeof securityConfigSchema>;
export type DesktopPermissionsConfig = z.output<typeof desktopPermissionsSchema>;
export type WorkspacePermissionsConfig = z.output<typeof workspacePermissionsSchema>;
export type WorkspacePermissionsV5 = z.output<typeof workspacePermissionsV5Schema>;
export type WorkspacePermissionsV4 = z.output<typeof workspacePermissionsV4Schema>;
export type WorkspaceConfig = z.output<typeof workspaceConfigSchema>;
export type WorkspaceConfigV5 = z.output<typeof workspaceConfigV5Schema>;
export type WorkspaceConfigV4 = z.output<typeof workspaceConfigV4Schema>;
export type OpenCodeDesktopConfig = z.output<typeof openCodeDesktopConfigSchema>;
export type OpenCodeAgentConfig = z.output<typeof openCodeAgentConfigSchema>;
export type OpenCodeAgentConfigV5 = z.output<typeof openCodeAgentConfigV5Schema>;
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
 * v4 had one `agent.run` switch and a global OpenCode `mode`. v5 splits agent
 * permissions per mode:
 *
 * - run deny -> plan deny, build deny
 * - run allow + mode plan -> plan allow, build deny
 * - run allow + mode build -> plan allow, build approval (owner-approved default)
 */
function migrateWorkspacePermissionsFromV4(
  permissions: WorkspacePermissionsV4,
  mode: OpenCodeAgentConfig["mode"],
): WorkspacePermissionsConfig {
  const agentAllowed = permissions.agent.run === "allow";

  return {
    filesystem: {
      read: permissions.filesystem.read,
      write: permissions.filesystem.write,
      copy: "deny",
      move: "deny",
      delete: "deny",
    },
    git: {
      read: permissions.git.read,
      stage: "deny",
      commit: "deny",
    },
    agent: {
      plan: agentAllowed ? "allow" : "deny",
      build: agentAllowed ? (mode === "build" ? "approval" : "deny") : "deny",
    },
    command: { profiles: "deny", arbitrary: "deny" },
    artifact: { read: "allow", upload: "deny" },
    desktop: { create: "deny", draft: "deny", open: "deny", read: "deny" },
  };
}

function migrateWorkspacePermissionsFromV5(
  permissions: WorkspacePermissionsV5,
): WorkspacePermissionsConfig {
  return {
    ...permissions,
    desktop: { create: "deny", draft: "deny", open: "deny", read: "deny" },
  };
}

function migrateAgentsFromV5(agents: z.output<typeof agentsConfigV5Schema>): AgentsConfig {
  return {
    opencode: {
      ...agents.opencode,
      desktop: createDefaultOpenCodeDesktopConfig(),
    },
  };
}

/**
 * Parses a config object. Version 6 is current; version 1, 2, 3, 4 and 5 files
 * are migrated to version 6 in memory (the file on disk is left untouched).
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
      approvals: createDefaultApprovalsConfig(),
      logging: legacy.data.logging,
    };
  }

  if (version === 2) {
    const legacy = bridgeConfigV2Schema.safeParse(input);
    if (!legacy.success) throw invalidConfig(legacy.error);

    const agents: AgentsConfig = { opencode: createDefaultOpenCodeAgentConfig() };

    return {
      version: CONFIG_VERSION,
      server: legacy.data.server,
      tunnel: migrateTunnelFromV3(legacy.data.tunnel),
      agents,
      workspaces: legacy.data.workspaces.map((workspace) => ({
        ...workspace,
        permissions: migrateWorkspacePermissionsFromV4(
          {
            filesystem: workspace.permissions.filesystem,
            git: workspace.permissions.git,
            agent: { run: "deny" },
          },
          agents.opencode.mode,
        ),
      })),
      security: legacy.data.security,
      approvals: createDefaultApprovalsConfig(),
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
      agents: migrateAgentsFromV5(legacy.data.agents),
      workspaces: legacy.data.workspaces.map((workspace) => ({
        ...workspace,
        permissions: migrateWorkspacePermissionsFromV4(
          workspace.permissions,
          legacy.data.agents.opencode.mode,
        ),
      })),
      security: legacy.data.security,
      approvals: createDefaultApprovalsConfig(),
      logging: legacy.data.logging,
    };
  }

  if (version === 4) {
    const legacy = bridgeConfigV4Schema.safeParse(input);
    if (!legacy.success) throw invalidConfig(legacy.error);

    return {
      version: CONFIG_VERSION,
      server: legacy.data.server,
      tunnel: legacy.data.tunnel,
      agents: migrateAgentsFromV5(legacy.data.agents),
      workspaces: legacy.data.workspaces.map((workspace) => ({
        ...workspace,
        permissions: migrateWorkspacePermissionsFromV4(
          workspace.permissions,
          legacy.data.agents.opencode.mode,
        ),
      })),
      security: legacy.data.security,
      approvals: createDefaultApprovalsConfig(),
      logging: legacy.data.logging,
    };
  }

  if (version === 5) {
    const legacy = bridgeConfigV5Schema.safeParse(input);
    if (!legacy.success) throw invalidConfig(legacy.error);

    return {
      version: CONFIG_VERSION,
      server: legacy.data.server,
      tunnel: legacy.data.tunnel,
      agents: migrateAgentsFromV5(legacy.data.agents),
      workspaces: legacy.data.workspaces.map((workspace) => ({
        ...workspace,
        permissions: migrateWorkspacePermissionsFromV5(workspace.permissions),
      })),
      security: legacy.data.security,
      approvals: legacy.data.approvals,
      logging: legacy.data.logging,
    };
  }

  if (version !== CONFIG_VERSION) {
    throw new ConfigError(
      `Unsupported Agent Bridge config version: ${String(version)}. Expected version ${CONFIG_VERSION} (versions 1, 2, 3, 4 and 5 are migrated automatically).`,
    );
  }

  const result = bridgeConfigSchema.safeParse(input);
  if (!result.success) throw invalidConfig(result.error);
  return result.data;
}

export function createDefaultConfig(): BridgeConfig {
  return parseConfig({ version: CONFIG_VERSION });
}

/**
 * Config written by `init`/first-run `setup`: same schema as the default, with
 * Desktop Handoff enabled. Existing configs with an explicit `false` are not
 * rewritten.
 */
export function createInitialConfig(): BridgeConfig {
  const config = createDefaultConfig();
  return {
    ...config,
    agents: {
      ...config.agents,
      opencode: {
        ...config.agents.opencode,
        desktop: { ...config.agents.opencode.desktop, enabled: true },
      },
    },
  };
}
