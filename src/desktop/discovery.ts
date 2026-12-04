import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import * as z from "zod/v4";
import { BridgeError, errorMessage, isErrnoError } from "../shared/errors.js";

export interface OpenCodeServiceDescriptor {
  readonly id: string;
  readonly version: string;
  readonly url: string;
  readonly pid: number;
  readonly password: string;
  readonly source: "discovery" | "explicit";
}

export interface DiscoveryOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly stateFile?: string;
  readonly explicitUrl?: string;
  readonly passwordEnv?: string;
}

const descriptorSchema = z.object({
  id: z.string().min(1).max(256),
  version: z.string().min(1).max(100),
  url: z.string().min(1).max(2048),
  pid: z.number().int().nonnegative(),
  password: z.string().min(1).max(4096),
});

function invalid(message: string, cause?: unknown): BridgeError {
  return new BridgeError(message, {
    code: "DESKTOP_DISCOVERY_FAILED",
    ...(cause === undefined ? {} : { cause }),
  });
}

export function isLoopbackServiceUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  if (url.pathname !== "" && url.pathname !== "/") return false;
  if (url.search !== "" || url.hash !== "") return false;

  const host = url.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

export function openCodeStatePath(options: DiscoveryOptions = {}): string {
  if (options.stateFile !== undefined) return options.stateFile;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const xdgState = env.XDG_STATE_HOME;
  const root =
    xdgState !== undefined && xdgState.trim().length > 0 && isAbsolute(xdgState)
      ? xdgState
      : join(home, ".local", "state");
  return join(root, "opencode", "service.json");
}

function normalizeUrl(value: string): string {
  if (!isLoopbackServiceUrl(value)) {
    throw invalid("OpenCode Desktop service URL must be a loopback HTTP URL.");
  }
  return new URL(value).origin;
}

function readStateDescriptor(options: DiscoveryOptions): OpenCodeServiceDescriptor | undefined {
  const path = openCodeStatePath(options);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isErrnoError(error, "ENOENT")) return undefined;
    throw invalid("OpenCode Desktop service discovery file could not be read.", error);
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw invalid("OpenCode Desktop service discovery file is not valid JSON.", error);
  }

  const parsed = descriptorSchema.safeParse(value);
  if (!parsed.success) {
    throw invalid("OpenCode Desktop service discovery file is invalid.");
  }

  return {
    ...parsed.data,
    url: normalizeUrl(parsed.data.url),
    source: "discovery",
  };
}

function envPassword(env: NodeJS.ProcessEnv, name: string | undefined): string | undefined {
  if (name === undefined || name.trim().length === 0) return undefined;
  const value = env[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Resolves the official local Desktop service. A configured explicit URL is
 * preferred, but its password must come from `serverPasswordEnv` or from a
 * discovery file whose URL matches exactly. Non-loopback URLs are rejected.
 */
export function discoverOpenCodeService(options: DiscoveryOptions = {}): OpenCodeServiceDescriptor {
  const env = options.env ?? process.env;
  const explicitUrl = options.explicitUrl?.trim();
  const state = readStateDescriptor(options);

  if (explicitUrl !== undefined && explicitUrl.length > 0) {
    const url = normalizeUrl(explicitUrl);
    const password = envPassword(env, options.passwordEnv);
    if (password !== undefined) {
      return {
        id: state?.id ?? "explicit",
        version: state?.version ?? "unknown",
        url,
        pid: state?.pid ?? 0,
        password,
        source: "explicit",
      };
    }

    if (state !== undefined && state.url === url) {
      return { ...state, source: "explicit" };
    }

    throw new BridgeError(
      "An explicit OpenCode Desktop server URL requires serverPasswordEnv or a matching discovery file.",
      { code: "DESKTOP_AUTH_UNAVAILABLE" },
    );
  }

  if (state === undefined) {
    throw new BridgeError(
      "OpenCode Desktop is not running or its service discovery file is missing.",
      { code: "DESKTOP_SERVER_UNAVAILABLE" },
    );
  }

  return state;
}

export function describeDiscoveryError(error: unknown): string {
  if (error instanceof BridgeError) return error.code;
  return errorMessage(error);
}
