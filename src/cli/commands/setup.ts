import { existsSync } from "node:fs";
import { Command } from "commander";
import { configPath, loadConfigFile, saveConfig } from "../../config/index.js";
import { type BridgeConfig, createInitialConfig, parseConfig } from "../../config/schema.js";
import { detectDesktopCommand } from "../../desktop/launcher.js";
import { probeCommand } from "../../services/process/probe.js";
import { BridgeError, ConfigError } from "../../shared/errors.js";
import { installTunnel } from "../../tunnel/install.js";
import { resolveTunnelCommand } from "../../tunnel/resolve.js";
import { findOpenCodeCli } from "../detect-tools.js";
import { parseWorkspacePreset, type WorkspacePreset } from "../presets.js";
import { askSecret, Prompter } from "../prompt.js";
import { addWorkspaceToConfig, findWorkspaceByPath, setWorkspacePreset } from "./workspace.js";

export interface SetupAgentInput {
  readonly enabled: boolean;
  readonly command?: string;
  readonly model?: string;
  readonly mode?: "plan" | "build";
}

export interface SetupWorkspaceInput {
  readonly path: string;
  readonly preset: WorkspacePreset;
  readonly id?: string;
  readonly name?: string;
}

export interface SetupDesktopInput {
  readonly enabled: boolean;
  readonly command?: string;
  readonly allowComposerDraftLink?: boolean;
}

export interface SetupInput {
  readonly tunnel?: {
    readonly enabled: boolean;
    readonly tunnelId?: string;
    readonly runtimeKey?: string;
    readonly command?: string;
    readonly proxy?: string;
  };
  readonly workspace?: SetupWorkspaceInput;
  readonly agent?: SetupAgentInput;
  readonly desktop?: SetupDesktopInput;
}

export interface SetupCliOptions {
  readonly yes?: boolean;
  readonly local?: boolean;
  readonly tunnelId?: string;
  readonly runtimeKey?: string;
  readonly proxy?: string;
  readonly workspace?: string;
  readonly id?: string;
  readonly name?: string;
  readonly preset?: string;
  readonly enableAgent?: boolean;
  readonly agentCommand?: string;
  readonly agentModel?: string;
  readonly mode?: string;
  readonly allowBuild?: boolean;
  readonly desktopHandoff?: boolean;
  readonly desktopCommand?: string;
  readonly allowComposerDraftLink?: boolean;
}

/** Applies setup choices without touching the filesystem. */
export function applySetup(config: BridgeConfig, input: SetupInput): BridgeConfig {
  let next: BridgeConfig = { ...config };

  if (input.tunnel !== undefined) {
    next = {
      ...next,
      tunnel: {
        ...next.tunnel,
        enabled: input.tunnel.enabled,
        ...(input.tunnel.tunnelId === undefined ? {} : { tunnelId: input.tunnel.tunnelId }),
        ...(input.tunnel.runtimeKey === undefined ? {} : { runtimeKey: input.tunnel.runtimeKey }),
        ...(input.tunnel.command === undefined ? {} : { command: input.tunnel.command }),
        ...(input.tunnel.proxy === undefined ? {} : { proxy: input.tunnel.proxy }),
      },
    };
  }

  if (input.agent !== undefined) {
    next = {
      ...next,
      agents: {
        opencode: {
          ...next.agents.opencode,
          enabled: input.agent.enabled,
          ...(input.agent.command === undefined ? {} : { command: input.agent.command }),
          ...(input.agent.model === undefined ? {} : { model: input.agent.model }),
          ...(input.agent.mode === undefined ? {} : { mode: input.agent.mode }),
        },
      },
    };
  }

  if (input.desktop !== undefined) {
    next = {
      ...next,
      agents: {
        opencode: {
          ...next.agents.opencode,
          desktop: {
            ...next.agents.opencode.desktop,
            enabled: input.desktop.enabled,
            ...(input.desktop.command === undefined ? {} : { command: input.desktop.command }),
            ...(input.desktop.allowComposerDraftLink === undefined
              ? {}
              : { allowComposerDraftLink: input.desktop.allowComposerDraftLink }),
          },
        },
      },
    };
  }

  if (input.workspace !== undefined) {
    const existing = findWorkspaceByPath(next, input.workspace.path);
    if (existing === undefined) {
      next = addWorkspaceToConfig(next, input.workspace.path, {
        preset: input.workspace.preset,
        ...(input.workspace.id === undefined ? {} : { id: input.workspace.id }),
        ...(input.workspace.name === undefined ? {} : { name: input.workspace.name }),
      }).config;
    } else {
      next = setWorkspacePreset(next, existing.id, input.workspace.preset);
    }
  }

  return parseConfig(next);
}

function loadOrCreateConfig(env: NodeJS.ProcessEnv): BridgeConfig {
  if (!existsSync(configPath({ env }))) return createInitialConfig();
  return loadConfigFile({ env });
}

function parseMode(value: string): "plan" | "build" {
  const normalized = value.trim().toLowerCase();
  if (normalized !== "plan" && normalized !== "build") {
    throw new BridgeError(`Unknown agent mode "${value}". Use plan or build.`, {
      code: "INVALID_ARGUMENT",
    });
  }
  return normalized;
}

async function askPreset(
  prompter: Prompter,
  defaultValue: WorkspacePreset,
): Promise<WorkspacePreset> {
  for (;;) {
    const answer = await prompter.ask(
      "Workspace preset [readonly/review/write/coding]",
      defaultValue,
    );
    try {
      return parseWorkspacePreset(answer);
    } catch {
      prompter.write("Unknown preset. Use readonly, review, write or coding.\n");
    }
  }
}

async function askMode(
  prompter: Prompter,
  defaultValue: "plan" | "build",
): Promise<"plan" | "build"> {
  for (;;) {
    const answer = await prompter.ask("Agent mode [plan/build]", defaultValue);
    try {
      return parseMode(answer);
    } catch {
      prompter.write("Unknown mode. Use plan or build.\n");
    }
  }
}

function validateBuildMode(mode: "plan" | "build", options: SetupCliOptions): void {
  if (mode === "build" && options.allowBuild !== true) {
    throw new BridgeError(
      "build mode is dangerous and requires --allow-build in non-interactive setup.",
      { code: "INVALID_ARGUMENT" },
    );
  }
}

export type TunnelInstaller = typeof installTunnel;

async function ensureTunnelCommand(
  existing: string,
  install: TunnelInstaller,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const location = resolveTunnelCommand(existing, { env });
  if (location.source === "path") return (await install({ env })).path;
  const probe = await probeCommand(location.path, ["--version"], { timeoutMs: 2_000 });
  if (probe.available) return existing;
  return (await install({ env })).path;
}

export async function runSetup(
  options: SetupCliOptions = {},
  env: NodeJS.ProcessEnv = process.env,
  install: TunnelInstaller = installTunnel,
): Promise<BridgeConfig> {
  const existing = loadOrCreateConfig(env);
  const interactive =
    options.yes !== true && process.stdin.isTTY === true && process.stdout.isTTY === true;

  if (!interactive) {
    const wantsTunnel =
      options.local === true
        ? false
        : options.tunnelId !== undefined ||
          options.runtimeKey !== undefined ||
          existing.tunnel.enabled;

    const tunnelId = options.tunnelId ?? existing.tunnel.tunnelId;
    const runtimeKey = options.runtimeKey ?? existing.tunnel.runtimeKey;
    if (wantsTunnel && (tunnelId.length === 0 || runtimeKey.length === 0)) {
      throw new ConfigError(
        "Tunnel setup is incomplete. Provide --tunnel-id and --runtime-key, or use --local.",
      );
    }

    const preset = parseWorkspacePreset(options.preset ?? "readonly");
    const agentMode = options.mode === undefined ? undefined : parseMode(options.mode);
    const effectiveMode = agentMode ?? existing.agents.opencode.mode;
    if (options.enableAgent === true && effectiveMode === "build") {
      validateBuildMode(effectiveMode, options);
    }

    const tunnelCommand = wantsTunnel
      ? await ensureTunnelCommand(existing.tunnel.command, install, env)
      : existing.tunnel.command;
    const agentCommand =
      options.agentCommand ?? findOpenCodeCli({ env }) ?? existing.agents.opencode.command;
    const desktopDetection = detectDesktopCommand({
      command: options.desktopCommand ?? existing.agents.opencode.desktop.command,
      env,
    });
    const desktopEnabled = options.desktopHandoff ?? existing.agents.opencode.desktop.enabled;
    const desktopInput =
      options.desktopHandoff === undefined &&
      options.desktopCommand === undefined &&
      options.allowComposerDraftLink === undefined
        ? undefined
        : {
            enabled: desktopEnabled,
            ...(desktopDetection.command === undefined
              ? {}
              : { command: desktopDetection.command }),
            ...(options.allowComposerDraftLink === undefined
              ? {}
              : { allowComposerDraftLink: options.allowComposerDraftLink }),
          };

    const next = applySetup(existing, {
      tunnel: {
        enabled: wantsTunnel,
        tunnelId,
        runtimeKey,
        command: tunnelCommand,
        ...(options.proxy === undefined ? {} : { proxy: options.proxy }),
      },
      ...(options.workspace === undefined
        ? {}
        : {
            workspace: {
              path: options.workspace,
              preset,
              ...(options.id === undefined ? {} : { id: options.id }),
              ...(options.name === undefined ? {} : { name: options.name }),
            },
          }),
      ...(options.enableAgent === true
        ? {
            agent: {
              enabled: true,
              command: agentCommand,
              ...(options.agentModel === undefined ? {} : { model: options.agentModel }),
              mode: agentMode ?? existing.agents.opencode.mode,
            },
          }
        : {}),
      ...(desktopInput === undefined ? {} : { desktop: desktopInput }),
    });

    saveConfig(next, { env });
    return next;
  }

  let prompter = new Prompter();
  let useTunnel = false;
  let tunnelId = existing.tunnel.tunnelId;
  let runtimeKey = existing.tunnel.runtimeKey;
  let tunnelCommand = existing.tunnel.command;
  let proxy = existing.tunnel.proxy;
  let workspacePath: string | undefined;
  let preset: WorkspacePreset = "review";
  let enableAgent = existing.agents.opencode.enabled;
  let agentCommand = existing.agents.opencode.command;
  let agentModel = existing.agents.opencode.model;
  let agentMode: "plan" | "build" = existing.agents.opencode.mode;
  let enableDesktop = existing.agents.opencode.desktop.enabled;
  let desktopCommand = existing.agents.opencode.desktop.command;

  try {
    useTunnel =
      options.local === true
        ? false
        : await prompter.confirm(
            "Use Secure MCP Tunnel?",
            existing.tunnel.enabled || options.tunnelId !== undefined,
          );

    if (useTunnel) {
      tunnelId = options.tunnelId ?? (await prompter.ask("Tunnel ID", tunnelId || undefined));
      if (tunnelId.length === 0)
        throw new BridgeError("Tunnel ID is required.", { code: "INVALID_ARGUMENT" });

      if (options.runtimeKey === undefined) {
        prompter.close();
        runtimeKey = await askSecret("Runtime key", existing.tunnel.runtimeKey);
        prompter = new Prompter();
      } else {
        runtimeKey = options.runtimeKey;
      }

      tunnelCommand = await ensureTunnelCommand(tunnelCommand, install, env);
      proxy = options.proxy ?? (await prompter.ask("Proxy (optional)", proxy || undefined));
    }

    const addWorkspace =
      options.workspace !== undefined || (await prompter.confirm("Add a workspace now?", false));
    if (addWorkspace) {
      workspacePath = options.workspace ?? (await prompter.ask("Workspace path", process.cwd()));
      preset =
        options.preset === undefined
          ? await askPreset(prompter, preset)
          : parseWorkspacePreset(options.preset);
    }

    enableAgent =
      options.enableAgent ??
      (await prompter.confirm("Enable OpenCode Agent?", existing.agents.opencode.enabled));
    if (enableAgent) {
      const detectedAgent = options.agentCommand ?? findOpenCodeCli({ env });
      agentCommand =
        detectedAgent ??
        (await prompter.ask("OpenCode executable path", agentCommand || "opencode"));
      agentModel =
        options.agentModel ??
        (await prompter.ask("OpenCode model (optional)", agentModel || undefined));
      agentMode =
        options.mode === undefined ? await askMode(prompter, agentMode) : parseMode(options.mode);
      if (agentMode === "build") {
        const confirmed = await prompter.confirm(
          "build mode auto-approves file and shell tools. Continue?",
          false,
        );
        if (!confirmed) throw new BridgeError("Setup cancelled.", { code: "SETUP_CANCELLED" });
      }
    }

    enableDesktop =
      options.desktopHandoff ?? (await prompter.confirm("Enable OpenCode Desktop Handoff?", true));
    if (enableDesktop) {
      const detected = detectDesktopCommand({
        command: options.desktopCommand ?? desktopCommand,
        env,
      });
      desktopCommand =
        detected.command ??
        (await prompter.ask(
          "OpenCode Desktop executable path (optional)",
          desktopCommand || undefined,
        ));
    }
  } finally {
    prompter.close();
  }

  if (useTunnel && runtimeKey.length === 0) {
    throw new BridgeError("Runtime key is required.", { code: "INVALID_ARGUMENT" });
  }

  const next = applySetup(existing, {
    tunnel: {
      enabled: useTunnel,
      tunnelId,
      runtimeKey,
      command: tunnelCommand,
      proxy,
    },
    ...(workspacePath === undefined
      ? {}
      : {
          workspace: {
            path: workspacePath,
            preset,
            ...(options.id === undefined ? {} : { id: options.id }),
            ...(options.name === undefined ? {} : { name: options.name }),
          },
        }),
    ...(enableAgent
      ? {
          agent: {
            enabled: true,
            command: agentCommand,
            model: agentModel,
            mode: agentMode,
          },
        }
      : {
          agent: { enabled: false },
        }),
    desktop: {
      enabled: enableDesktop,
      ...(desktopCommand.length === 0 ? {} : { command: desktopCommand }),
      ...(options.allowComposerDraftLink === undefined
        ? {}
        : { allowComposerDraftLink: options.allowComposerDraftLink }),
    },
  });

  saveConfig(next, { env });
  return next;
}

function setupSummary(config: BridgeConfig): string {
  const lines = [`Tunnel: ${config.tunnel.enabled ? "enabled" : "disabled"}`];
  if (config.tunnel.enabled) {
    lines.push(`  tunnelId: ${config.tunnel.tunnelId}`);
    lines.push(`  command:  ${config.tunnel.command}`);
  }
  lines.push(
    `Agent: ${config.agents.opencode.enabled ? `${config.agents.opencode.command} (${config.agents.opencode.mode})` : "disabled"}`,
  );
  lines.push(`Desktop Handoff: ${config.agents.opencode.desktop.enabled ? "enabled" : "disabled"}`);
  lines.push(`Workspaces: ${config.workspaces.length}`);
  return lines.join("\n");
}

export function createSetupCommand(): Command {
  return new Command("setup")
    .description("Configure the tunnel, a workspace and the agent")
    .option("--yes", "non-interactive; use flags instead of prompts")
    .option("--local", "disable Secure MCP Tunnel")
    .option("--tunnel-id <id>", "Secure MCP Tunnel ID")
    .option("--runtime-key <key>", "tunnel runtime key (stored in config.json)")
    .option("--proxy <url>", "HTTP(S) proxy for tunnel-client")
    .option("--workspace <path>", "workspace directory to add or update")
    .option("--id <id>", "workspace id")
    .option("--name <name>", "workspace display name")
    .option("--preset <preset>", "workspace preset: readonly, review, write, coding")
    .option("--enable-agent", "enable OpenCode")
    .option("--agent-command <path>", "OpenCode executable")
    .option("--agent-model <model>", "OpenCode model")
    .option("--mode <mode>", "agent mode: plan or build")
    .option("--allow-build", "required for non-interactive build mode")
    .option("--desktop-handoff", "enable OpenCode Desktop Handoff")
    .option("--desktop-command <path>", "OpenCode Desktop executable path")
    .option(
      "--allow-composer-draft-link",
      "allow full prompt content in the experimental Desktop draft deep link",
    )
    .action(async (options: SetupCliOptions) => {
      const config = await runSetup(options, process.env);
      process.stdout.write(`${setupSummary(config)}\n`);
      process.stdout.write("\nNext: agent-bridge start\n");
    });
}
