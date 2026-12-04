import { realpathSync, statSync } from "node:fs";
import { basename, parse, resolve } from "node:path";
import { Command } from "commander";
import {
  type BridgeConfig,
  loadConfigFile,
  saveConfig,
  type WorkspaceConfig,
} from "../../config/index.js";
import {
  parseConfig,
  WORKSPACE_ID_PATTERN,
  type WorkspacePermissionsConfig,
} from "../../config/schema.js";
import { WorkspaceManager } from "../../core/workspace/index.js";
import { BridgeError } from "../../shared/errors.js";
import {
  formatWorkspacePermissions,
  parseWorkspacePreset,
  permissionsForPreset,
  type WorkspacePreset,
} from "../presets.js";

export interface AddWorkspaceOptions {
  readonly id?: string;
  readonly name?: string;
  readonly write?: boolean;
  readonly agent?: boolean;
  readonly desktopHandoff?: boolean;
  readonly preset?: WorkspacePreset;
}

export interface AddWorkspaceResult {
  readonly config: BridgeConfig;
  readonly workspace: WorkspaceConfig;
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function canonicalPathForComparison(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

export function resolveWorkspaceDirectory(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed.length === 0) {
    throw new BridgeError("Workspace path must not be empty.", { code: "INVALID_PATH" });
  }

  const absolute = resolve(trimmed);
  let canonical: string;
  try {
    canonical = realpathSync.native(absolute);
  } catch (error) {
    throw new BridgeError(`Workspace path does not exist or is not accessible: ${absolute}`, {
      code: "INVALID_PATH",
      cause: error,
    });
  }

  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(canonical);
  } catch (error) {
    throw new BridgeError(`Workspace path could not be inspected: ${canonical}`, {
      code: "INVALID_PATH",
      cause: error,
    });
  }

  if (!info.isDirectory()) {
    throw new BridgeError(`Workspace path is not a directory: ${canonical}`, {
      code: "INVALID_PATH",
    });
  }

  if (samePath(canonical, parse(canonical).root)) {
    throw new BridgeError("The filesystem root cannot be registered as a workspace.", {
      code: "INVALID_PATH",
    });
  }

  return canonical;
}

/** Converts a directory basename into a schema-valid workspace id. */
export function sanitizeWorkspaceId(name: string): string {
  const candidate = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/g, "")
    .slice(0, 64);

  return candidate.length > 0 ? candidate : "workspace";
}

export function deriveWorkspaceId(workspacePath: string): string {
  return sanitizeWorkspaceId(basename(workspacePath));
}

export function uniqueWorkspaceId(base: string, existingIds: readonly string[]): string {
  const existing = new Set(existingIds);
  if (!existing.has(base)) return base;

  for (let suffix = 2; suffix <= 9_999; suffix += 1) {
    const suffixText = `-${suffix}`;
    const candidate = `${base.slice(0, 64 - suffixText.length)}${suffixText}`;
    if (!existing.has(candidate)) return candidate;
  }

  throw new BridgeError("Could not derive a unique workspace id.", { code: "INVALID_PATH" });
}

export function findWorkspaceByPath(
  config: BridgeConfig,
  inputPath: string,
): WorkspaceConfig | undefined {
  const canonical = canonicalPathForComparison(resolve(inputPath.trim()));
  return config.workspaces.find((workspace) =>
    samePath(canonical, canonicalPathForComparison(workspace.path)),
  );
}

export function addWorkspaceToConfig(
  config: BridgeConfig,
  inputPath: string,
  options: AddWorkspaceOptions = {},
): AddWorkspaceResult {
  const canonicalPath = resolveWorkspaceDirectory(inputPath);

  const duplicatePath = config.workspaces.find((workspace) =>
    samePath(canonicalPath, canonicalPathForComparison(workspace.path)),
  );
  if (duplicatePath !== undefined) {
    throw new BridgeError(`Workspace path is already registered as "${duplicatePath.id}".`, {
      code: "WORKSPACE_EXISTS",
    });
  }

  let id: string;
  if (options.id !== undefined) {
    id = options.id.trim();
    if (!WORKSPACE_ID_PATTERN.test(id)) {
      throw new BridgeError(
        "Workspace id must match ^[a-z0-9][a-z0-9_-]{0,63}$ (lowercase letters, digits, - and _).",
        { code: "INVALID_PATH" },
      );
    }
    if (config.workspaces.some((workspace) => workspace.id === id)) {
      throw new BridgeError(`Workspace id "${id}" is already registered.`, {
        code: "WORKSPACE_EXISTS",
      });
    }
  } else {
    id = uniqueWorkspaceId(
      deriveWorkspaceId(canonicalPath),
      config.workspaces.map((workspace) => workspace.id),
    );
  }

  let name: string | undefined;
  if (options.name !== undefined) {
    name = options.name.trim();
    if (name.length === 0) {
      throw new BridgeError("Workspace name must not be empty.", { code: "INVALID_PATH" });
    }
    if (name.length > 100) {
      throw new BridgeError("Workspace name must be at most 100 characters.", {
        code: "INVALID_PATH",
      });
    }
  }

  if (
    options.preset !== undefined &&
    (options.write === true || options.agent === true || options.desktopHandoff === true)
  ) {
    throw new BridgeError(
      "--preset cannot be combined with --write, --agent or --desktop-handoff.",
      {
        code: "INVALID_ARGUMENT",
      },
    );
  }

  const canWrite = options.write === true;
  const canPlan = options.agent === true;
  const canDesktop = options.desktopHandoff === true;
  const permissions: WorkspacePermissionsConfig =
    options.preset === undefined
      ? {
          filesystem: {
            read: "allow",
            write: canWrite ? "allow" : "deny",
            copy: canWrite ? "allow" : "deny",
            move: "deny",
            delete: "deny",
          },
          git: { read: "allow", stage: "deny", commit: "deny" },
          agent: { plan: canPlan ? "allow" : "deny", build: "deny" },
          command: { profiles: "deny", arbitrary: "deny" },
          artifact: { read: "allow", upload: "deny" },
          desktop: {
            create: canDesktop ? "allow" : "deny",
            draft: canDesktop ? "allow" : "deny",
            open: canDesktop ? "allow" : "deny",
            read: canDesktop ? "allow" : "deny",
          },
        }
      : permissionsForPreset(options.preset);

  const workspace: WorkspaceConfig = {
    id,
    ...(name === undefined ? {} : { name }),
    path: canonicalPath,
    permissions,
  };

  const next = parseConfig({
    ...config,
    workspaces: [...config.workspaces, workspace],
  });

  return { config: next, workspace };
}

export function setWorkspacePreset(
  config: BridgeConfig,
  id: string,
  preset: WorkspacePreset,
): BridgeConfig {
  const trimmed = id.trim();
  if (!config.workspaces.some((workspace) => workspace.id === trimmed)) {
    throw new BridgeError(`Workspace "${trimmed}" is not registered.`, {
      code: "WORKSPACE_NOT_FOUND",
    });
  }

  return parseConfig({
    ...config,
    workspaces: config.workspaces.map((workspace) =>
      workspace.id === trimmed
        ? { ...workspace, permissions: permissionsForPreset(preset) }
        : workspace,
    ),
  });
}

export function removeWorkspaceFromConfig(config: BridgeConfig, id: string): BridgeConfig {
  const trimmed = id.trim();
  if (!config.workspaces.some((workspace) => workspace.id === trimmed)) {
    throw new BridgeError(`Workspace "${trimmed}" is not registered.`, {
      code: "WORKSPACE_NOT_FOUND",
    });
  }

  return parseConfig({
    ...config,
    workspaces: config.workspaces.filter((workspace) => workspace.id !== trimmed),
  });
}

function workspaceDisplayName(workspace: WorkspaceConfig): string {
  return workspace.name ?? (basename(workspace.path) || workspace.id);
}

function createAddCommand(): Command {
  return new Command("add")
    .description("Register an existing directory as a workspace")
    .argument("<path>", "existing directory to register")
    .option("--id <id>", "workspace id (default: derived from the directory name)")
    .option("--name <name>", "display name")
    .option("--preset <preset>", "permission preset: readonly, review, write, coding")
    .option(
      "--write",
      "allow filesystem writes and copies (move/delete stay denied; default: deny)",
    )
    .option("--agent", "allow agent plan mode (build stays denied; default: deny)")
    .option("--desktop-handoff", "allow Desktop Handoff create/draft/open/read (default: deny)")
    .action(
      (inputPath: string, options: Omit<AddWorkspaceOptions, "preset"> & { preset?: string }) => {
        const context = { env: process.env };
        const current = loadConfigFile(context);
        const { preset, ...rest } = options;
        const addOptions: AddWorkspaceOptions = {
          ...rest,
          ...(preset === undefined ? {} : { preset: parseWorkspacePreset(preset) }),
        };
        const { config, workspace } = addWorkspaceToConfig(current, inputPath, addOptions);
        const configFile = saveConfig(config, context);

        process.stdout.write(
          `Added workspace "${workspace.id}" (${workspaceDisplayName(workspace)}) at ${workspace.path}\n`,
        );
        process.stdout.write(`${formatWorkspacePermissions(workspace.permissions)}\n`);
        process.stdout.write(`\nSaved config to ${configFile}\n`);
        process.stdout.write("Next step: run agent-bridge start.\n");
      },
    );
}

function createListCommand(): Command {
  return new Command("list").description("List registered workspaces").action(() => {
    const config = loadConfigFile({ env: process.env });
    const manager = new WorkspaceManager(config);
    const summaries = manager.list();

    if (summaries.length === 0) {
      process.stdout.write("No workspaces configured.\n");
      process.stdout.write("Add one with: agent-bridge workspace add <path>\n");
      return;
    }

    const paths = new Map(config.workspaces.map((workspace) => [workspace.id, workspace.path]));

    for (const [index, summary] of summaries.entries()) {
      const path = paths.get(summary.id) ?? "";
      const availability = summary.available ? "yes" : "no";
      const reason =
        summary.available || summary.unavailableReason === undefined
          ? ""
          : ` (${summary.unavailableReason})`;

      if (index > 0) process.stdout.write("\n");
      process.stdout.write(`${summary.id}  ${summary.name}  available=${availability}${reason}\n`);
      process.stdout.write(`${formatWorkspacePermissions(summary.permissions)}\n`);
      process.stdout.write(`path: ${path}\n`);
    }
  });
}

export function grantDesktopHandoff(config: BridgeConfig, id: string): BridgeConfig {
  const trimmed = id.trim();
  if (!config.workspaces.some((workspace) => workspace.id === trimmed)) {
    throw new BridgeError(`Workspace "${trimmed}" is not registered.`, {
      code: "WORKSPACE_NOT_FOUND",
    });
  }

  return parseConfig({
    ...config,
    workspaces: config.workspaces.map((workspace) =>
      workspace.id === trimmed
        ? {
            ...workspace,
            permissions: {
              ...workspace.permissions,
              desktop: { create: "allow", draft: "allow", open: "allow", read: "allow" },
            },
          }
        : workspace,
    ),
  });
}

function createSetCommand(): Command {
  return new Command("set")
    .description("Change a workspace permission preset")
    .argument("<id>", "workspace id")
    .requiredOption("--preset <preset>", "permission preset: readonly, review, write, coding")
    .option("--desktop-handoff", "also allow Desktop Handoff create/draft/open/read")
    .action((id: string, options: { preset: string; desktopHandoff?: boolean }) => {
      const context = { env: process.env };
      const current = loadConfigFile(context);
      const presetConfig = setWorkspacePreset(current, id, parseWorkspacePreset(options.preset));
      const next =
        options.desktopHandoff === true ? grantDesktopHandoff(presetConfig, id) : presetConfig;
      const configFile = saveConfig(next, context);
      const workspace = next.workspaces.find((candidate) => candidate.id === id.trim());
      if (workspace === undefined) {
        throw new BridgeError(`Workspace "${id.trim()}" is not registered.`, {
          code: "WORKSPACE_NOT_FOUND",
        });
      }

      process.stdout.write(`Updated workspace "${workspace.id}" permissions.\n`);
      process.stdout.write(`${formatWorkspacePermissions(workspace.permissions)}\n`);
      process.stdout.write(`\nSaved config to ${configFile}\n`);
    });
}

function createRemoveCommand(): Command {
  return new Command("remove")
    .description("Remove a workspace registration (never deletes files)")
    .argument("<id>", "workspace id")
    .action((id: string) => {
      const context = { env: process.env };
      const current = loadConfigFile(context);
      const next = removeWorkspaceFromConfig(current, id);
      const configFile = saveConfig(next, context);

      process.stdout.write(`Removed workspace "${id.trim()}" from ${configFile}\n`);
      process.stdout.write("Files on disk were not changed.\n");
    });
}

export function createWorkspaceCommand(): Command {
  const command = new Command("workspace")
    .description("Manage registered workspaces")
    .showHelpAfterError();

  command.addCommand(createAddCommand());
  command.addCommand(createSetCommand());
  command.addCommand(createListCommand());
  command.addCommand(createRemoveCommand());

  return command;
}
