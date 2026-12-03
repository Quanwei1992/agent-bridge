import { type AgentRegistry, createAgentRegistry } from "../agents/registry.js";
import { TaskManager } from "../agents/task-manager.js";
import type { BridgeConfig } from "../config/schema.js";
import { HealthService, type TunnelStatus } from "../core/health.js";
import { WorkspaceManager } from "../core/workspace/index.js";
import { FileService } from "../services/filesystem/file-service.js";
import { GitService } from "../services/git/git-service.js";
import type { Logger } from "../shared/logger.js";

/**
 * Shared services captured by the per-request MCP server factory. Workspace
 * availability is captured by the manager at startup; individual tool calls
 * re-validate the workspace before touching the filesystem, Git or an agent.
 */
export interface BridgeServices {
  readonly workspaceManager: WorkspaceManager;
  readonly fileService: FileService;
  readonly gitService: GitService;
  readonly agentRegistry: AgentRegistry;
  readonly taskManager: TaskManager;
  readonly health: HealthService;
  readonly logger?: Logger;
}

export function createBridgeServices(
  config: BridgeConfig,
  logger: Logger,
  tunnelStatus?: () => TunnelStatus,
): BridgeServices {
  const workspaceManager = new WorkspaceManager(config, logger);
  const fileService = new FileService({
    workspaceManager,
    security: config.security,
    logger,
  });
  const gitService = new GitService({
    workspaceManager,
    security: config.security,
    logger,
  });
  const agentRegistry = createAgentRegistry(config.agents, logger, [
    config.server.authTokenEnv,
    "CONTROL_PLANE_API_KEY",
  ]);
  const taskManager = new TaskManager({
    workspaceManager,
    registry: agentRegistry,
    logger,
    maxConcurrent: config.agents.opencode.maxConcurrent,
    maxOutputBytes: config.agents.opencode.maxOutputBytes,
  });
  const health = new HealthService({
    config,
    ...(tunnelStatus === undefined ? {} : { tunnelStatus }),
  });

  return {
    workspaceManager,
    fileService,
    gitService,
    agentRegistry,
    taskManager,
    health,
    logger,
  };
}
