import { resolve } from "node:path";
import { type BridgeConfig, loadConfigFile, saveConfig } from "../../config/index.js";
import { parseConfig } from "../../config/schema.js";
import type { Logger } from "../../shared/logger.js";

export interface ConfigStoreOptions {
  readonly dataDir: string;
  readonly logger?: Logger;
}

/**
 * Serializes read/modify/write operations against the on-disk v6 config. The
 * config file remains the source of truth; environment overrides are never
 * persisted.
 */
export class ConfigStore {
  private readonly dataDir: string;
  private readonly logger?: Logger;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: ConfigStoreOptions) {
    this.dataDir = resolve(options.dataDir);
    this.logger = options.logger;
  }

  private context(): { readonly env: NodeJS.ProcessEnv } {
    return { env: { AGENT_BRIDGE_HOME: this.dataDir } };
  }

  private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  read(): BridgeConfig {
    return loadConfigFile(this.context());
  }

  write(config: BridgeConfig): Promise<BridgeConfig> {
    return this.enqueue(() => {
      const validated = parseConfig(config);
      saveConfig(validated, this.context());
      return validated;
    });
  }

  update(mutator: (current: BridgeConfig) => BridgeConfig): Promise<BridgeConfig> {
    return this.enqueue(() => {
      const current = this.read();
      const next = parseConfig(mutator(current));
      saveConfig(next, this.context());
      this.logger?.info("configuration updated", { workspaces: next.workspaces.length });
      return next;
    });
  }
}
