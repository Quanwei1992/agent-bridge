import { type AgentRegistry, createAgentRegistry } from "../agents/registry.js";
import { TaskManager } from "../agents/task-manager.js";
import { ApprovalService } from "../approval/service.js";
import { resolveConfigHome } from "../config/index.js";
import type { BridgeConfig } from "../config/schema.js";
import { HealthService, type TunnelStatus } from "../core/health.js";
import { WorkspaceManager } from "../core/workspace/index.js";
import { OpenCodeServerClient } from "../desktop/client.js";
import { discoverOpenCodeService } from "../desktop/discovery.js";
import { DesktopHandoffService } from "../desktop/handoff-service.js";
import { FileHandoffStore } from "../desktop/handoff-store.js";
import { ConfigStore } from "../services/config/config-store.js";
import { ContextService } from "../services/context/index.js";
import { ChangeSetService } from "../services/filesystem/change-set.js";
import { FileChangeSetPolicy } from "../services/filesystem/change-set-policy.js";
import { FileService } from "../services/filesystem/file-service.js";
import { GitService } from "../services/git/git-service.js";
import { SetupAdminService } from "../services/setup/setup-admin.js";
import { WorkspaceAdminService } from "../services/workspace/workspace-admin.js";
import { WorkspaceStatusService } from "../services/workspace/workspace-status.js";
import { SessionService } from "../sessions/service.js";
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
  readonly sessionService?: SessionService;
  readonly desktopHandoffService?: DesktopHandoffService;
  readonly approvalService: ApprovalService;
  readonly approvalsEnabled: boolean;
  readonly changeSetService: ChangeSetService;
  readonly workspaceStatusService: WorkspaceStatusService;
  readonly workspaceAdminService: WorkspaceAdminService;
  readonly setupAdminService: SetupAdminService;
  readonly contextService: ContextService;
  readonly health: HealthService;
  readonly logger?: Logger;
}

export interface BridgeServicesOptions {
  /** Data directory for approvals/change journals; defaults to AGENT_BRIDGE_HOME. */
  readonly dataDir?: string;
  /** Environment used for Desktop discovery and the launcher. */
  readonly env?: NodeJS.ProcessEnv;
  /** Shared config store, so reloads use one write queue. */
  readonly configStore?: ConfigStore;
  /** Process start time preserved across in-process reloads. */
  readonly startedAt?: number;
  /** Runtime hook used by the local UI setup page to reload services. */
  readonly applyConfig?: (next: BridgeConfig) => Promise<void>;
}

export function createBridgeServices(
  config: BridgeConfig,
  logger: Logger,
  tunnelStatus?: () => TunnelStatus,
  options: BridgeServicesOptions = {},
): BridgeServices {
  const workspaceManager = new WorkspaceManager(config, logger);
  const dataDir = options.dataDir ?? resolveConfigHome();
  const approvalService = new ApprovalService({
    dataDir,
    ttlSeconds: config.approvals.ttlSeconds,
    logger,
  });
  const fileService = new FileService({
    workspaceManager,
    security: config.security,
    logger,
    approvals: approvalService,
    approvalsEnabled: config.approvals.enabled,
  });
  const gitService = new GitService({
    workspaceManager,
    security: config.security,
    logger,
  });
  const changeSetService = new ChangeSetService({
    workspaceManager,
    fileService,
    security: config.security,
    dataDir,
    policy: new FileChangeSetPolicy({
      workspaceManager,
      approvals: approvalService,
      approvalsEnabled: config.approvals.enabled,
    }),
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
    approvalService,
    approvalsEnabled: config.approvals.enabled,
    dataDir,
  });
  const sessionService = config.agents.opencode.enabled
    ? new SessionService({
        dataDir,
        workspaceManager,
        registry: agentRegistry,
        taskManager,
        logger,
      })
    : undefined;
  const env = options.env ?? process.env;
  const desktopConfig = config.agents.opencode.desktop;
  const desktopHandoffService = desktopConfig.enabled
    ? new DesktopHandoffService({
        workspaceManager,
        fileService,
        approvalService,
        approvalsEnabled: config.approvals.enabled,
        desktop: desktopConfig,
        gateway: new OpenCodeServerClient({
          discover: () =>
            discoverOpenCodeService({
              env,
              ...(desktopConfig.serverUrl.length === 0
                ? {}
                : { explicitUrl: desktopConfig.serverUrl }),
              ...(desktopConfig.serverPasswordEnv.length === 0
                ? {}
                : { passwordEnv: desktopConfig.serverPasswordEnv }),
            }),
          logger,
        }),
        store: new FileHandoffStore({ dataDir, logger }),
        logger,
        env,
        resolveRootCommit: (workspaceId) => gitService.rootCommit(workspaceId),
        sensitiveEnvNames: [config.server.authTokenEnv, "CONTROL_PLANE_API_KEY"],
      })
    : undefined;
  const workspaceStatusService = new WorkspaceStatusService({
    workspaceManager,
    taskManager,
  });
  const configStore =
    options.configStore ??
    new ConfigStore({ dataDir, ...(logger === undefined ? {} : { logger }) });
  const workspaceAdminService = new WorkspaceAdminService({
    dataDir,
    workspaceManager,
    taskManager,
    ...(sessionService === undefined ? {} : { sessionService }),
    logger,
    configStore,
  });
  const setupAdminService = new SetupAdminService({
    configStore,
    taskManager,
    env,
    ...(logger === undefined ? {} : { logger }),
    ...(options.applyConfig === undefined ? {} : { applyConfig: options.applyConfig }),
  });
  const contextService = new ContextService({
    workspaceManager,
    fileService,
    gitService,
    security: config.security,
    getAgentInfo: () => agentRegistry.list(),
    getTasks: (workspaceId) =>
      taskManager
        .list()
        .filter((task) => task.workspaceId === workspaceId)
        .map((task) => ({
          taskId: task.taskId,
          status: task.status,
          createdAt: task.createdAt,
        })),
  });
  const health = new HealthService({
    config,
    ...(options.startedAt === undefined ? {} : { startedAt: options.startedAt }),
    ...(tunnelStatus === undefined ? {} : { tunnelStatus }),
    ...(desktopHandoffService === undefined
      ? {}
      : { desktopHandoffStatus: () => desktopHandoffService.healthSnapshot() }),
  });

  return {
    workspaceManager,
    fileService,
    gitService,
    agentRegistry,
    taskManager,
    ...(sessionService === undefined ? {} : { sessionService }),
    ...(desktopHandoffService === undefined ? {} : { desktopHandoffService }),
    approvalService,
    approvalsEnabled: config.approvals.enabled,
    changeSetService,
    workspaceStatusService,
    workspaceAdminService,
    setupAdminService,
    contextService,
    health,
    logger,
  };
}
