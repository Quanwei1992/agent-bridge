import { createMcpHandler, type McpHttpHandler, McpServer } from "@modelcontextprotocol/server";
import { APP_NAME, VERSION } from "../shared/version.js";
import type { BridgeServices } from "./services.js";
import { registerAgentTools } from "./tools/agents.js";
import { registerBridgeHealthTool } from "./tools/bridge-health.js";
import { registerDesktopHandoffTools } from "./tools/desktop-handoff.js";
import { registerFileTools } from "./tools/filesystem.js";
import { registerGitTools } from "./tools/git.js";
import { registerSessionTools } from "./tools/sessions.js";
import { registerTaskTools } from "./tools/tasks.js";
import { registerWorkspaceTools } from "./tools/workspace.js";

export const MAX_TOOL_INPUT_ELEMENTS = 10_000;

export type { BridgeServices } from "./services.js";

/**
 * Builds one server instance. `createMcpHandler` calls this once per HTTP
 * request, so tools are registered here and the shared services are captured
 * by the factory closure.
 */
export function createBridgeMcpServer(services: BridgeServices): McpServer {
  const server = new McpServer(
    { name: APP_NAME, version: VERSION },
    { maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS },
  );

  registerBridgeHealthTool(server, services.health);
  registerWorkspaceTools(server, services);
  registerFileTools(server, services);
  registerGitTools(server, services);
  registerAgentTools(server, services);
  registerTaskTools(server, services);
  registerSessionTools(server, services);
  registerDesktopHandoffTools(server, services);
  return server;
}

export function createBridgeMcpHandler(services: BridgeServices): McpHttpHandler {
  return createMcpHandler(() => createBridgeMcpServer(services));
}
