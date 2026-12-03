import { type ChildProcess, spawn } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import type { TunnelConfig } from "../config/schema.js";
import type { TunnelState, TunnelStatus } from "../core/health.js";
import { probeCommand } from "../services/process/probe.js";
import { killProcessTree } from "../services/process/tree.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";

const STOP_WAIT_MS = 3_000;
const MAX_LINE_CHARS = 8_192;
const UI_URL_WAIT_MS = 2_000;
const UI_URL_POLL_MS = 25;
const DEFAULT_ARGS: readonly string[] = ["run", "--health.listen-addr", "127.0.0.1:0"];

export interface TunnelSupervisorStatus extends TunnelStatus {
  readonly pid?: number;
  /** Loopback tunnel-client admin UI URL, when it could be resolved. */
  readonly uiUrl?: string;
}

export interface TunnelSupervisorOptions {
  readonly config: TunnelConfig;
  readonly logger?: Logger;
  readonly env?: NodeJS.ProcessEnv;
  readonly authTokenEnv?: string;
  /** Test/advanced override. Defaults to config.command. */
  readonly command?: string;
  /** Test/advanced override. Defaults to the standard `run` arguments. */
  readonly args?: readonly string[];
  /**
   * File where tunnel-client writes its health base URL. When set, the
   * supervisor adds `--health.url-file` and exposes the resulting `/ui` URL.
   */
  readonly healthUrlFile?: string;
  readonly onOutput?: (stream: "stdout" | "stderr", line: string) => void;
}

/**
 * Starts and stops the external tunnel-client process.
 *
 * The runtime key is read from the local config and passed only through the
 * child environment. It is never logged or returned in status.
 */
export class TunnelSupervisor {
  private readonly config: TunnelConfig;
  private readonly logger?: Logger;
  private readonly env: NodeJS.ProcessEnv;
  private readonly authTokenEnv?: string;
  private readonly command: string;
  private readonly args: readonly string[];
  private readonly healthUrlFile?: string;
  private readonly onOutput?: (stream: "stdout" | "stderr", line: string) => void;
  private child?: ChildProcess;
  private state: TunnelState;
  private detail?: string;
  private uiUrl?: string;
  private stopping = false;
  private closePromise?: Promise<void>;

  constructor(options: TunnelSupervisorOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.env = options.env ?? process.env;
    this.authTokenEnv = options.authTokenEnv;
    this.command = options.command ?? options.config.command;
    this.healthUrlFile = options.healthUrlFile;

    const baseArgs = options.args ?? DEFAULT_ARGS;
    this.args =
      options.healthUrlFile === undefined || baseArgs.includes("--health.url-file")
        ? [...baseArgs]
        : [...baseArgs, "--health.url-file", options.healthUrlFile];

    this.onOutput = options.onOutput;
    this.state = options.config.enabled ? "stopped" : "disabled";
  }

  status(): TunnelSupervisorStatus {
    return {
      state: this.state,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      ...(this.child?.pid === undefined ? {} : { pid: this.child.pid }),
      ...(this.uiUrl === undefined ? {} : { uiUrl: this.uiUrl }),
    };
  }

  async start(mcpUrl: string): Promise<void> {
    if (!this.config.enabled) {
      this.state = "disabled";
      return;
    }
    if (this.state === "running" || this.state === "starting") return;

    if (this.config.tunnelId.length === 0) {
      throw new BridgeError("tunnel.tunnelId is not configured.", {
        code: "TUNNEL_CONFIG_MISSING",
      });
    }
    if (this.config.runtimeKey.length === 0) {
      throw new BridgeError("tunnel.runtimeKey is not configured.", {
        code: "TUNNEL_CONFIG_MISSING",
      });
    }

    const probe = await probeCommand(this.command, ["--version"], { timeoutMs: 3_000 });
    if (!probe.available) {
      throw new BridgeError(
        "tunnel-client was not found. Set tunnel.command to its executable path.",
        { code: "TUNNEL_CLIENT_NOT_FOUND" },
      );
    }

    this.state = "starting";
    this.detail = undefined;
    this.uiUrl = undefined;

    await this.removeHealthUrlFile();

    const env: NodeJS.ProcessEnv = { ...this.env };
    env.CONTROL_PLANE_TUNNEL_ID = this.config.tunnelId;
    env.CONTROL_PLANE_API_KEY = this.config.runtimeKey;
    env.MCP_SERVER_URL = mcpUrl;

    // Only the control plane needs the proxy. The MCP channel is a loopback
    // connection to this Bridge; a global tunnel-client proxy would send
    // 127.0.0.1 requests through the proxy and block the startup probe.
    delete env.TUNNEL_CLIENT_HTTP_PROXY;
    delete env.tunnel_client_http_proxy;
    delete env.MCP_HTTP_PROXY;
    delete env.mcp_http_proxy;
    if (this.config.proxy.length > 0) {
      env.CONTROL_PLANE_HTTP_PROXY = this.config.proxy;
    }

    const noProxy = new Set(
      `${env.NO_PROXY ?? ""},${env.no_proxy ?? ""}`
        .split(",")
        .map((value) => value.trim())
        .filter((value) => value.length > 0),
    );
    for (const host of ["127.0.0.1", "localhost", "::1"]) noProxy.add(host);
    env.NO_PROXY = [...noProxy].join(",");
    env.no_proxy = env.NO_PROXY;

    if (this.authTokenEnv !== undefined && (env[this.authTokenEnv] ?? "").length > 0) {
      const header = `X-Agent-Bridge-Token: env:${this.authTokenEnv}`;
      env.MCP_EXTRA_HEADERS = header;
      env.MCP_DISCOVERY_EXTRA_HEADERS = header;
    }

    let child: ChildProcess;
    try {
      child = spawn(this.command, [...this.args], {
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      this.state = "failed";
      this.detail = "tunnel-client could not be started";
      throw new BridgeError("tunnel-client could not be started.", {
        code: "TUNNEL_START_FAILED",
        cause: error,
      });
    }

    this.child = child;
    this.stopping = false;

    this.attachOutput(child.stdout, "stdout");
    this.attachOutput(child.stderr, "stderr");

    const spawned = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new BridgeError("tunnel-client did not start in time.", {
            code: "TUNNEL_START_FAILED",
          }),
        );
      }, 5_000);
      timer.unref();

      child.once("spawn", () => {
        clearTimeout(timer);
        this.state = "running";
        this.detail = "tunnel-client running";
        this.logger?.info("tunnel-client started", { pid: child.pid ?? null });
        resolve();
      });

      child.once("error", (error: Error) => {
        clearTimeout(timer);
        this.state = "failed";
        this.detail = "tunnel-client failed to start";
        this.logger?.warn("tunnel-client failed to start", { error: errorMessage(error) });
        reject(
          new BridgeError("tunnel-client failed to start.", {
            code: "TUNNEL_START_FAILED",
            cause: error,
          }),
        );
      });
    });

    this.closePromise = new Promise<void>((resolve) => {
      child.once("close", (code, signal) => {
        if (this.stopping) {
          this.state = "stopped";
          this.detail = undefined;
        } else {
          this.state = "failed";
          this.detail =
            code === null
              ? "tunnel-client stopped unexpectedly"
              : `tunnel-client exited with code ${code}`;
          this.logger?.warn("tunnel-client stopped", { code, signal });
        }
        this.child = undefined;
        this.uiUrl = undefined;
        resolve();
      });
    });

    await spawned;
    await this.readUiUrl();
  }

  async stop(): Promise<void> {
    if (this.child === undefined) {
      this.state = this.config.enabled ? "stopped" : "disabled";
      this.detail = undefined;
      this.uiUrl = undefined;
      await this.removeHealthUrlFile();
      return;
    }

    this.stopping = true;
    this.state = "stopping";
    this.detail = undefined;
    this.uiUrl = undefined;

    const child = this.child;
    await killProcessTree(child);

    await Promise.race([
      this.closePromise ?? Promise.resolve(),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, STOP_WAIT_MS);
        timer.unref();
      }),
    ]);

    if (this.child === child) this.child = undefined;
    this.state = this.config.enabled ? "stopped" : "disabled";
    this.uiUrl = undefined;
    await this.removeHealthUrlFile();
  }

  private async readUiUrl(): Promise<void> {
    const file = this.healthUrlFile;
    if (file === undefined) return;

    const deadline = Date.now() + UI_URL_WAIT_MS;
    while (Date.now() < deadline && this.state === "running") {
      try {
        const raw = await readFile(file, "utf8");
        const uiUrl = toTunnelUiUrl(raw);
        if (uiUrl !== undefined) {
          this.uiUrl = uiUrl;
          return;
        }
      } catch {
        // tunnel-client writes the file asynchronously after binding the listener.
      }
      await new Promise<void>((resolve) => setTimeout(resolve, UI_URL_POLL_MS));
    }
  }

  private async removeHealthUrlFile(): Promise<void> {
    if (this.healthUrlFile === undefined) return;
    try {
      await rm(this.healthUrlFile, { force: true });
    } catch (error) {
      this.logger?.debug("could not remove tunnel health URL file", {
        error: errorMessage(error),
      });
    }
  }

  private attachOutput(stream: NodeJS.ReadableStream | null, name: "stdout" | "stderr"): void {
    if (stream === null) return;

    let buffer = "";
    stream.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) this.onOutput?.(name, line.slice(0, MAX_LINE_CHARS));
        newline = buffer.indexOf("\n");
      }
      if (buffer.length > MAX_LINE_CHARS) buffer = buffer.slice(-MAX_LINE_CHARS);
    });
  }
}

function toTunnelUiUrl(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
  } catch {
    return undefined;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username.length > 0 || url.password.length > 0) return undefined;
  if (
    url.hostname !== "127.0.0.1" &&
    url.hostname !== "localhost" &&
    url.hostname !== "::1" &&
    url.hostname !== "[::1]"
  ) {
    return undefined;
  }

  url.search = "";
  url.hash = "";
  const base = url.toString().replace(/\/+$/, "");
  return base.endsWith("/ui") ? base : `${base}/ui`;
}
