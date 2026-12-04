import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  CONTROL_PROTOCOL_VERSION,
  CONTROL_READY_PREFIX,
  type ControlShutdownReason,
  createControlChannel,
  formatControlReadyLine,
} from "../../src/cli/control-stdio.js";

function nextTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function readyPayload() {
  return {
    version: "0.7.0",
    mcpUrl: "http://127.0.0.1:8765/mcp",
    healthUrl: "http://127.0.0.1:8765/health",
    uiUrl: "http://127.0.0.1:8765/ui/#token=abc123",
    tunnelState: "running",
  } as const;
}

describe("control-stdio", () => {
  it("formats the ready handshake as one tab-separated line", () => {
    const line = formatControlReadyLine(readyPayload());

    expect(line).toBe(
      `${CONTROL_READY_PREFIX}\t${CONTROL_PROTOCOL_VERSION}\t0.7.0\thttp://127.0.0.1:8765/mcp\thttp://127.0.0.1:8765/health\thttp://127.0.0.1:8765/ui/#token=abc123\trunning\n`,
    );
  });

  it("keeps an empty UI field when the UI is disabled", () => {
    const line = formatControlReadyLine({
      version: "0.7.0",
      mcpUrl: "http://127.0.0.1:8765/mcp",
      healthUrl: "http://127.0.0.1:8765/health",
      tunnelState: "disabled",
    });

    expect(line).toBe(
      `${CONTROL_READY_PREFIX}\t${CONTROL_PROTOCOL_VERSION}\t0.7.0\thttp://127.0.0.1:8765/mcp\thttp://127.0.0.1:8765/health\t\tdisabled\n`,
    );
  });

  it("rejects fields with protocol separators or empty required values", () => {
    expect(() =>
      formatControlReadyLine({
        ...readyPayload(),
        mcpUrl: "http://127.0.0.1:8765/mcp\ninjected",
      }),
    ).toThrow(/invalid/i);
    expect(() =>
      formatControlReadyLine({
        ...readyPayload(),
        version: "",
      }),
    ).toThrow(/empty/i);
    expect(() =>
      formatControlReadyLine({
        ...readyPayload(),
        healthUrl: "",
      }),
    ).toThrow(/empty/i);
  });

  it("writes the ready line once", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const channel = createControlChannel({ input, output, onShutdown: vi.fn() });
    const data = new Promise<string>((resolve) => {
      output.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8")));
    });

    channel.ready(readyPayload());
    channel.ready(readyPayload());

    expect(await data).toBe(formatControlReadyLine(readyPayload()));
    expect(output.readableLength).toBe(0);
    channel.dispose();
  });

  it("requests shutdown on the shutdown command exactly once", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const received: ControlShutdownReason[] = [];
    const shutdown = new Promise<ControlShutdownReason>((resolve) => {
      createControlChannel({
        input,
        output,
        onShutdown: (reason) => {
          received.push(reason);
          resolve(reason);
        },
      });
    });

    input.write("unknown\n");
    await nextTick();
    expect(received).toEqual([]);

    input.write("shutdown\n");
    expect(await shutdown).toBe("command");

    input.write("shutdown\n");
    await nextTick();
    expect(received).toEqual(["command"]);
  });

  it("treats input EOF as the supervisor disappearing", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const shutdown = new Promise<ControlShutdownReason>((resolve) => {
      createControlChannel({ input, output, onShutdown: resolve });
    });

    input.end();

    expect(await shutdown).toBe("disconnect");
  });

  it("does not request shutdown when disposed before EOF", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const onShutdown = vi.fn();
    const channel = createControlChannel({ input, output, onShutdown });

    channel.dispose();
    input.end();
    await nextTick();

    expect(onShutdown).not.toHaveBeenCalled();
  });
});
