import { describe, expect, it } from "vitest";
import { runCommand } from "../../src/services/process/run.js";
import { BridgeError } from "../../src/shared/errors.js";

describe("runCommand", () => {
  it("captures stdout and a zero exit code", async () => {
    const result = await runCommand(process.execPath, [
      "-e",
      "process.stdout.write('hello'); process.stderr.write('warn');",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stdout).toBe("hello");
    expect(result.stderr).toBe("warn");
    expect(result.stdoutTruncated).toBe(false);
    expect(result.stderrTruncated).toBe(false);
    expect(result.timedOut).toBe(false);
  });

  it("reports non-zero exit codes without throwing", async () => {
    const result = await runCommand(process.execPath, [
      "-e",
      "process.stderr.write('failed'); process.exit(3);",
    ]);

    expect(result.exitCode).toBe(3);
    expect(result.stderr).toBe("failed");
    expect(result.timedOut).toBe(false);
  });

  it("passes arguments literally without a shell", async () => {
    const args = ["a b", "$(echo injected)", "c;d", "quote'\"text"];
    const result = await runCommand(process.execPath, [
      "-e",
      "process.stdout.write(process.argv.slice(1).join('|'));",
      ...args,
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(args.join("|"));
  });

  it("kills a child that exceeds the stdout limit", async () => {
    const result = await runCommand(
      process.execPath,
      ["-e", "process.stdout.write('x'.repeat(100000));"],
      { maxOutputBytes: 1_000, timeoutMs: 5_000 },
    );

    expect(result.stdoutTruncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(1_000);
    expect(result.stdout).toBe("x".repeat(result.stdout.length));
  });

  it("kills a child that exceeds the stderr limit", async () => {
    const result = await runCommand(
      process.execPath,
      ["-e", "process.stderr.write('y'.repeat(100000));"],
      { maxErrorBytes: 500, timeoutMs: 5_000 },
    );

    expect(result.stderrTruncated).toBe(true);
    expect(result.stderr.length).toBeLessThanOrEqual(500);
  });

  it("reports timeouts and kills the child", async () => {
    const started = Date.now();
    const result = await runCommand(
      process.execPath,
      ["-e", "setTimeout(() => process.stdout.write('late'), 10000);"],
      { timeoutMs: 200 },
    );

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("writes stdin and closes it", async () => {
    const result = await runCommand(
      process.execPath,
      ["-e", "process.stdout.write(require('fs').readFileSync(0, 'utf8'));"],
      { stdin: "stdin-payload" },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("stdin-payload");
  });

  it("throws a structured error when the command is missing", async () => {
    await expect(
      runCommand("agent-bridge-surely-missing-command-7f5c", ["--version"]),
    ).rejects.toMatchObject({
      name: "BridgeError",
      code: "COMMAND_NOT_FOUND",
    });

    try {
      await runCommand("agent-bridge-surely-missing-command-7f5c", []);
      expect.unreachable("expected runCommand to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(BridgeError);
    }
  });

  it("rejects invalid limits synchronously", () => {
    expect(() => runCommand(process.execPath, ["--version"], { timeoutMs: 0 })).toThrow(
      BridgeError,
    );
    expect(() => runCommand(process.execPath, ["--version"], { maxOutputBytes: 0 })).toThrow(
      BridgeError,
    );
  });
});
