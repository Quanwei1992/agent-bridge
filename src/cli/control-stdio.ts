import { createInterface } from "node:readline";
import { BridgeError } from "../shared/errors.js";

/** Marker consumed by the Windows tray supervisor. */
export const CONTROL_READY_PREFIX = "AGENT_BRIDGE_READY";
export const CONTROL_PROTOCOL_VERSION = 1;

const MAX_FIELD_LENGTH = 8_192;

export interface ControlReadyPayload {
  readonly version: string;
  readonly mcpUrl: string;
  readonly healthUrl: string;
  /** Includes the per-start UI token fragment when the UI is enabled. */
  readonly uiUrl?: string;
  readonly tunnelState: string;
}

export type ControlShutdownReason = "command" | "disconnect";

export interface ControlChannelOptions {
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
  readonly onShutdown: (reason: ControlShutdownReason) => void;
  readonly onError?: (error: Error) => void;
}

export interface ControlChannel {
  /** Writes the single ready line. Repeated calls are ignored. */
  ready(payload: ControlReadyPayload): void;
  /** Stops listening without triggering a shutdown. */
  dispose(): void;
}

function assertField(name: string, value: string, allowEmpty = false): void {
  if (!allowEmpty && value.length === 0) {
    throw new BridgeError(`Control channel field ${name} is empty.`, {
      code: "CONTROL_PROTOCOL_INVALID",
    });
  }
  if (value.length > MAX_FIELD_LENGTH || /[\t\r\n]/.test(value)) {
    throw new BridgeError(`Control channel field ${name} is invalid.`, {
      code: "CONTROL_PROTOCOL_INVALID",
    });
  }
}

/**
 * Serializes the one-line startup handshake. Fields are tab-separated:
 *
 *   AGENT_BRIDGE_READY <protocol> <version> <mcpUrl> <healthUrl> <uiUrl> <tunnelState>
 *
 * The UI URL contains the per-start token fragment; callers must treat the
 * whole line as sensitive and never log or persist it.
 */
export function formatControlReadyLine(payload: ControlReadyPayload): string {
  assertField("version", payload.version);
  assertField("mcpUrl", payload.mcpUrl);
  assertField("healthUrl", payload.healthUrl);
  assertField("uiUrl", payload.uiUrl ?? "", true);
  assertField("tunnelState", payload.tunnelState);

  return [
    CONTROL_READY_PREFIX,
    String(CONTROL_PROTOCOL_VERSION),
    payload.version,
    payload.mcpUrl,
    payload.healthUrl,
    payload.uiUrl ?? "",
    payload.tunnelState,
  ]
    .join("\t")
    .concat("\n");
}

/**
 * Provides the line-based control channel used by the Windows tray.
 *
 * stdout carries only the ready line; the tray reads it and keeps the UI token
 * in memory. stdin accepts `shutdown`; EOF also means the supervisor is gone
 * and the process should stop.
 */
export function createControlChannel(options: ControlChannelOptions): ControlChannel {
  const reader = createInterface({
    input: options.input,
    crlfDelay: Infinity,
    terminal: false,
  });

  let disposed = false;
  let readyWritten = false;
  let shutdownRequested = false;

  const requestShutdown = (reason: ControlShutdownReason): void => {
    if (disposed || shutdownRequested) return;
    shutdownRequested = true;
    options.onShutdown(reason);
  };

  reader.on("line", (line) => {
    if (line.trim() === "shutdown") requestShutdown("command");
  });
  reader.on("close", () => {
    if (!disposed) requestShutdown("disconnect");
  });
  reader.on("error", (error: Error) => {
    options.onError?.(error);
    requestShutdown("disconnect");
  });

  return {
    ready(payload) {
      if (disposed || readyWritten) return;
      readyWritten = true;
      options.output.write(formatControlReadyLine(payload));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      reader.close();
    },
  };
}
