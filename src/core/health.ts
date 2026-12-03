import type { BridgeConfig } from "../config/schema.js";
import {
  APP_NAME,
  CAPABILITIES,
  LEGACY_PROTOCOL_MODE,
  MODERN_PROTOCOL_VERSION,
  VERSION,
} from "../shared/version.js";

export type TunnelState =
  | "disabled"
  | "unavailable"
  | "starting"
  | "running"
  | "stopping"
  | "failed"
  | "stopped";

export interface HealthTunnel {
  readonly enabled: boolean;
  readonly state: TunnelState;
  readonly detail?: string;
}

export interface TunnelStatus {
  readonly state: TunnelState;
  readonly detail?: string;
}

export interface HealthRuntime {
  readonly node: string;
  readonly bun?: string;
  readonly platform: string;
  readonly arch: string;
}

export interface HealthProtocol {
  readonly modern: string;
  readonly legacy: string;
}

export interface HealthSnapshot {
  readonly status: "ok";
  readonly name: string;
  readonly version: string;
  readonly uptimeSeconds: number;
  readonly transport: "streamable-http";
  readonly protocol: HealthProtocol;
  readonly tunnel: HealthTunnel;
  readonly runtime: HealthRuntime;
  readonly capabilities: readonly string[];
}

export interface HealthServiceOptions {
  readonly config: BridgeConfig;
  readonly startedAt?: number;
  readonly now?: () => number;
  readonly version?: string;
  readonly tunnelStatus?: () => TunnelStatus;
}

function runtimeSnapshot(): HealthRuntime {
  const versions = process.versions as Record<string, string | undefined>;
  const bun = versions.bun;

  const runtime: {
    node: string;
    bun?: string;
    platform: string;
    arch: string;
  } = {
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
  };

  if (bun !== undefined) runtime.bun = bun;
  return runtime;
}

/**
 * Produces the public health snapshot. Deliberately contains no filesystem
 * paths, usernames, environment variable values or tunnel credentials.
 */
export class HealthService {
  private readonly startedAt: number;
  private readonly now: () => number;
  private readonly version: string;
  private readonly tunnelEnabled: boolean;
  private readonly tunnelStatus?: () => TunnelStatus;
  private readonly capabilities: string[];

  constructor(options: HealthServiceOptions) {
    this.now = options.now ?? (() => Date.now());
    this.startedAt = options.startedAt ?? this.now();
    this.version = options.version ?? VERSION;
    this.tunnelEnabled = options.config.tunnel.enabled;
    this.tunnelStatus = options.tunnelStatus;
    this.capabilities = [...CAPABILITIES].filter(
      (capability) => capability !== "approval.local" || options.config.approvals.enabled,
    );
    if (options.config.agents.opencode.enabled) {
      this.capabilities.push("agent.opencode", "agent.tasks", "agent.sessions");
    }
  }

  snapshot(): HealthSnapshot {
    const elapsedMs = Math.max(0, this.now() - this.startedAt);

    return {
      status: "ok",
      name: APP_NAME,
      version: this.version,
      uptimeSeconds: Math.floor(elapsedMs / 1000),
      transport: "streamable-http",
      protocol: {
        modern: MODERN_PROTOCOL_VERSION,
        legacy: LEGACY_PROTOCOL_MODE,
      },
      tunnel: this.tunnelSnapshot(),
      runtime: runtimeSnapshot(),
      capabilities: [...this.capabilities],
    };
  }

  private tunnelSnapshot(): HealthTunnel {
    if (!this.tunnelEnabled) {
      return { enabled: false, state: "disabled" };
    }

    if (this.tunnelStatus !== undefined) {
      const status = this.tunnelStatus();
      return {
        enabled: true,
        state: status.state,
        ...(status.detail === undefined ? {} : { detail: status.detail }),
      };
    }

    return {
      enabled: true,
      state: "unavailable",
      detail: "Managed tunnel status is not available.",
    };
  }
}
