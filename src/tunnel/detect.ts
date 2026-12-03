import { probeCommand } from "../services/process/probe.js";

export interface TunnelClientStatus {
  readonly available: boolean;
  readonly detail: string;
  readonly version?: string;
}

/**
 * Detects the configured tunnel binary. Process lifecycle is owned by the
 * `start` command's TunnelSupervisor, not by this probe.
 */
export async function detectTunnelClient(command = "tunnel-client"): Promise<TunnelClientStatus> {
  const result = await probeCommand(command, ["--version"], { timeoutMs: 1_500 });

  if (!result.available) {
    return {
      available: false,
      detail: result.error ?? "tunnel-client was not found",
    };
  }

  const version = result.stdout.split(/\r?\n/)[0]?.trim() ?? "installed";
  return {
    available: true,
    detail: version.length > 0 ? version : "installed",
    version: version.length > 0 ? version : "installed",
  };
}
