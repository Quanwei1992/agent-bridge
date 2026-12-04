import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  hostHeaderValidation,
  type NodeMcpRequestHandler,
  originValidation,
  toNodeHandler,
} from "@modelcontextprotocol/node";
import { resolveConfigHome, type ServiceUrls, serviceUrls } from "../config/index.js";
import type { BridgeConfig } from "../config/schema.js";
import { BridgeError, errorKind, errorMessage } from "../shared/errors.js";
import { createLogger, type Logger } from "../shared/logger.js";
import { ACTIVE_TASK_STATUSES } from "../tasks/store-types.js";
import {
  assertUiAssets,
  createUiToken,
  defaultUiAssetDir,
  handleUiRequest,
  UI_BASE_PATH,
} from "../ui/index.js";
import { createBridgeMcpHandler } from "./server.js";
import { type BridgeServices, createBridgeServices } from "./services.js";

export const MCP_PATH = "/mcp";
export const HEALTH_PATH = "/health";
export const TOKEN_HEADER = "X-Agent-Bridge-Token";
const TOKEN_HEADER_KEY = TOKEN_HEADER.toLowerCase();

// Keep this above security.maxFileBytes plus JSON escaping/path overhead so a
// file at the configured maximum can actually be written through MCP.
const MIN_REQUEST_BODY_BYTES = 4_194_304;
const HEADERS_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;
const KEEP_ALIVE_TIMEOUT_MS = 5_000;
const MAX_HEADERS_COUNT = 100;
const FORCE_CLOSE_AFTER_MS = 1_000;

export interface StartBridgeServerOptions {
  readonly config: BridgeConfig;
  readonly env?: NodeJS.ProcessEnv;
  readonly logger?: Logger;
  /**
   * Data directory for task/session/approval/change records when services are
   * constructed here. Defaults to the configured AGENT_BRIDGE_HOME.
   */
  readonly dataDir?: string;
  /**
   * Pre-built services. When omitted, the transport constructs them from the
   * config so callers such as tests can start a bare Phase 0-style server.
   */
  readonly services?: BridgeServices;
  /**
   * Factory used by `reload()` to build a fresh service graph for a new
   * config. Required for live setup/config apply.
   */
  readonly createServices?: (config: BridgeConfig) => BridgeServices;
  /**
   * Local Web UI. `agent-bridge start` enables it by default (`--no-ui` turns
   * it off); tests may pass a temporary asset directory.
   */
  readonly ui?: {
    readonly enabled: boolean;
    readonly assetDir?: string;
  };
}

function createServices(
  config: BridgeConfig,
  logger: Logger,
  env: NodeJS.ProcessEnv,
  dataDir?: string,
): BridgeServices {
  return createBridgeServices(config, logger, undefined, {
    dataDir: dataDir ?? resolveConfigHome({ env }),
    env,
  });
}

export interface RunningBridgeServer {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly mcpUrl: string;
  readonly healthUrl: string;
  readonly urls: ServiceUrls;
  /** Present only when the Web UI is enabled; includes a per-start token fragment. */
  readonly uiUrl?: string;
  /** Test/diagnostic handle for the per-start token. Never log this value. */
  readonly uiToken?: string;
  /** Rebuilds the service graph in place; keeps the listener and UI token. */
  reload(config: BridgeConfig): Promise<void>;
  close(): Promise<void>;
}

function isSecurityHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "cache-control" || lower === "x-content-type-options";
}

function securityHeaderValue(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower === "cache-control") return "no-store, no-cache, no-transform";
  if (lower === "x-content-type-options") return "nosniff";
  return undefined;
}

/**
 * Installs the Phase 0 security headers and keeps them authoritative when the
 * MCP/SSE layer supplies its own `Cache-Control` value.
 */
function applySecurityHeaders(res: ServerResponse): void {
  const originalSetHeader = res.setHeader.bind(res) as (
    name: string,
    value: string | number | readonly string[],
  ) => ServerResponse;
  const originalWriteHead = res.writeHead.bind(res) as (
    statusCode: number,
    ...rest: unknown[]
  ) => ServerResponse;

  res.setHeader = ((name: string, value: string | number | readonly string[]) => {
    const forced = securityHeaderValue(name);
    return originalSetHeader(name, forced ?? value);
  }) as ServerResponse["setHeader"];

  const setSecurityHeaders = (): void => {
    originalSetHeader("Cache-Control", "no-store");
    originalSetHeader("X-Content-Type-Options", "nosniff");
  };

  res.writeHead = ((statusCode: number, ...rest: unknown[]) => {
    setSecurityHeaders();

    const last = rest[rest.length - 1];
    if (Array.isArray(last)) {
      for (let index = last.length - 2; index >= 0; index -= 2) {
        const key = last[index];
        if (typeof key === "string" && isSecurityHeader(key)) last.splice(index, 2);
      }
    } else if (typeof last === "object" && last !== null) {
      const headers = last as Record<string, unknown>;
      for (const key of Object.keys(headers)) {
        if (isSecurityHeader(key)) delete headers[key];
      }
    }

    return originalWriteHead(statusCode, ...rest);
  }) as ServerResponse["writeHead"];

  setSecurityHeaders();
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }

  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function normalizePath(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) return pathname.slice(0, -1);
  return pathname;
}

function unbracketHost(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function readConfiguredToken(config: BridgeConfig, env: NodeJS.ProcessEnv): string | undefined {
  const value = env[config.server.authTokenEnv];
  return typeof value === "string" ? value : undefined;
}

function tokenMatches(expected: string, req: IncomingMessage): boolean {
  const header = req.headers[TOKEN_HEADER_KEY];
  if (typeof header !== "string" || header.length === 0 || expected.length === 0) {
    return false;
  }

  const expectedBytes = Buffer.from(expected, "utf8");
  const providedBytes = Buffer.from(header, "utf8");
  if (expectedBytes.length !== providedBytes.length) return false;
  return timingSafeEqual(expectedBytes, providedBytes);
}

/**
 * Starts the Phase 0 HTTP server: Streamable HTTP at `/mcp`, a JSON health
 * snapshot at `/health`, and nothing else.
 *
 * Security model:
 * - Host/Origin guards protect both `/mcp` and `/health` unconditionally.
 * - The token is additive: when `config.server.authTokenEnv` is set, `/mcp`
 *   requires `X-Agent-Bridge-Token` in addition to the Host/Origin guards.
 *   The official tunnel client forwards the local Host, so the guards remain
 *   valid for tunnel traffic.
 */
export async function startBridgeServer(
  options: StartBridgeServerOptions,
): Promise<RunningBridgeServer> {
  const { config } = options;
  const env = options.env ?? process.env;
  const logger = options.logger ?? createLogger({ level: config.logging.level });
  let currentServices =
    options.services === undefined
      ? createServices(config, logger, env, options.dataDir)
      : { ...options.services, logger: options.services.logger ?? logger };

  const ui =
    options.ui?.enabled === true
      ? (() => {
          const assetDir = options.ui.assetDir ?? defaultUiAssetDir();
          assertUiAssets(assetDir);
          return { assetDir, token: createUiToken() };
        })()
      : undefined;

  const initializeServices = async (
    services: BridgeServices,
    recoverChangesets: boolean,
  ): Promise<void> => {
    if (recoverChangesets) {
      try {
        const recovery = await services.changeSetService.recoverPendingChangesets();
        if (recovery.failed.length > 0) {
          logger.warn("change-set recovery reported failures", {
            failed: recovery.failed.length,
          });
        }
      } catch (error) {
        logger.warn("change-set recovery failed", { error: errorKind(error) });
      }
    }

    try {
      await services.taskManager.initialize();
      await services.sessionService?.initialize();
    } catch (error) {
      logger.warn("task/session recovery failed", { error: errorKind(error) });
    }

    try {
      await services.desktopHandoffService?.initialize();
    } catch (error) {
      logger.warn("desktop handoff initialization failed", { error: errorKind(error) });
    }
  };

  await initializeServices(currentServices, true);

  const maxRequestBodyBytes = Math.max(MIN_REQUEST_BODY_BYTES, config.security.maxFileBytes * 2);
  let currentMcpHandler = createBridgeMcpHandler(currentServices);
  let nodeHandler: NodeMcpRequestHandler = toNodeHandler(currentMcpHandler, {
    maxRequestBodySize: maxRequestBodyBytes,
    onerror: (error) => logger.warn("MCP adapter error", { error: errorKind(error) }),
  });

  const validateHost = hostHeaderValidation(config.server.allowedHosts);
  const validateOrigin = originValidation(config.server.allowedHosts);

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((error: unknown) => {
      logger.error("request failed", { error: errorKind(error) });
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, 500, { error: "internal_error", message: "Internal server error." });
    });
  });

  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.maxHeadersCount = MAX_HEADERS_COUNT;

  server.on("clientError", (error, socket) => {
    logger.debug("client error", { error: error.message });
    if (!socket.writable) return;
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    applySecurityHeaders(res);

    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      sendJson(res, 400, { error: "bad_request", message: "Invalid request URL." });
      return;
    }
    const path = normalizePath(url.pathname);

    if (path === HEALTH_PATH) {
      if (!validateHost(req, res)) return;
      if (!validateOrigin(req, res)) return;
      handleHealth(req, res);
      return;
    }

    if (path === MCP_PATH) {
      if (!validateHost(req, res)) return;
      if (!validateOrigin(req, res)) return;

      const expectedToken = readConfiguredToken(config, env);
      if (expectedToken !== undefined && !tokenMatches(expectedToken, req)) {
        sendJson(res, 401, {
          error: "unauthorized",
          message: `Missing or invalid ${TOKEN_HEADER} header.`,
        });
        return;
      }

      await nodeHandler(req, res);
      return;
    }

    if (
      ui !== undefined &&
      (path === UI_BASE_PATH ||
        path.startsWith(`${UI_BASE_PATH}/`) ||
        path === "/api" ||
        path.startsWith("/api/"))
    ) {
      if (!validateHost(req, res)) return;
      if (!validateOrigin(req, res)) return;
      await handleUiRequest(req, res, path, {
        services: currentServices,
        token: ui.token,
        assetDir: ui.assetDir,
        logger,
      });
      return;
    }

    sendJson(res, 404, { error: "not_found", message: "Not found." });
  }

  function handleHealth(req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      sendJson(res, 405, { error: "method_not_allowed", message: "Use GET /health." });
      return;
    }

    if (req.method === "HEAD") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end();
      return;
    }

    sendJson(res, 200, currentServices.health.snapshot());
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };

      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(config.server.port, unbracketHost(config.server.host));
    });
  } catch (error) {
    await currentMcpHandler.close().catch(() => undefined);
    throw error;
  }

  const address = server.address();
  if (address === null || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await currentMcpHandler.close().catch(() => undefined);
    throw new Error("Server did not expose a TCP address.");
  }

  const host = config.server.host;
  const port = address.port;
  const urls = serviceUrls(config, port);

  server.on("error", (error) => {
    logger.error("server error", { error: error.message });
  });

  logger.info("server started", {
    host,
    port,
    mcp: urls.mcp,
    health: urls.health,
    ui: ui !== undefined,
  });

  let closing: Promise<void> | undefined;
  let reloading: Promise<void> = Promise.resolve();
  const reload = (nextConfig: BridgeConfig): Promise<void> => {
    const operation = reloading.then(async () => {
      if (options.createServices === undefined) {
        throw new BridgeError("Live configuration reload is unavailable.", {
          code: "CONFIG_APPLY_UNAVAILABLE",
        });
      }
      if (closing !== undefined) {
        throw new BridgeError("The bridge is shutting down.", { code: "AGENT_SHUTDOWN" });
      }

      const oldServices = currentServices;
      const active = oldServices.taskManager
        .list()
        .some((task) => (ACTIVE_TASK_STATUSES as readonly string[]).includes(task.status));
      if (active) {
        throw new BridgeError(
          "Configuration cannot be applied while a task is queued or running.",
          { code: "BRIDGE_BUSY" },
        );
      }

      const nextServices = options.createServices(nextConfig);
      await initializeServices(nextServices, false);

      const activeAfterInit = oldServices.taskManager
        .list()
        .some((task) => (ACTIVE_TASK_STATUSES as readonly string[]).includes(task.status));
      if (activeAfterInit) {
        throw new BridgeError(
          "Configuration cannot be applied while a task is queued or running.",
          { code: "BRIDGE_BUSY" },
        );
      }

      const oldHandler = currentMcpHandler;
      currentServices = nextServices;
      currentMcpHandler = createBridgeMcpHandler(nextServices);
      nodeHandler = toNodeHandler(currentMcpHandler, {
        maxRequestBodySize: maxRequestBodyBytes,
        onerror: (error) => logger.warn("MCP adapter error", { error: errorKind(error) }),
      });

      try {
        await oldServices.taskManager.shutdown();
      } catch (error) {
        logger.warn("old task manager shutdown failed", { error: errorMessage(error) });
      }

      // Let in-flight requests finish on the old handler before closing it.
      const closeTimer = setTimeout(() => {
        void oldHandler.close().catch((error: unknown) => {
          logger.debug("old MCP handler close failed", { error: errorMessage(error) });
        });
      }, 30_000);
      closeTimer.unref();

      logger.info("services reloaded", {
        workspaces: nextConfig.workspaces.length,
        agent: nextConfig.agents.opencode.enabled,
        desktop: nextConfig.agents.opencode.desktop.enabled,
        tunnel: nextConfig.tunnel.enabled,
      });
    });

    reloading = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  };

  const close = (): Promise<void> => {
    if (closing !== undefined) return closing;

    closing = (async () => {
      try {
        await currentServices.taskManager.shutdown();
      } catch (error) {
        logger.warn("agent task shutdown failed", { error: errorMessage(error) });
      }

      try {
        await currentMcpHandler.close();
      } catch (error) {
        logger.warn("MCP handler close failed", { error: errorMessage(error) });
      }

      await new Promise<void>((resolve, reject) => {
        const forceTimer = setTimeout(() => {
          server.closeAllConnections();
        }, FORCE_CLOSE_AFTER_MS);
        forceTimer.unref();

        server.close((error) => {
          clearTimeout(forceTimer);
          if (error) reject(error);
          else resolve();
        });
        server.closeIdleConnections();
      });

      logger.info("server stopped", { host, port });
    })();

    return closing;
  };

  return {
    server,
    host,
    port,
    mcpUrl: urls.mcp,
    healthUrl: urls.health,
    urls,
    ...(ui === undefined
      ? {}
      : {
          uiUrl: `${urls.base}${UI_BASE_PATH}/#token=${encodeURIComponent(ui.token)}`,
          uiToken: ui.token,
        }),
    reload,
    close,
  };
}
