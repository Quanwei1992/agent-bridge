import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyEnvOverrides,
  initConfig,
  loadConfig,
  loadConfigFile,
  saveConfig,
  serviceUrls,
} from "../../src/config/index.js";
import { configPath, resolveConfigHome } from "../../src/config/paths.js";
import { createDefaultConfig, parseConfig } from "../../src/config/schema.js";
import { ConfigError } from "../../src/shared/errors.js";
import { VERSION } from "../../src/shared/version.js";

const tempDirectories: string[] = [];

const DEFAULT_SECURITY = {
  allowOutsideWorkspace: false,
  blockedPaths: [".env", ".env.*", ".git", "**/*.pem", "**/*.key"],
  ignoredDirectories: [
    "node_modules",
    ".git",
    "dist",
    "build",
    "coverage",
    ".next",
    ".cache",
    ".venv",
    "venv",
    "__pycache__",
    "target",
    "vendor",
  ],
  maxFileBytes: 1_048_576,
  maxOutputBytes: 262_144,
  maxSearchResults: 100,
  maxTreeEntries: 500,
};

function makeHome(): string {
  const directory = mkdtempSync(join(tmpdir(), "agent-bridge-config-"));
  tempDirectories.push(directory);
  return directory;
}

function workspace(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "example",
    path: "C:\\projects\\example",
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirectories.length > 0) {
    const directory = tempDirectories.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("path resolution", () => {
  it("honors AGENT_BRIDGE_HOME", () => {
    const home = resolveConfigHome({
      platform: "win32",
      env: { AGENT_BRIDGE_HOME: "C:\\bridge-home" },
      home: "C:\\Users\\tester",
    });
    expect(home).toBe("C:\\bridge-home");
    expect(configPath({ platform: "win32", env: { AGENT_BRIDGE_HOME: "C:\\bridge-home" } })).toBe(
      "C:\\bridge-home\\config.json",
    );
  });

  it("uses APPDATA on Windows", () => {
    expect(
      resolveConfigHome({
        platform: "win32",
        env: { APPDATA: "C:\\Users\\tester\\AppData\\Roaming" },
        home: "C:\\Users\\tester",
      }),
    ).toBe("C:\\Users\\tester\\AppData\\Roaming\\agent-bridge");
  });

  it("falls back to the home directory on Windows", () => {
    expect(
      resolveConfigHome({
        platform: "win32",
        env: {},
        home: "C:\\Users\\tester",
      }),
    ).toBe("C:\\Users\\tester\\AppData\\Roaming\\agent-bridge");
  });

  it("uses Application Support on macOS", () => {
    expect(resolveConfigHome({ platform: "darwin", env: {}, home: "/Users/tester" })).toBe(
      "/Users/tester/Library/Application Support/agent-bridge",
    );
  });

  it("uses XDG_DATA_HOME on Linux", () => {
    expect(
      resolveConfigHome({
        platform: "linux",
        env: { XDG_DATA_HOME: "/var/data/tester" },
        home: "/home/tester",
      }),
    ).toBe("/var/data/tester/agent-bridge");
  });

  it("ignores relative XDG_DATA_HOME values", () => {
    expect(
      resolveConfigHome({
        platform: "linux",
        env: { XDG_DATA_HOME: "relative/data" },
        home: "/home/tester",
      }),
    ).toBe("/home/tester/.local/share/agent-bridge");
  });

  it("falls back to ~/.local/share on Linux", () => {
    expect(resolveConfigHome({ platform: "linux", env: {}, home: "/home/tester" })).toBe(
      "/home/tester/.local/share/agent-bridge",
    );
  });

  it("builds MCP and health URLs, including IPv6 hosts", () => {
    const base = createDefaultConfig();
    expect(serviceUrls(base)).toEqual({
      base: "http://127.0.0.1:8765",
      mcp: "http://127.0.0.1:8765/mcp",
      health: "http://127.0.0.1:8765/health",
    });

    const ipv6 = {
      ...base,
      server: { ...base.server, host: "::1", port: 9000 },
    };
    expect(serviceUrls(ipv6).mcp).toBe("http://[::1]:9000/mcp");
  });
});

describe("config v4 schema", () => {
  it("applies the documented defaults", () => {
    expect(createDefaultConfig()).toEqual({
      version: 4,
      server: {
        host: "127.0.0.1",
        port: 8765,
        allowedHosts: ["localhost", "127.0.0.1", "[::1]"],
        authTokenEnv: "AGENT_BRIDGE_HTTP_TOKEN",
      },
      tunnel: {
        provider: "openai",
        enabled: false,
        tunnelId: "",
        runtimeKey: "",
        command: "tunnel-client",
        proxy: "",
      },
      agents: {
        opencode: {
          enabled: false,
          command: "opencode",
          model: "",
          mode: "plan",
          timeoutMs: 600_000,
          maxOutputBytes: 1_048_576,
          maxConcurrent: 1,
        },
      },
      workspaces: [],
      security: DEFAULT_SECURITY,
      logging: { level: "info" },
    });
  });

  it("uses Phase 0 server/tunnel/logging rules", () => {
    const config = createDefaultConfig();
    for (const host of ["0.0.0.0", "192.168.1.5", "example.com", "::"]) {
      expect(() => parseConfig({ ...config, server: { ...config.server, host } })).toThrow(
        ConfigError,
      );
    }
    for (const port of [0, 65_536, 1.5]) {
      expect(() => parseConfig({ ...config, server: { ...config.server, port } })).toThrow(
        ConfigError,
      );
    }
    expect(() =>
      parseConfig({ ...config, server: { ...config.server, allowedHosts: ["*"] } }),
    ).toThrow(ConfigError);
  });

  it("accepts both IPv6 loopback spellings", () => {
    const config = createDefaultConfig();
    expect(parseConfig({ ...config, server: { ...config.server, host: "::1" } }).server.host).toBe(
      "::1",
    );
    expect(
      parseConfig({ ...config, server: { ...config.server, host: "[::1]" } }).server.host,
    ).toBe("[::1]");
  });

  it("validates the proxy URL and refuses embedded credentials", () => {
    const config = createDefaultConfig();
    expect(
      parseConfig({
        ...config,
        tunnel: { ...config.tunnel, proxy: "https://proxy.example.test:8443" },
      }).tunnel.proxy,
    ).toBe("https://proxy.example.test:8443");

    for (const proxy of [
      "ftp://proxy.example.test",
      "https://user:pass@proxy.example.test",
      "not-a-url",
    ]) {
      expect(() => parseConfig({ ...config, tunnel: { ...config.tunnel, proxy } })).toThrow(
        ConfigError,
      );
    }
  });

  it("validates the local token env name and tunnel key fields", () => {
    const config = createDefaultConfig();
    expect(() =>
      parseConfig({
        ...config,
        server: { ...config.server, authTokenEnv: "not a name" },
      }),
    ).toThrow(ConfigError);
    expect(() =>
      parseConfig({
        ...config,
        tunnel: { ...config.tunnel, runtimeKey: "bad\0key" },
      }),
    ).toThrow(ConfigError);
    expect(() =>
      parseConfig({
        ...config,
        tunnel: { ...config.tunnel, command: "" },
      }),
    ).toThrow(ConfigError);
  });

  it("rejects unknown keys at every level", () => {
    expect(() => parseConfig({ version: 4, extra: true })).toThrow(/Unrecognized key/);

    const config = createDefaultConfig();
    expect(() =>
      parseConfig({ ...config, server: { ...config.server, unexpected: "value" } }),
    ).toThrow(/server: Unrecognized key/);
    expect(() =>
      parseConfig({ ...config, security: { ...config.security, unexpected: true } }),
    ).toThrow(/security: Unrecognized key/);
    expect(() =>
      parseConfig({ ...config, workspaces: [workspace({ permissions: { extra: true } })] }),
    ).toThrow(/workspaces\.0\.permissions: Unrecognized key/);
  });

  it("rejects missing, unknown and non-object versions", () => {
    expect(() => parseConfig({})).toThrow(/missing "version" field/);
    expect(() => parseConfig({ version: 5 })).toThrow(/Unsupported .* version: 5/);
    expect(() => parseConfig({ version: "2" })).toThrow(/Unsupported .* version: 2/);
    expect(() => parseConfig({ version: null })).toThrow(/Unsupported .* version/);
    for (const input of [null, [], "config", 42]) {
      expect(() => parseConfig(input)).toThrow(/expected a JSON object/);
    }
  });

  it("rejects duplicate workspace ids", () => {
    expect(() =>
      parseConfig({
        version: 4,
        workspaces: [workspace(), workspace({ path: "C:\\projects\\other" })],
      }),
    ).toThrow(/workspace id "example" is duplicated/);
  });

  it("defaults workspace permissions to read allow, write deny, git read allow, agent run deny", () => {
    const config = parseConfig({ version: 4, workspaces: [workspace()] });
    expect(config.workspaces).toEqual([
      {
        id: "example",
        path: "C:\\projects\\example",
        permissions: {
          filesystem: { read: "allow", write: "deny" },
          git: { read: "allow" },
          agent: { run: "deny" },
        },
      },
    ]);
    expect(config.workspaces[0]?.name).toBeUndefined();
  });

  it("accepts explicit workspace names and permissions", () => {
    const config = parseConfig({
      version: 4,
      workspaces: [
        workspace({
          name: "Example Project",
          permissions: {
            filesystem: { read: "deny", write: "allow" },
            git: { read: "deny" },
          },
        }),
      ],
    });
    expect(config.workspaces[0]).toMatchObject({
      name: "Example Project",
      permissions: {
        filesystem: { read: "deny", write: "allow" },
        git: { read: "deny" },
      },
    });
  });

  it("rejects invalid workspace ids, names and paths", () => {
    for (const id of ["", "Uppercase", "-leading", "with space", "a".repeat(65)]) {
      expect(() => parseConfig({ version: 4, workspaces: [workspace({ id })] })).toThrow(
        ConfigError,
      );
    }

    expect(() => parseConfig({ version: 4, workspaces: [workspace({ name: "" })] })).toThrow(
      ConfigError,
    );
    expect(() =>
      parseConfig({ version: 4, workspaces: [workspace({ name: "n".repeat(101) })] }),
    ).toThrow(ConfigError);

    for (const path of ["", " ", "p".repeat(4097), "bad\0path"]) {
      expect(() => parseConfig({ version: 4, workspaces: [workspace({ path })] })).toThrow(
        ConfigError,
      );
    }
  });

  it("rejects unsupported permission policies", () => {
    expect(() =>
      parseConfig({
        version: 4,
        workspaces: [
          workspace({
            permissions: {
              filesystem: { read: "approval", write: "deny" },
              git: { read: "allow" },
            },
          }),
        ],
      }),
    ).toThrow(ConfigError);

    expect(() =>
      parseConfig({
        version: 4,
        workspaces: [
          workspace({
            permissions: {
              filesystem: { read: "allow", write: "deny" },
              git: { read: "allow" },
              agent: { run: "approval" },
            },
          }),
        ],
      }),
    ).toThrow(ConfigError);
  });

  it("accepts an explicit agent.run permission", () => {
    const config = parseConfig({
      version: 4,
      workspaces: [
        workspace({
          permissions: {
            filesystem: { read: "allow", write: "deny" },
            git: { read: "allow" },
            agent: { run: "allow" },
          },
        }),
      ],
    });
    expect(config.workspaces[0]?.permissions.agent.run).toBe("allow");
  });

  it("validates agents.opencode settings", () => {
    const config = createDefaultConfig();
    const enabled = parseConfig({
      ...config,
      agents: {
        opencode: {
          ...config.agents.opencode,
          enabled: true,
          command: "C:\\tools\\opencode.exe",
          model: "provider/model",
          mode: "build",
          timeoutMs: 120_000,
          maxOutputBytes: 2_097_152,
          maxConcurrent: 2,
        },
      },
    });
    expect(enabled.agents.opencode).toMatchObject({
      enabled: true,
      mode: "build",
      model: "provider/model",
      maxConcurrent: 2,
    });

    for (const opencode of [
      { command: "" },
      { command: "bad\0command" },
      { mode: "execute" },
      { timeoutMs: 9_999 },
      { maxOutputBytes: 1023 },
      { maxConcurrent: 5 },
      { unexpected: true },
    ]) {
      expect(() =>
        parseConfig({
          ...config,
          agents: { opencode: { ...config.agents.opencode, ...opencode } },
        }),
      ).toThrow(ConfigError);
    }
  });

  it("rejects allowOutsideWorkspace", () => {
    expect(() =>
      parseConfig({
        version: 4,
        security: { allowOutsideWorkspace: true },
      }),
    ).toThrow(/allowOutsideWorkspace must be false/);
  });

  it("accepts custom blocked paths and rejects unsafe patterns", () => {
    const config = parseConfig({
      version: 4,
      security: { blockedPaths: ["secrets/**", "*.pem"] },
    });
    expect(config.security.blockedPaths).toEqual(["secrets/**", "*.pem"]);

    for (const pattern of [
      "",
      "/etc/passwd",
      "C:\\Windows\\system.ini",
      "C:/Windows/system.ini",
      "\\\\server\\share\\file",
      "../secret",
      "secrets/../../secret",
      "!important",
      "bad\0pattern",
      "p".repeat(201),
    ]) {
      expect(() => parseConfig({ version: 4, security: { blockedPaths: [pattern] } })).toThrow(
        ConfigError,
      );
    }

    expect(() =>
      parseConfig({
        version: 4,
        security: { blockedPaths: Array.from({ length: 101 }, (_, index) => `x${index}`) },
      }),
    ).toThrow(/at most 100/);
  });

  it("accepts custom ignored directories and rejects paths", () => {
    const config = parseConfig({
      version: 4,
      security: { ignoredDirectories: ["node_modules", "custom-cache"] },
    });
    expect(config.security.ignoredDirectories).toEqual(["node_modules", "custom-cache"]);

    for (const directory of ["", "a/b", "a\\b", ".", "..", "bad\0name"]) {
      expect(() =>
        parseConfig({ version: 4, security: { ignoredDirectories: [directory] } }),
      ).toThrow(ConfigError);
    }

    expect(() =>
      parseConfig({
        version: 4,
        security: {
          ignoredDirectories: Array.from({ length: 101 }, (_, index) => `dir${index}`),
        },
      }),
    ).toThrow(/at most 100/);
  });

  it("validates security limits", () => {
    const config = parseConfig({
      version: 4,
      security: {
        maxFileBytes: 1024,
        maxOutputBytes: 1_048_576,
        maxSearchResults: 500,
        maxTreeEntries: 2000,
      },
    });
    expect(config.security).toMatchObject({
      maxFileBytes: 1024,
      maxOutputBytes: 1_048_576,
      maxSearchResults: 500,
      maxTreeEntries: 2000,
    });

    for (const [key, value] of [
      ["maxFileBytes", 1023],
      ["maxFileBytes", 8_388_609],
      ["maxFileBytes", 1.5],
      ["maxOutputBytes", 1023],
      ["maxOutputBytes", 1_048_577],
      ["maxSearchResults", 0],
      ["maxSearchResults", 501],
      ["maxTreeEntries", 0],
      ["maxTreeEntries", 2001],
    ] as const) {
      expect(() => parseConfig({ version: 4, security: { [key]: value } })).toThrow(ConfigError);
    }
  });
});

describe("config v1 migration", () => {
  it("migrates a v1 file in memory", () => {
    const migrated = parseConfig({ version: 1 });
    expect(migrated).toEqual(createDefaultConfig());
  });

  it("preserves v1 server, tunnel and logging settings", () => {
    const migrated = parseConfig({
      version: 1,
      server: { host: "localhost", port: 9001, authTokenEnv: "CUSTOM_TOKEN" },
      tunnel: { enabled: true, tunnelId: "legacy-tunnel", proxy: "" },
      logging: { level: "debug" },
    });

    expect(migrated.version).toBe(4);
    expect(migrated.server).toMatchObject({
      host: "localhost",
      port: 9001,
      authTokenEnv: "CUSTOM_TOKEN",
      allowedHosts: ["localhost", "127.0.0.1", "[::1]"],
    });
    expect(migrated.tunnel).toMatchObject({ enabled: true, tunnelId: "legacy-tunnel" });
    expect(migrated.logging.level).toBe("debug");
    expect(migrated.workspaces).toEqual([]);
    expect(migrated.security).toEqual(DEFAULT_SECURITY);
  });

  it("rejects v2 fields on a v1 file", () => {
    expect(() => parseConfig({ version: 1, workspaces: [] })).toThrow(
      /Unrecognized key: "workspaces"/,
    );
    expect(() => parseConfig({ version: 1, security: {} })).toThrow(/Unrecognized key: "security"/);
  });

  it("keeps the v1 file on disk unchanged when loading", () => {
    const home = makeHome();
    const path = configPath({ env: { AGENT_BRIDGE_HOME: home } });
    writeFileSync(path, JSON.stringify({ version: 1, server: { port: 9002 } }, null, 2), "utf8");

    const loaded = loadConfigFile({ env: { AGENT_BRIDGE_HOME: home } });
    expect(loaded.version).toBe(4);
    expect(loaded.server.port).toBe(9002);

    const onDisk = JSON.parse(readFileSync(path, "utf8")) as {
      version: number;
      security?: unknown;
    };
    expect(onDisk.version).toBe(1);
    expect(onDisk.security).toBeUndefined();
  });
});

describe("config v2 migration", () => {
  it("migrates v2 workspaces and adds agent defaults", () => {
    const migrated = parseConfig({
      version: 2,
      workspaces: [
        {
          id: "legacy",
          path: "C:\\projects\\legacy",
          permissions: {
            filesystem: { read: "allow", write: "allow" },
            git: { read: "deny" },
          },
        },
      ],
    });

    expect(migrated.version).toBe(4);
    expect(migrated.agents.opencode).toMatchObject({ enabled: false, mode: "plan" });
    expect(migrated.workspaces[0]?.permissions.agent.run).toBe("deny");
  });

  it("rejects v3-only fields on a v2 file", () => {
    expect(() => parseConfig({ version: 2, agents: { opencode: { enabled: true } } })).toThrow(
      /Unrecognized key/,
    );

    expect(() =>
      parseConfig({
        version: 2,
        workspaces: [
          {
            id: "legacy",
            path: "C:\\projects\\legacy",
            permissions: {
              filesystem: { read: "allow", write: "deny" },
              git: { read: "allow" },
              agent: { run: "allow" },
            },
          },
        ],
      }),
    ).toThrow(/Unrecognized key/);
  });
});

describe("config v3 migration", () => {
  it("migrates v3 tunnel env names to local key fields", () => {
    const migrated = parseConfig({
      version: 3,
      tunnel: {
        enabled: true,
        tunnelId: "tunnel-legacy",
        runtimeKeyEnv: "CUSTOM_TUNNEL_KEY",
      },
    });

    expect(migrated.version).toBe(4);
    expect(migrated.tunnel).toMatchObject({
      enabled: true,
      tunnelId: "tunnel-legacy",
      runtimeKey: "",
      command: "tunnel-client",
    });
    expect("runtimeKeyEnv" in migrated.tunnel).toBe(false);
  });

  it("rejects v4-only tunnel fields on a v3 file", () => {
    expect(() => parseConfig({ version: 3, tunnel: { runtimeKey: "sk-test" } })).toThrow(
      /Unrecognized key/,
    );
    expect(() => parseConfig({ version: 3, tunnel: { command: "tunnel-client.exe" } })).toThrow(
      /Unrecognized key/,
    );
  });
});

describe("environment overrides", () => {
  it("applies host, port and log level overrides", () => {
    const config = applyEnvOverrides(createDefaultConfig(), {
      AGENT_BRIDGE_HOST: "localhost",
      AGENT_BRIDGE_PORT: "9900",
      AGENT_BRIDGE_LOG_LEVEL: "debug",
    });

    expect(config.server.host).toBe("localhost");
    expect(config.server.port).toBe(9900);
    expect(config.logging.level).toBe("debug");
  });

  it("returns the input config when no overrides are present", () => {
    const config = createDefaultConfig();
    expect(applyEnvOverrides(config, {})).toBe(config);
  });

  it("preserves workspaces and security", () => {
    const config = parseConfig({ version: 4, workspaces: [workspace()] });
    const overridden = applyEnvOverrides(config, { AGENT_BRIDGE_PORT: "9003" });
    expect(overridden.workspaces).toEqual(config.workspaces);
    expect(overridden.security).toEqual(config.security);
  });

  it("rejects invalid ports and log levels", () => {
    const config = createDefaultConfig();
    for (const port of ["0", "abc", "65536", "-1"]) {
      expect(() => applyEnvOverrides(config, { AGENT_BRIDGE_PORT: port })).toThrow(ConfigError);
    }
    expect(() => applyEnvOverrides(config, { AGENT_BRIDGE_LOG_LEVEL: "verbose" })).toThrow(
      ConfigError,
    );
  });

  it("cannot relax the loopback-only rule", () => {
    expect(() =>
      applyEnvOverrides(createDefaultConfig(), { AGENT_BRIDGE_HOST: "0.0.0.0" }),
    ).toThrow(ConfigError);
  });

  it("loadConfigFile skips env overrides while loadConfig applies them", () => {
    const home = makeHome();
    initConfig({ env: { AGENT_BRIDGE_HOME: home } });
    const env = { AGENT_BRIDGE_HOME: home, AGENT_BRIDGE_PORT: "9100" };

    expect(loadConfigFile({ env }).server.port).toBe(8765);
    expect(loadConfig({ env }).server.port).toBe(9100);
    expect(loadConfig({ env }, { applyEnv: false }).server.port).toBe(8765);
  });
});

describe("config lifecycle", () => {
  it("reports a helpful error when the config is missing", () => {
    const home = makeHome();
    expect(() => loadConfig({ env: { AGENT_BRIDGE_HOME: home } })).toThrow(
      /Config not found .*agent-bridge init/s,
    );
  });

  it("initializes v4 defaults, reloads and applies env overrides", () => {
    const home = makeHome();
    const created = initConfig({ env: { AGENT_BRIDGE_HOME: home } });
    expect(created.path).toBe(join(home, "config.json"));
    expect(created.config.version).toBe(4);
    expect(created.config).toEqual(createDefaultConfig());

    const raw = JSON.parse(readFileSync(created.path, "utf8")) as { version: number };
    expect(raw.version).toBe(4);

    const loaded = loadConfig({
      env: { AGENT_BRIDGE_HOME: home, AGENT_BRIDGE_PORT: "9100" },
    });
    expect(loaded.server.port).toBe(9100);
    expect(JSON.parse(readFileSync(created.path, "utf8")).server.port).toBe(8765);

    if (process.platform !== "win32") {
      expect(statSync(created.path).mode & 0o777).toBe(0o600);
    }
  });

  it("refuses to overwrite an existing config without --force", () => {
    const home = makeHome();
    initConfig({ env: { AGENT_BRIDGE_HOME: home } });
    expect(() => initConfig({ env: { AGENT_BRIDGE_HOME: home } })).toThrow(/already exists/);
  });

  it("overwrites an existing v1 config with --force", () => {
    const home = makeHome();
    const path = configPath({ env: { AGENT_BRIDGE_HOME: home } });
    initConfig({ env: { AGENT_BRIDGE_HOME: home } });
    writeFileSync(path, JSON.stringify({ version: 1, server: { port: 1234 } }), "utf8");

    initConfig({ env: { AGENT_BRIDGE_HOME: home } }, { force: true });
    expect(loadConfig({ env: { AGENT_BRIDGE_HOME: home } })).toEqual(createDefaultConfig());
    expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(4);
  });

  it("rejects malformed JSON", () => {
    const home = makeHome();
    initConfig({ env: { AGENT_BRIDGE_HOME: home } });
    const path = configPath({ env: { AGENT_BRIDGE_HOME: home } });
    writeFileSync(path, "{ nope", "utf8");
    expect(() => loadConfig({ env: { AGENT_BRIDGE_HOME: home } })).toThrow(/not valid JSON/);
  });

  it("rejects unknown keys on load", () => {
    const home = makeHome();
    initConfig({ env: { AGENT_BRIDGE_HOME: home } });
    const path = configPath({ env: { AGENT_BRIDGE_HOME: home } });
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.tunnel.extra = true;
    writeFileSync(path, JSON.stringify(config), "utf8");

    expect(() => loadConfig({ env: { AGENT_BRIDGE_HOME: home } })).toThrow(
      /tunnel: Unrecognized key/,
    );
  });

  it("saves and reloads a v4 config with a workspace", () => {
    const home = makeHome();
    const config = parseConfig({
      version: 4,
      workspaces: [
        workspace({
          id: "saved-project",
          name: "Saved Project",
          path: "D:\\projects\\saved",
          permissions: {
            filesystem: { read: "allow", write: "allow" },
            git: { read: "allow" },
          },
        }),
      ],
    });

    const path = saveConfig(config, { env: { AGENT_BRIDGE_HOME: home } });
    expect(path).toBe(join(home, "config.json"));
    expect(readFileSync(path, "utf8").endsWith("\n")).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(4);
    expect(loadConfigFile({ env: { AGENT_BRIDGE_HOME: home } })).toEqual(config);
    expect(readdirSync(home).filter((name) => name.includes(".tmp"))).toEqual([]);

    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });

  it("saveConfig creates the config directory and overwrites atomically", () => {
    const home = makeHome();
    const nested = join(home, "nested", "home");
    const first = createDefaultConfig();
    saveConfig(first, { env: { AGENT_BRIDGE_HOME: nested } });

    const second = parseConfig({
      ...first,
      server: { ...first.server, port: 9010 },
      workspaces: [workspace()],
    });
    saveConfig(second, { env: { AGENT_BRIDGE_HOME: nested } });
    expect(loadConfigFile({ env: { AGENT_BRIDGE_HOME: nested } })).toEqual(second);
  });

  it("saveConfig validates before writing", () => {
    const home = makeHome();
    const config = { ...createDefaultConfig(), unexpected: true } as unknown as ReturnType<
      typeof createDefaultConfig
    >;
    expect(() => saveConfig(config, { env: { AGENT_BRIDGE_HOME: home } })).toThrow(ConfigError);
    expect(readdirSync(home)).toEqual([]);
  });

  it("saveConfig upgrades a v1-shaped object to v4", () => {
    const home = makeHome();
    const path = saveConfig({ version: 1 } as unknown as ReturnType<typeof createDefaultConfig>, {
      env: { AGENT_BRIDGE_HOME: home },
    });
    const written = JSON.parse(readFileSync(path, "utf8")) as { version: number };
    expect(written.version).toBe(4);
  });

  it("keeps the package version in sync with the shared constant", () => {
    const packageJson = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    expect(packageJson.version).toBe(VERSION);
  });
});
