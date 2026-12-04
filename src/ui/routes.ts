import type { IncomingMessage, ServerResponse } from "node:http";
import type { BridgeServices } from "../mcp/services.js";
import type { Logger } from "../shared/logger.js";
import { UI_BASE_PATH, UI_RPC_PATH } from "./contracts.js";
import { sendJson, setUiSecurityHeaders } from "./http.js";
import { handleUiRpc } from "./rpc.js";
import { serveUiAsset } from "./static.js";

export interface UiRouteOptions {
  readonly services: BridgeServices;
  readonly token: string;
  readonly assetDir: string;
  readonly logger?: Logger;
}

/**
 * Routes the local UI surface. The caller has already run Host and Origin
 * validation; this layer only distinguishes static assets from the JSON RPC
 * endpoint and returns false for non-UI paths.
 */
export async function handleUiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  options: UiRouteOptions,
): Promise<boolean> {
  if (pathname === UI_BASE_PATH) {
    await serveUiAsset(req, res, pathname, options.assetDir);
    return true;
  }

  if (pathname.startsWith(`${UI_BASE_PATH}/`)) {
    await serveUiAsset(req, res, pathname, options.assetDir);
    return true;
  }

  if (pathname === UI_RPC_PATH) {
    setUiSecurityHeaders(res);
    await handleUiRpc(req, res, {
      services: options.services,
      token: options.token,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    });
    return true;
  }

  if (pathname === "/api" || pathname.startsWith("/api/")) {
    setUiSecurityHeaders(res);
    sendJson(res, 404, {
      ok: false,
      error: { code: "NOT_FOUND", message: "Unknown UI API route." },
    });
    return true;
  }

  return false;
}
