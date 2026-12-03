import { execFile } from "node:child_process";

export interface ProbeOptions {
  readonly timeoutMs?: number;
  readonly maxBuffer?: number;
}

export interface ProbeResult {
  readonly available: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

/**
 * Runs a fixed executable without a shell. Used only for `doctor`; no user
 * input is interpolated into the command.
 */
export function probeCommand(
  command: string,
  args: readonly string[] = ["--version"],
  options: ProbeOptions = {},
): Promise<ProbeResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        encoding: "utf8",
        timeout: options.timeoutMs ?? 2_000,
        maxBuffer: options.maxBuffer ?? 64 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const result = {
          stdout: stdout.trim(),
          stderr: stderr.trim(),
        };

        if (error) {
          resolve({
            available: false,
            ...result,
            error: error.message,
          });
          return;
        }

        resolve({ available: true, ...result });
      },
    );
  });
}
