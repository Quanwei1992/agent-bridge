import type { TunnelConfig } from "../config/schema.js";
import type { TunnelState, TunnelStatus } from "../core/health.js";
import { BridgeError, errorKind } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { resolveTunnelCommand } from "./resolve.js";
import { TunnelSupervisor, type TunnelSupervisorStatus } from "./supervisor.js";

export interface TunnelManagerStatus extends TunnelStatus {
  readonly uiUrl?: string;
}

export interface TunnelManagerOptions {
  readonly config: TunnelConfig;
  readonly logger?: Logger;
  readonly env?: NodeJS.ProcessEnv;
  readonly authTokenEnv?: string;
  readonly healthUrlFile?: string;
  /** Test/advanced override; defaults to resolveTunnelCommand(config.command). */
  readonly command?: string;
  readonly createSupervisor?: (config: TunnelConfig, command: string) => TunnelSupervisor;
}

function sameConfig(left: TunnelConfig, right: TunnelConfig): boolean {
  return (
    left.enabled === right.enabled &&
    left.tunnelId === right.tunnelId &&
    left.runtimeKey === right.runtimeKey &&
    left.command === right.command &&
    left.proxy === right.proxy
  );
}

/**
 * Owns the supervised tunnel-client process and can apply a new tunnel config
 * without restarting Agent Bridge. Failures are reflected in status instead of
 * taking down the local MCP/UI server.
 */
export class TunnelManager {
  private readonly logger?: Logger;
  private readonly env: NodeJS.ProcessEnv;
  private readonly authTokenEnv?: string;
  private readonly healthUrlFile?: string;
  private readonly commandOverride?: string;
  private readonly createSupervisor: (config: TunnelConfig, command: string) => TunnelSupervisor;

  private config: TunnelConfig;
  private supervisor?: TunnelSupervisor;
  private mcpUrl?: string;
  private failure?: string;

  constructor(options: TunnelManagerOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.env = options.env ?? process.env;
    this.authTokenEnv = options.authTokenEnv;
    this.healthUrlFile = options.healthUrlFile;
    this.commandOverride = options.command;
    this.createSupervisor =
      options.createSupervisor ??
      ((config, command) =>
        new TunnelSupervisor({
          config,
          ...(options.logger === undefined ? {} : { logger: options.logger }),
          env: this.env,
          ...(this.authTokenEnv === undefined ? {} : { authTokenEnv: this.authTokenEnv }),
          ...(this.healthUrlFile === undefined ? {} : { healthUrlFile: this.healthUrlFile }),
          command,
        }));
  }

  status(): TunnelManagerStatus {
    if (!this.config.enabled) return { state: "disabled" };
    if (this.failure !== undefined) return { state: "failed", detail: this.failure };
    if (this.supervisor !== undefined) return this.supervisor.status();
    return { state: "stopped" };
  }

  get uiUrl(): string | undefined {
    return this.supervisor?.status().uiUrl;
  }

  /**
   * Starts the configured tunnel (if enabled). The MCP URL is remembered even
   * when the tunnel is disabled so a later live enable can start immediately.
   */
  async start(mcpUrl: string): Promise<void> {
    this.mcpUrl = mcpUrl;
    this.failure = undefined;

    if (!this.config.enabled) return;

    if (this.config.tunnelId.length === 0) {
      this.failure = "Tunnel ID is not configured.";
      throw new BridgeError("tunnel.tunnelId is not configured.", {
        code: "TUNNEL_CONFIG_MISSING",
      });
    }
    if (this.config.runtimeKey.length === 0) {
      this.failure = "Runtime key is not configured.";
      throw new BridgeError("tunnel.runtimeKey is not configured.", {
        code: "TUNNEL_CONFIG_MISSING",
      });
    }

    try {
      await this.startSupervisor();
    } catch (error) {
      this.failure = "tunnel-client failed to start.";
      this.logger?.warn("tunnel-client start failed", { error: errorKind(error) });
      await this.stopSupervisor();
      throw error;
    }
  }

  /** Applies a new tunnel configuration; never throws for a tunnel failure. */
  async apply(next: TunnelConfig): Promise<void> {
    if (
      sameConfig(this.config, next) &&
      this.failure === undefined &&
      this.status().state !== "failed"
    ) {
      return;
    }

    await this.stopSupervisor();
    this.config = next;
    this.failure = undefined;

    if (!next.enabled) {
      this.logger?.info("tunnel configuration applied", { enabled: false });
      return;
    }

    if (this.mcpUrl === undefined) {
      this.failure = "Bridge server is not ready.";
      return;
    }
    if (next.tunnelId.length === 0 || next.runtimeKey.length === 0) {
      this.failure = "Tunnel ID or runtime key is not configured.";
      this.logger?.warn("tunnel configuration incomplete", { enabled: true });
      return;
    }

    try {
      await this.startSupervisor();
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (this.supervisor?.status().state !== "running") {
        this.failure = "tunnel-client failed to stay running.";
        await this.stopSupervisor();
        return;
      }
      this.logger?.info("tunnel configuration applied", { enabled: true });
    } catch (error) {
      this.failure = "tunnel-client failed to start.";
      this.logger?.warn("tunnel configuration apply failed", { error: errorKind(error) });
      await this.stopSupervisor();
    }
  }

  async stop(): Promise<void> {
    await this.stopSupervisor();
    this.failure = undefined;
  }

  private async startSupervisor(): Promise<void> {
    const command =
      this.commandOverride ?? resolveTunnelCommand(this.config.command, { env: this.env }).path;
    const supervisor = this.createSupervisor(this.config, command);
    this.supervisor = supervisor;
    await supervisor.start(this.requireMcpUrl());
  }

  private async stopSupervisor(): Promise<void> {
    const supervisor = this.supervisor;
    this.supervisor = undefined;
    if (supervisor === undefined) return;
    try {
      await supervisor.stop();
    } catch (error) {
      this.logger?.warn("tunnel-client stop failed", { error: errorKind(error) });
    }
  }

  private requireMcpUrl(): string {
    if (this.mcpUrl === undefined) {
      throw new BridgeError("Bridge server is not ready.", { code: "TUNNEL_START_FAILED" });
    }
    return this.mcpUrl;
  }

  /** Exposed for diagnostics; includes the loopback tunnel-client UI URL. */
  snapshot(): TunnelSupervisorStatus | TunnelManagerStatus {
    return this.status();
  }
}

export type { TunnelState };
