export interface BridgeErrorOptions {
  readonly code?: string;
  readonly exitCode?: number;
  readonly cause?: unknown;
  /**
   * Optional machine-readable, path-free details. MCP responses may expose
   * these fields (for example an approval id or a current hash), so callers
   * must never put absolute paths, secrets, prompts, or file content here.
   */
  readonly details?: Record<string, unknown>;
}

/**
 * Expected, user-facing failures. The CLI prints `message` without a stack and
 * exits with `exitCode`.
 */
export class BridgeError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly details?: Record<string, unknown>;

  constructor(message: string, options: BridgeErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "BridgeError";
    this.code = options.code ?? "BRIDGE_ERROR";
    this.exitCode = options.exitCode ?? 1;
    this.details = options.details;
  }
}

export class ConfigError extends BridgeError {
  constructor(message: string, options: Omit<BridgeErrorOptions, "code" | "exitCode"> = {}) {
    super(message, { ...options, code: "CONFIG_ERROR" });
    this.name = "ConfigError";
  }
}

export function isErrnoError(error: unknown, code: string): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return (error as { code?: unknown }).code === code;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * A body-free error label safe for request-path logs. Error messages may quote
 * request content, so transport failures log only the error kind.
 */
export function errorKind(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const name = (error as { name?: unknown }).name;
    const code = (error as { code?: unknown }).code;
    if (typeof name === "string" && typeof code === "string") return `${name} (${code})`;
    if (typeof name === "string") return name;
    if (typeof code === "string") return code;
  }
  return error instanceof Error ? "Error" : "UnknownError";
}
