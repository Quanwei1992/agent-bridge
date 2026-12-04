import { describe, expect, it } from "vitest";
import { resolveTunnelCommand } from "../../src/tunnel/resolve.js";

describe("resolveTunnelCommand", () => {
  it("keeps an explicitly configured command", () => {
    const result = resolveTunnelCommand("C:\\tools\\tunnel-client.exe", {
      platform: "win32",
      execPath: "C:\\app\\bridge\\node.exe",
      exists: () => false,
    });
    expect(result).toEqual({
      path: "C:\\tools\\tunnel-client.exe",
      source: "configured",
    });
  });

  it("prefers the bundled executable next to node.exe", () => {
    const bundled = "C:\\app\\bridge\\tunnel-client.exe";
    const result = resolveTunnelCommand("tunnel-client", {
      platform: "win32",
      execPath: "C:\\app\\bridge\\node.exe",
      env: { APPDATA: "C:\\Users\\test\\AppData\\Roaming" },
      exists: (path) => path === bundled,
    });
    expect(result).toEqual({ path: bundled, source: "bundled" });
  });

  it("uses the data-directory installation when no bundle exists", () => {
    const installed = "C:\\Users\\test\\AppData\\Roaming\\agent-bridge\\bin\\tunnel-client.exe";
    const result = resolveTunnelCommand("tunnel-client", {
      platform: "win32",
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      env: { APPDATA: "C:\\Users\\test\\AppData\\Roaming" },
      exists: (path) => path === installed,
    });
    expect(result).toEqual({ path: installed, source: "installed" });
  });

  it("falls back to PATH for the default command", () => {
    const result = resolveTunnelCommand("tunnel-client", {
      platform: "win32",
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      env: { APPDATA: "C:\\Users\\test\\AppData\\Roaming" },
      exists: () => false,
    });
    expect(result).toEqual({ path: "tunnel-client", source: "path" });
  });

  it("uses a POSIX executable name and data directory on non-Windows", () => {
    const result = resolveTunnelCommand("tunnel-client", {
      platform: "linux",
      execPath: "/opt/agent-bridge/node",
      env: { XDG_DATA_HOME: "/home/test/.local/share" },
      exists: () => false,
    });
    expect(result).toEqual({ path: "tunnel-client", source: "path" });
  });
});
