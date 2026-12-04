import type { IncomingMessage, ServerResponse } from "node:http";
import { BridgeError } from "../shared/errors.js";

export const UI_MAX_RPC_BODY_BYTES = 64 * 1024;

export const UI_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * Applies browser hardening to every UI/API response. Scripts are restricted to
 * same-origin build output; the UI deliberately has no inline scripts, external
 * fonts, CDNs, or CORS headers.
 */
export function setUiSecurityHeaders(res: ServerResponse): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", UI_CONTENT_SECURITY_POLICY);
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
}

export function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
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

export function sendText(
  res: ServerResponse,
  statusCode: number,
  body: string,
  contentType = "text/plain; charset=utf-8",
): void {
  if (res.headersSent) {
    res.end();
    return;
  }

  res.writeHead(statusCode, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function contentTypeHeader(req: IncomingMessage): string | undefined {
  const value = req.headers["content-type"];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

/** Reads one bounded JSON object; rejects form/text bodies and malformed JSON. */
export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = UI_MAX_RPC_BODY_BYTES,
): Promise<unknown> {
  const contentType = contentTypeHeader(req);
  const mediaType = contentType?.toLowerCase().split(";")[0]?.trim();
  if (mediaType !== "application/json") {
    throw new BridgeError("UI requests must use application/json.", {
      code: "UI_UNSUPPORTED_MEDIA_TYPE",
    });
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > maxBytes) {
      throw new BridgeError("UI request body is too large.", { code: "UI_BODY_TOO_LARGE" });
    }
    chunks.push(buffer);
  }

  if (total === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new BridgeError("UI request body is not valid JSON.", { code: "UI_INVALID_JSON" });
  }
}
