import { spawn } from "node:child_process";
import { BridgeError, isErrnoError } from "../../shared/errors.js";

export interface RunCommandOptions {
  /** Working directory for the child process. */
  readonly cwd?: string;
  /** Explicit environment. Pass a sanitized environment for Git. */
  readonly env?: NodeJS.ProcessEnv;
  /** Defaults to 10 seconds. */
  readonly timeoutMs?: number;
  /** Standard-output limit in bytes; defaults to 256 KiB. */
  readonly maxOutputBytes?: number;
  /** Standard-error limit in bytes; defaults to 64 KiB. */
  readonly maxErrorBytes?: number;
  /**
   * Optional stdin payload. Used only to compute the empty Git tree object for
   * SHA-256 repositories.
   */
  readonly stdin?: string | Buffer;
}

export interface RunCommandResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly timedOut: boolean;
}

function validateLimit(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new BridgeError(`${name} must be a positive integer.`, { code: "INVALID_ARGUMENT" });
  }
}

/**
 * Runs a fixed executable with a fixed argument array and no shell.
 *
 * Output is bounded in memory: when a stream exceeds its limit the child is
 * killed and the captured prefix is returned with the matching `*Truncated`
 * flag. A timeout also kills the child and reports `timedOut`.
 *
 * Spawn failures throw a `BridgeError` (`COMMAND_NOT_FOUND` for ENOENT,
 * `COMMAND_START_FAILED` otherwise) because callers expect a structured result
 * for a process that actually started. This runner is intended for Git only;
 * there is no arbitrary command tool.
 */
export function runCommand(
  command: string,
  args: readonly string[],
  options: RunCommandOptions = {},
): Promise<RunCommandResult> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxOutputBytes = options.maxOutputBytes ?? 256 * 1024;
  const maxErrorBytes = options.maxErrorBytes ?? 64 * 1024;

  validateLimit("timeoutMs", timeoutMs);
  validateLimit("maxOutputBytes", maxOutputBytes);
  validateLimit("maxErrorBytes", maxErrorBytes);

  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      reject(
        new BridgeError(`Command "${command}" could not be started.`, {
          code: "COMMAND_START_FAILED",
          cause: error,
        }),
      );
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const stop = (): void => {
      if (settled) return;
      try {
        child.kill("SIGKILL");
      } catch {
        // The process may already be gone.
      }
    };

    const capture = (
      chunk: Buffer,
      chunks: Buffer[],
      currentBytes: number,
      limit: number,
    ): { bytes: number; truncated: boolean } => {
      const remaining = limit - currentBytes;
      if (remaining <= 0) {
        stop();
        return { bytes: currentBytes, truncated: true };
      }

      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        stop();
        return { bytes: limit, truncated: true };
      }

      chunks.push(chunk);
      return { bytes: currentBytes + chunk.length, truncated: false };
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled || stdoutTruncated) return;
      const captured = capture(chunk, stdoutChunks, stdoutBytes, maxOutputBytes);
      stdoutBytes = captured.bytes;
      stdoutTruncated = captured.truncated;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled || stderrTruncated) return;
      const captured = capture(chunk, stderrChunks, stderrBytes, maxErrorBytes);
      stderrBytes = captured.bytes;
      stderrTruncated = captured.truncated;
    });

    const settle = (result: RunCommandResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    child.on("error", (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      if (isErrnoError(error, "ENOENT")) {
        reject(
          new BridgeError(`Command "${command}" was not found.`, {
            code: "COMMAND_NOT_FOUND",
            cause: error,
          }),
        );
        return;
      }

      reject(
        new BridgeError(`Command "${command}" could not be started.`, {
          code: "COMMAND_START_FAILED",
          cause: error,
        }),
      );
    });

    child.on("close", (exitCode, signal) => {
      settle({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        stdoutTruncated,
        stderrTruncated,
        timedOut,
      });
    });

    // A closed stdin is required for commands such as `git hash-object --stdin`.
    child.stdin?.on("error", () => {
      // EPIPE is expected when the child exits before reading stdin.
    });
    child.stdin?.end(options.stdin);
  });
}
