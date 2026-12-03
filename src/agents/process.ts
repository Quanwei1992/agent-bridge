const DENIED_ENV_KEYS = new Set([
  "AGENT_BRIDGE_HTTP_TOKEN",
  "OPENAI_TUNNEL_RUNTIME_KEY",
  "OPENAI_ADMIN_KEY",
  "CONTROL_PLANE_API_KEY",
  "MCP_EXTRA_HEADERS",
  "MCP_DISCOVERY_EXTRA_HEADERS",
  "NODE_OPTIONS",
  "NODE_PATH",
  "BUN_OPTIONS",
]);

const DENIED_ENV_PREFIXES = ["AGENT_BRIDGE_"];

/**
 * Builds the environment for an agent child process.
 *
 * Provider credentials are intentionally inherited: OpenCode needs them to
 * reach the user's model provider. Bridge secrets and runtime injection hooks
 * are removed so a prompt cannot make the agent read the bridge token or load
 * arbitrary Node/Bun options.
 */
export function createAgentEnvironment(
  env: NodeJS.ProcessEnv,
  sensitiveEnvNames: readonly string[] = [],
): NodeJS.ProcessEnv {
  const denied = new Set(DENIED_ENV_KEYS);
  for (const name of sensitiveEnvNames) denied.add(name.toUpperCase());

  const result: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (denied.has(upper)) continue;
    if (DENIED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    result[key] = value;
  }

  return result;
}
