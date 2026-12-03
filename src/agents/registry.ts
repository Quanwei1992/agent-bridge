import type { AgentsConfig } from "../config/schema.js";
import { BridgeError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { OpenCodeAdapter } from "./opencode/opencode-adapter.js";
import type { AgentAdapter, AgentDescriptor } from "./types.js";

export interface RegisteredAgent {
  readonly adapter: AgentAdapter;
  readonly descriptor: AgentDescriptor;
}

/** Small registry so later adapters do not change the task API. */
export class AgentRegistry {
  private readonly agents = new Map<string, RegisteredAgent>();

  register(adapter: AgentAdapter, descriptor: AgentDescriptor): void {
    if (this.agents.has(adapter.id)) {
      throw new BridgeError(`Agent "${adapter.id}" is already registered.`, {
        code: "AGENT_DUPLICATE",
      });
    }
    this.agents.set(adapter.id, { adapter, descriptor });
  }

  list(): AgentDescriptor[] {
    return [...this.agents.values()]
      .map((entry) => entry.descriptor)
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  get(id: string): RegisteredAgent {
    const entry = this.agents.get(id);
    if (entry === undefined) {
      throw new BridgeError(`Agent "${id}" is not registered.`, { code: "AGENT_NOT_FOUND" });
    }
    if (!entry.descriptor.enabled) {
      throw new BridgeError(`Agent "${id}" is disabled.`, { code: "AGENT_DISABLED" });
    }
    return entry;
  }

  has(id: string): boolean {
    return this.agents.has(id);
  }
}

export function createAgentRegistry(
  config: AgentsConfig,
  logger?: Logger,
  sensitiveEnvNames: readonly string[] = [],
): AgentRegistry {
  const registry = new AgentRegistry();
  const opencode = config.opencode;
  const adapter = new OpenCodeAdapter({
    config: opencode,
    ...(logger === undefined ? {} : { logger }),
    sensitiveEnvNames,
  });

  registry.register(adapter, {
    id: adapter.id,
    name: adapter.name,
    mode: adapter.mode,
    enabled: opencode.enabled,
  });

  return registry;
}
