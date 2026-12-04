import type { BridgeConfig } from "../config/schema.js";
import type { DesktopProbeResult } from "../desktop/types.js";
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
  readonly desktopHandoff?: DesktopProbeResult;
}

export interface HealthServiceOptions {
  readonly config: BridgeConfig;
  readonly startedAt?: number;
  readonly now?: () => number;
  readonly version?: string;
  readonly tunnelStatus?: () => TunnelStatus;
  readonly desktopHandoffStatus?: () => DesktopProbeResult;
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
  private readonly desktopHandoffStatus?: () => DesktopProbeResult;
  private readonly desktopHandoffFallback: DesktopProbeResult;
  private readonly capabilities: string[];

  constructor(options: HealthServiceOptions) {
    this.now = options.now ?? (() => Date.now());
    this.startedAt = options.startedAt ?? this.now();
    this.version = options.version ?? VERSION;
    this.tunnelEnabled = options.config.tunnel.enabled;
    this.tunnelStatus = options.tunnelStatus;
    this.desktopHandoffStatus = options.desktopHandoffStatus;
    const desktopEnabled = options.config.agents.opencode.desktop.enabled;
    this.desktopHandoffFallback = {
      configured: desktopEnabled,
      available: false,
      serverConnected: false,
      stale: true,
      ...(desktopEnabled ? {} : { errorCode: "DESKTOP_DISABLED" }),
      capabilities: {
        nativeSessionCreate: "unverified",
        nativeSessionRead: "unverified",
        queuedInput: "unverified",
        composerDraftExistingSession: "unsupported",
        composerDraftNewSession: "unsupported",
        desktopOpen: "unverified",
        desktopOpenConfirmed: "unsupported",
      },
      warnings: [
        desktopEnabled
          ? "Desktop Handoff has not been probed yet."
          : "Desktop Handoff is disabled (agents.opencode.desktop.enabled=false).",
      ],
      checkedAt: new Date(this.startedAt).toISOString(),
    };
    this.capabilities = [...CAPABILITIES].filter(
      (capability) => capability !== "approval.local" || options.config.approvals.enabled,
    );
    if (options.config.agents.opencode.enabled) {
      this.capabilities.push("agent.opencode", "agent.tasks", "agent.sessions");
    }
    if (options.config.agents.opencode.desktop.enabled) {
      this.capabilities.push("desktop.handoff");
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
      desktopHandoff: this.desktopHandoffStatus?.() ?? this.desktopHandoffFallback,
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
