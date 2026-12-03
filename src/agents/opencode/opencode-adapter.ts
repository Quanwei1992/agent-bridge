import { type ChildProcess, spawn } from "node:child_process";
import type { OpenCodeAgentConfig } from "../../config/schema.js";
import { killProcessTree } from "../../services/process/tree.js";
import { BridgeError, isErrnoError } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { createAgentEnvironment } from "../process.js";
import type {
  AgentAdapter,
  AgentMode,
  AgentRunEvent,
  AgentRunRequest,
  AgentRunResult,
} from "../types.js";

const OUTPUT_LIMIT_MESSAGE = "OpenCode output exceeded the configured limit.";
const CANCELLED_MESSAGE = "Agent task was cancelled.";
const TIMEOUT_MESSAGE = "Agent task timed out.";
const MAX_TOOL_NAMES = 50;

interface PendingError {
  readonly code: string;
  readonly message: string;
}

const ANSI_ESCAPE_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "g");

function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE_PATTERN, "");
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Removes the canonical workspace root from model output. */
export function redactWorkspaceRoot(value: string, workspaceRoot: string): string {
  const root = workspaceRoot.replace(/[\\/]+$/, "");
  if (root.length === 0) return value;

  const variants = new Set<string>([root]);
  if (root.includes("\\")) variants.add(root.replaceAll("\\", "/"));
  if (root.includes("/")) variants.add(root.replaceAll("/", "\\"));

  let result = value;
  for (const variant of variants) {
    result = result.replace(
      new RegExp(escapeRegExp(variant), process.platform === "win32" ? "gi" : "g"),
      "<workspace>",
    );
  }
  return result;
}

function sanitizeError(value: unknown, workspaceRoot: string): string {
  if (typeof value !== "string") return "";
  return truncate(
    redactWorkspaceRoot(stripAnsi(value).replace(/\0/g, ""), workspaceRoot)
      .replace(/[A-Za-z]:\\Users\\[^\\\s]+/gi, "<home>")
      .replace(/\/(?:home|Users)\/[^/\s]+/g, "<home>")
      .replace(/\s+/g, " ")
      .trim(),
    500,
  );
}

function normalizeToolName(value: string): string | undefined {
  return /^[A-Za-z0-9._-]{1,64}$/.test(value) ? value : undefined;
}

export interface OpenCodeAdapterOptions {
  readonly config: OpenCodeAgentConfig;
  readonly logger?: Logger;
  /** Configured bridge/tunnel secret env names; additional to the built-in denylist. */
  readonly sensitiveEnvNames?: readonly string[];
}

/**
 * Runs `opencode run --format json` with a fixed argument array and no shell.
 *
 * `plan` is the safe default. `build` is an explicit opt-in and, as verified
 * with opencode-cli 2.4.4, non-interactive `run` auto-approves file and shell
 * tools; treat it as local code execution.
 */
export class OpenCodeAdapter implements AgentAdapter {
  readonly id = "opencode";
  readonly name = "OpenCode";
  readonly mode: AgentMode;

  private readonly config: OpenCodeAgentConfig;
  private readonly logger?: Logger;
  private readonly sensitiveEnvNames: readonly string[];

  constructor(options: OpenCodeAdapterOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.mode = options.config.mode;
    this.sensitiveEnvNames = options.sensitiveEnvNames ?? [];
  }

  run(request: AgentRunRequest): Promise<AgentRunResult> {
    if (request.signal.aborted) {
      return Promise.reject(new BridgeError(CANCELLED_MESSAGE, { code: "AGENT_CANCELLED" }));
    }

    const startedAt = Date.now();
    const mode = request.mode ?? this.config.mode;
    const args = ["run", "--standalone", "--format", "json", "--agent", mode];
    if (request.nativeSessionId === undefined) {
      args.push("--archived");
    } else {
      args.push("--session", request.nativeSessionId);
    }
    args.push("--title", request.title ?? "agent-bridge task");
    if (this.config.model.length > 0) args.push("--model", this.config.model);
    args.push("--", request.prompt);

    const maxStreamBytes = Math.min(
      32 * 1024 * 1024,
      Math.max(4 * 1024 * 1024, this.config.maxOutputBytes * 8),
    );

    return new Promise<AgentRunResult>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(this.config.command, args, {
          cwd: request.workspaceRoot,
          env: createAgentEnvironment(process.env, this.sensitiveEnvNames),
          shell: false,
          windowsHide: true,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        reject(
          new BridgeError("OpenCode command could not be started.", {
            code: "AGENT_START_FAILED",
            cause: error,
          }),
        );
        return;
      }

      let settled = false;
      let output = "";
      let stdoutBuffer = "";
      let streamBytes = 0;
      let stderrBytes = 0;
      let timedOut = false;
      let aborted = false;
      let pendingError: PendingError | undefined;
      let forceTimer: NodeJS.Timeout | undefined;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let killPromise: Promise<void> | undefined;
      const tools = new Set<string>();

      function onAbort(): void {
        if (settled) return;
        aborted = true;
        void killOnce();
        forceTimer = setTimeout(() => rejectNow("AGENT_CANCELLED", CANCELLED_MESSAGE), 3_000);
        forceTimer.unref();
      }

      const cleanup = (): void => {
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
        if (forceTimer !== undefined) clearTimeout(forceTimer);
        request.signal.removeEventListener("abort", onAbort);
      };

      const killOnce = (): Promise<void> => {
        killPromise ??= killProcessTree(child);
        return killPromise;
      };

      const rejectNow = (code: string, message: string): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new BridgeError(message, { code }));
      };

      const terminateAndReject = (code: string, message: string): void => {
        if (settled) return;
        pendingError = { code, message };
        void killOnce();
        forceTimer = setTimeout(() => rejectNow(code, message), 3_000);
        forceTimer.unref();
      };

      const appendText = (text: string): void => {
        const cleaned = redactWorkspaceRoot(
          stripAnsi(text).replace(/\0/g, ""),
          request.workspaceRoot,
        );
        if (cleaned.length === 0) return;

        const next = output + cleaned;
        if (Buffer.byteLength(next, "utf8") > this.config.maxOutputBytes) {
          terminateAndReject("AGENT_OUTPUT_LIMIT", OUTPUT_LIMIT_MESSAGE);
          return;
        }

        output = next;
        this.emit(request.onEvent, { type: "text", text: cleaned });
      };

      const addTool = (name: string): void => {
        const normalized = normalizeToolName(name);
        if (normalized === undefined || tools.has(normalized) || tools.size >= MAX_TOOL_NAMES)
          return;
        tools.add(normalized);
        this.emit(request.onEvent, { type: "tool", name: normalized });
      };

      const consumeLine = (line: string): void => {
        if (settled) return;
        const trimmed = line.trim();
        if (trimmed.length === 0) return;

        let event: unknown;
        try {
          event = JSON.parse(trimmed);
        } catch {
          // OpenCode may emit non-JSON diagnostics; they are intentionally ignored.
          return;
        }
        if (typeof event !== "object" || event === null || Array.isArray(event)) return;

        const record = event as Record<string, unknown>;
        const part = (record.part ?? {}) as Record<string, unknown>;

        if (record.type === "text" && typeof part.text === "string") {
          appendText(part.text);
          return;
        }

        if (record.type === "tool_use" && typeof part.tool === "string") {
          addTool(part.tool);
          return;
        }

        if (record.type === "error") {
          const error = (record.error ?? {}) as Record<string, unknown>;
          const kind = typeof error.type === "string" ? error.type : "unknown";
          const message = sanitizeError(error.message, request.workspaceRoot);
          const detail = message.length > 0 ? `${kind}: ${message}` : kind;
          terminateAndReject(
            "AGENT_PROVIDER_ERROR",
            `OpenCode reported an error (${truncate(detail, 500)}).`,
          );
        }
      };

      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        void killOnce();
        forceTimer = setTimeout(() => rejectNow("AGENT_TIMEOUT", TIMEOUT_MESSAGE), 3_000);
        forceTimer.unref();
      }, this.config.timeoutMs);
      timeoutTimer.unref();

      request.signal.addEventListener("abort", onAbort, { once: true });
      if (request.signal.aborted) onAbort();

      child.once("error", (error: Error) => {
        if (isErrnoError(error, "ENOENT")) {
          terminateAndReject(
            "AGENT_COMMAND_NOT_FOUND",
            "OpenCode command was not found. Set agents.opencode.command to an executable path.",
          );
          return;
        }
        terminateAndReject("AGENT_START_FAILED", "OpenCode command could not be started.");
      });

      child.stdout?.on("data", (chunk: Buffer) => {
        if (settled) return;
        streamBytes += chunk.length;
        if (streamBytes > maxStreamBytes) {
          terminateAndReject("AGENT_OUTPUT_LIMIT", OUTPUT_LIMIT_MESSAGE);
          return;
        }

        stdoutBuffer += chunk.toString("utf8");
        let newline = stdoutBuffer.indexOf("\n");
        while (newline >= 0) {
          const line = stdoutBuffer.slice(0, newline).replace(/\r$/, "");
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          consumeLine(line);
          newline = stdoutBuffer.indexOf("\n");
        }

        if (Buffer.byteLength(stdoutBuffer, "utf8") > maxStreamBytes) {
          terminateAndReject("AGENT_OUTPUT_LIMIT", OUTPUT_LIMIT_MESSAGE);
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes > 1024 * 1024) {
          terminateAndReject("AGENT_OUTPUT_LIMIT", OUTPUT_LIMIT_MESSAGE);
        }
      });

      child.once("close", (exitCode) => {
        if (settled) return;

        if (stdoutBuffer.length > 0) {
          consumeLine(stdoutBuffer);
          stdoutBuffer = "";
          if (settled) return;
        }

        if (aborted) {
          rejectNow("AGENT_CANCELLED", CANCELLED_MESSAGE);
          return;
        }
        if (timedOut) {
          rejectNow("AGENT_TIMEOUT", TIMEOUT_MESSAGE);
          return;
        }
        if (pendingError !== undefined) {
          rejectNow(pendingError.code, pendingError.message);
          return;
        }
        if (exitCode !== 0) {
          this.logger?.debug("opencode exited with a non-zero code", {
            exitCode,
            stderrBytes,
          });
          rejectNow(
            "AGENT_FAILED",
            exitCode === null
              ? "OpenCode was terminated."
              : `OpenCode exited with code ${exitCode}.`,
          );
          return;
        }

        settled = true;
        cleanup();
        resolve({
          text: redactWorkspaceRoot(output, request.workspaceRoot),
          toolsUsed: [...tools],
          durationMs: Date.now() - startedAt,
        });
      });
    });
  }

  private emit(listener: ((event: AgentRunEvent) => void) | undefined, event: AgentRunEvent): void {
    try {
      listener?.(event);
    } catch {
      // A progress listener must not break the agent process.
    }
  }
}
