import { existsSync, lstatSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, isErrnoError } from "../shared/errors.js";
import { UI_BASE_PATH } from "./contracts.js";
import { sendText, setUiSecurityHeaders } from "./http.js";

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * Default build output: `dist/web` next to the compiled `dist/ui` module. When
 * running from `src` (bun dev), fall back to the repository's built assets.
 */
export function defaultUiAssetDir(): string {
  const compiled = fileURLToPath(new URL("../web/", import.meta.url));
  if (existsSync(join(compiled, "index.html"))) return compiled;

  // `bun src/index.ts` resolves this module under `src/ui`; the repository
  // build output is still at `<repo>/dist/web`.
  const fromSource = fileURLToPath(new URL("../../dist/web/", import.meta.url));
  if (existsSync(join(fromSource, "index.html"))) return fromSource;

  const built = join(process.cwd(), "dist", "web");
  if (existsSync(join(built, "index.html"))) return built;
  return compiled;
}

/** Fails fast at startup instead of serving a broken UI shell. */
export function assertUiAssets(assetDir: string): void {
  const indexPath = join(assetDir, "index.html");
  try {
    if (lstatSync(indexPath).isFile()) return;
  } catch {
    // Fall through to the shared configuration error.
  }

  throw new ConfigError(
    "Web UI assets were not found. Run `bun run build:web` before `agent-bridge start`.",
  );
}

function mimeType(path: string): string {
  return MIME_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isInside(root: string, target: string): boolean {
  const value = relative(root, target);
  return value.length > 0 && !value.startsWith("..") && !isAbsolute(value);
}

/**
 * Serves one static file from the Vite build directory. Only GET/HEAD is
 * allowed, traversal and encoded separators are rejected before touching the
 * filesystem, and the final realpath must stay inside the asset directory.
 */
export async function serveUiAsset(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  assetDir: string,
): Promise<void> {
  setUiSecurityHeaders(res);

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    sendText(res, 405, "Method not allowed.");
    return;
  }

  const rawRelative = pathname === UI_BASE_PATH ? "" : pathname.slice(UI_BASE_PATH.length);
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawRelative);
  } catch {
    sendText(res, 400, "Invalid UI asset path.");
    return;
  }

  if (hasControlCharacters(decoded) || decoded.includes("\\")) {
    sendText(res, 400, "Invalid UI asset path.");
    return;
  }

  const segments = decoded.split("/");
  if (segments.some((segment) => segment === "..")) {
    sendText(res, 400, "Invalid UI asset path.");
    return;
  }

  const normalized = segments.filter((segment) => segment.length > 0).join("/");
  const fileRelative = normalized.length === 0 ? "index.html" : normalized;
  const target = resolve(assetDir, fileRelative);

  if (target !== assetDir && !isInside(assetDir, target)) {
    sendText(res, 400, "Invalid UI asset path.");
    return;
  }

  try {
    const linkStat = await lstat(target);
    if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
      sendText(res, 404, "Not found.");
      return;
    }

    const [realRoot, realTarget] = await Promise.all([realpath(assetDir), realpath(target)]);
    if (!isInside(realRoot, realTarget)) {
      sendText(res, 404, "Not found.");
      return;
    }

    const content = await readFile(realTarget);
    res.writeHead(200, {
      "Content-Type": mimeType(target),
      "Content-Length": content.byteLength,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(content);
  } catch (error) {
    if (isErrnoError(error, "ENOENT") || isErrnoError(error, "ENOTDIR")) {
      sendText(res, 404, "Not found.");
      return;
    }
    sendText(res, 500, "Unable to read UI asset.");
  }
}
