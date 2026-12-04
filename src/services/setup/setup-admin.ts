import { existsSync } from "node:fs";
import type { TaskManager } from "../../agents/task-manager.js";
import { applySetup, type SetupInput, type SetupWorkspaceInput } from "../../cli/commands/setup.js";
import { findOpenCodeCli } from "../../cli/detect-tools.js";
import { parseWorkspacePreset, type WorkspacePreset } from "../../cli/presets.js";
import type { BridgeConfig } from "../../config/schema.js";
import { detectDesktopCommand } from "../../desktop/launcher.js";
import { probeCommand } from "../../services/process/probe.js";
import { BridgeError } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { ACTIVE_TASK_STATUSES } from "../../tasks/store-types.js";
import { resolveTunnelCommand, type TunnelClientSource } from "../../tunnel/resolve.js";
import type { ConfigStore } from "../config/config-store.js";

export interface SetupTunnelClientStatus {
  readonly available: boolean;
  readonly version?: string;
  readonly source: TunnelClientSource | "missing";
  readonly path?: string;
}

export interface SetupStatus {
  readonly configured: boolean;
  readonly configVersion: number;
  readonly workspaceCount: number;
  readonly tunnel: {
    readonly enabled: boolean;
    readonly tunnelId: string;
    readonly runtimeKeyConfigured: boolean;
    readonly proxy: string;
    readonly client: SetupTunnelClientStatus;
  };
  readonly agent: {
    readonly enabled: boolean;
    readonly available: boolean;
    readonly command?: string;
    readonly mode: "plan" | "build";
    readonly model: string;
  };
  readonly desktop: {
    readonly enabled: boolean;
    readonly available: boolean;
    readonly command?: string;
    readonly allowComposerDraftLink: boolean;
  };
}

export interface SetupApplyTunnelInput {
  readonly enabled: boolean;
  readonly tunnelId?: string;
  /** A non-empty value replaces the stored key; empty/undefined preserves it. */
  readonly runtimeKey?: string;
  readonly proxy?: string;
}

export interface SetupApplyAgentInput {
  readonly enabled: boolean;
  readonly mode?: "plan" | "build";
  readonly model?: string;
  readonly acknowledgeBuildMode?: boolean;
}

export interface SetupApplyDesktopInput {
  readonly enabled: boolean;
  readonly allowComposerDraftLink?: boolean;
  readonly acknowledgeComposerDraftLink?: boolean;
}

export interface SetupApplyInput {
  readonly tunnel?: SetupApplyTunnelInput;
  readonly workspace?: {
    readonly path: string;
    readonly name?: string;
    readonly preset?: WorkspacePreset;
  };
  readonly agent?: SetupApplyAgentInput;
  readonly desktop?: SetupApplyDesktopInput;
}

export interface SetupApplyResult {
  readonly applied: true;
}

export interface SetupAdminServiceOptions {
  readonly configStore: ConfigStore;
  readonly taskManager: TaskManager;
  readonly env?: NodeJS.ProcessEnv;
  readonly logger?: Logger;
  readonly applyConfig?: (next: BridgeConfig) => Promise<void>;
}

function invalid(message: string): BridgeError {
  return new BridgeError(message, { code: "INVALID_ARGUMENT" });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid("Unknown setup field.");
  }
}

function optionalString(value: unknown, field: string, max = 8192): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max || value.includes("\0")) {
    throw invalid(`Setup field ${field} is invalid.`);
  }
  return value;
}

function requiredBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw invalid(`Setup field ${field} must be a boolean.`);
  return value;
}

function parseMode(value: unknown): "plan" | "build" | undefined {
  if (value === undefined) return undefined;
  if (value !== "plan" && value !== "build") throw invalid("Agent mode is invalid.");
  return value;
}

function parsePreset(value: unknown): WorkspacePreset | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw invalid("Workspace preset is invalid.");
  return parseWorkspacePreset(value);
}

function versionFromProbe(stdout: string): string | undefined {
  const first = stdout.trim().split(/\s+/)[0];
  return first === undefined || first.length === 0 ? undefined : first.replace(/^v/, "");
}

/**
 * Local UI setup/config service. It writes the same v6 config file as the CLI,
 * never returns the tunnel runtime key, and asks the runtime to reload services
 * after saving so Tunnel/Agent/Desktop/Workspace changes apply immediately.
 */
export class SetupAdminService {
  private readonly configStore: ConfigStore;
  private readonly taskManager: TaskManager;
  private readonly env: NodeJS.ProcessEnv;
  private readonly logger?: Logger;
  private readonly applyConfig?: (next: BridgeConfig) => Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  private probeCache?: { readonly at: number; readonly status: SetupTunnelClientStatus };

  constructor(options: SetupAdminServiceOptions) {
    this.configStore = options.configStore;
    this.taskManager = options.taskManager;
    this.env = options.env ?? process.env;
    this.logger = options.logger;
    this.applyConfig = options.applyConfig;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async tunnelClientStatus(command: string): Promise<SetupTunnelClientStatus> {
    const now = Date.now();
    if (this.probeCache !== undefined && now - this.probeCache.at < 10_000) {
      return this.probeCache.status;
    }

    const location = resolveTunnelCommand(command, { env: this.env });
    const probe = await probeCommand(location.path, ["--version"], { timeoutMs: 2_000 });
    const version = probe.available ? versionFromProbe(probe.stdout) : undefined;
    const status: SetupTunnelClientStatus = {
      available: probe.available,
      source: location.source,
      path: location.path,
      ...(version === undefined ? {} : { version }),
    };
    this.probeCache = { at: now, status };
    return status;
  }

  async status(): Promise<SetupStatus> {
    const config = this.configStore.read();
    const openCode = config.agents.opencode;
    const detectedAgent = findOpenCodeCli({ env: this.env });
    const agentCommand =
      openCode.command.length > 0 && existsSync(openCode.command)
        ? openCode.command
        : (detectedAgent ?? undefined);
    const detectedDesktop = detectDesktopCommand({
      command: openCode.desktop.command,
      env: this.env,
    });

    return {
      configured: config.workspaces.length > 0,
      configVersion: config.version,
      workspaceCount: config.workspaces.length,
      tunnel: {
        enabled: config.tunnel.enabled,
        tunnelId: config.tunnel.tunnelId,
        runtimeKeyConfigured: config.tunnel.runtimeKey.length > 0,
        proxy: config.tunnel.proxy,
        client: await this.tunnelClientStatus(config.tunnel.command),
      },
      agent: {
        enabled: openCode.enabled,
        available: agentCommand !== undefined,
        ...(agentCommand === undefined ? {} : { command: agentCommand }),
        mode: openCode.mode,
        model: openCode.model,
      },
      desktop: {
        enabled: openCode.desktop.enabled,
        available: detectedDesktop.command !== undefined,
        ...(detectedDesktop.command === undefined ? {} : { command: detectedDesktop.command }),
        allowComposerDraftLink: openCode.desktop.allowComposerDraftLink,
      },
    };
  }

  apply(input: SetupApplyInput): Promise<SetupApplyResult> {
    return this.enqueue(() => this.applyUnlocked(input));
  }

  private assertNoActiveTasks(): void {
    const active = this.taskManager
      .list()
      .some((task) => (ACTIVE_TASK_STATUSES as readonly string[]).includes(task.status));
    if (active) {
      throw new BridgeError(
        "Configuration cannot be applied while a task is queued or running. Wait for tasks to finish and try again.",
        { code: "BRIDGE_BUSY" },
      );
    }
  }

  private async applyUnlocked(input: SetupApplyInput): Promise<SetupApplyResult> {
    if (!isRecord(input)) throw invalid("Setup input must be an object.");
    assertKeys(input as unknown as Record<string, unknown>, [
      "tunnel",
      "workspace",
      "agent",
      "desktop",
    ]);
    this.assertNoActiveTasks();

    const current = this.configStore.read();
    const setup: {
      tunnel?: NonNullable<SetupInput["tunnel"]>;
      workspace?: SetupWorkspaceInput;
      agent?: NonNullable<SetupInput["agent"]>;
      desktop?: NonNullable<SetupInput["desktop"]>;
    } = {};

    if (input.tunnel !== undefined) {
      if (!isRecord(input.tunnel)) throw invalid("Tunnel setup must be an object.");
      assertKeys(input.tunnel as unknown as Record<string, unknown>, [
        "enabled",
        "tunnelId",
        "runtimeKey",
        "proxy",
      ]);
      const enabled = requiredBoolean(input.tunnel.enabled, "tunnel.enabled");
      const tunnelId = optionalString(input.tunnel.tunnelId, "tunnel.tunnelId", 512);
      const runtimeKey = optionalString(input.tunnel.runtimeKey, "tunnel.runtimeKey", 8192);
      const proxy = optionalString(input.tunnel.proxy, "tunnel.proxy", 2048);
      const nextTunnelId = tunnelId === undefined ? current.tunnel.tunnelId : tunnelId.trim();
      const nextRuntimeKey =
        runtimeKey === undefined || runtimeKey.trim().length === 0
          ? current.tunnel.runtimeKey
          : runtimeKey.trim();
      if (enabled && nextTunnelId.length === 0) {
        throw invalid("Tunnel ID is required when the tunnel is enabled.");
      }
      if (enabled && nextRuntimeKey.length === 0) {
        throw invalid("Runtime key is required when the tunnel is enabled.");
      }

      setup.tunnel = {
        enabled,
        ...(tunnelId === undefined ? {} : { tunnelId: nextTunnelId }),
        ...(runtimeKey === undefined || runtimeKey.trim().length === 0
          ? {}
          : { runtimeKey: nextRuntimeKey }),
        ...(proxy === undefined ? {} : { proxy }),
        command: current.tunnel.command,
      };
    }

    if (input.workspace !== undefined) {
      if (!isRecord(input.workspace)) throw invalid("Workspace setup must be an object.");
      assertKeys(input.workspace as unknown as Record<string, unknown>, ["path", "name", "preset"]);
      const path = optionalString(input.workspace.path, "workspace.path", 4096);
      if (path === undefined || path.trim().length === 0) {
        throw invalid("Workspace path is required.");
      }
      const name = optionalString(input.workspace.name, "workspace.name", 100);
      const preset = parsePreset(input.workspace.preset);
      setup.workspace = {
        path: path.trim(),
        ...(name === undefined || name.trim().length === 0 ? {} : { name: name.trim() }),
        preset: preset ?? "review",
      };
    }

    if (input.agent !== undefined) {
      if (!isRecord(input.agent)) throw invalid("Agent setup must be an object.");
      assertKeys(input.agent as unknown as Record<string, unknown>, [
        "enabled",
        "mode",
        "model",
        "acknowledgeBuildMode",
      ]);
      const enabled = requiredBoolean(input.agent.enabled, "agent.enabled");
      const mode = parseMode(input.agent.mode);
      const model = optionalString(input.agent.model, "agent.model", 1024);
      const detected = findOpenCodeCli({ env: this.env });
      const currentCommand = current.agents.opencode.command;
      const command =
        currentCommand.length > 0 && existsSync(currentCommand)
          ? currentCommand
          : (detected ?? currentCommand);
      if (enabled && command.length === 0) {
        throw new BridgeError("OpenCode CLI was not found. Install OpenCode and try again.", {
          code: "SETUP_AGENT_NOT_FOUND",
        });
      }
      if (enabled && (mode ?? current.agents.opencode.mode) === "build") {
        if (input.agent.acknowledgeBuildMode !== true) {
          throw new BridgeError(
            "build mode auto-approves file and shell tools and requires explicit acknowledgement.",
            { code: "SETUP_BUILD_ACK_REQUIRED" },
          );
        }
      }
      setup.agent = {
        enabled,
        ...(command.length === 0 ? {} : { command }),
        ...(mode === undefined ? {} : { mode }),
        ...(model === undefined ? {} : { model }),
      };
    }

    if (input.desktop !== undefined) {
      if (!isRecord(input.desktop)) throw invalid("Desktop setup must be an object.");
      assertKeys(input.desktop as unknown as Record<string, unknown>, [
        "enabled",
        "allowComposerDraftLink",
        "acknowledgeComposerDraftLink",
      ]);
      const enabled = requiredBoolean(input.desktop.enabled, "desktop.enabled");
      const allowComposerDraftLink =
        input.desktop.allowComposerDraftLink === undefined
          ? current.agents.opencode.desktop.allowComposerDraftLink
          : requiredBoolean(input.desktop.allowComposerDraftLink, "desktop.allowComposerDraftLink");
      if (
        enabled &&
        allowComposerDraftLink &&
        input.desktop.acknowledgeComposerDraftLink !== true
      ) {
        throw new BridgeError(
          "Composer draft links put prompt content in a URL and require explicit acknowledgement.",
          { code: "SETUP_DRAFT_LINK_ACK_REQUIRED" },
        );
      }
      const detected = detectDesktopCommand({
        command: current.agents.opencode.desktop.command,
        env: this.env,
      });
      const command = detected.command ?? current.agents.opencode.desktop.command;
      setup.desktop = {
        enabled,
        allowComposerDraftLink,
        ...(command.length === 0 ? {} : { command }),
      };
    }

    const next = applySetup(current, setup);
    await this.configStore.write(next);

    if (this.applyConfig === undefined) {
      throw new BridgeError(
        "Configuration was saved, but live configuration reload is unavailable. Restart Agent Bridge to apply it.",
        { code: "CONFIG_APPLY_UNAVAILABLE" },
      );
    }

    try {
      await this.applyConfig(next);
    } catch (error) {
      throw new BridgeError(
        "Configuration was saved, but it could not be applied. Restart Agent Bridge or retry.",
        { code: "SETUP_APPLY_FAILED", cause: error },
      );
    }

    this.probeCache = undefined;
    this.logger?.info("setup configuration applied", {
      workspaces: next.workspaces.length,
      tunnel: next.tunnel.enabled,
      agent: next.agents.opencode.enabled,
      desktop: next.agents.opencode.desktop.enabled,
    });
    return { applied: true };
  }
}
