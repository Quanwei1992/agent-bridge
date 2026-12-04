import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { get as httpsGet } from "node:https";
import { basename, join } from "node:path";
import { unzipSync } from "fflate";
import { resolveConfigHome } from "../config/paths.js";
import { probeCommand } from "../services/process/probe.js";
import { BridgeError } from "../shared/errors.js";

const GITHUB_API = "https://api.github.com/repos/openai/tunnel-client/releases/latest";
const GITHUB_RELEASES = "https://github.com/openai/tunnel-client/releases/download";
const MAX_DOWNLOAD_BYTES = 250 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
const DOWNLOAD_ATTEMPTS = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

export interface InstallTunnelOptions {
  readonly version?: string;
  readonly force?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly targetDirectory?: string;
  readonly fetchImpl?: typeof fetch;
  /** Disable the final `--version` probe in tests. */
  readonly verifyExecutable?: boolean;
}

export interface InstallTunnelResult {
  readonly path: string;
  readonly version: string;
  readonly sha256: string;
  readonly downloaded: boolean;
  /** Windows releases bundle the Cloudflare companion beside tunnel-client.exe. */
  readonly cloudflaredPath?: string;
}

function platformName(platform: NodeJS.Platform): string {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "darwin";
  if (platform === "linux") return "linux";
  throw new BridgeError(`Unsupported platform for tunnel-client: ${platform}`, {
    code: "UNSUPPORTED_PLATFORM",
  });
}

function archName(arch: string): string {
  if (arch === "x64") return "amd64";
  if (arch === "arm64") return "arm64";
  throw new BridgeError(`Unsupported architecture for tunnel-client: ${arch}`, {
    code: "UNSUPPORTED_PLATFORM",
  });
}

function normalizeTag(version: string): string {
  const trimmed = version.trim();
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

function assetName(tag: string, platform: string, arch: string): string {
  return `tunnel-client-${tag}-${platform}-${arch}.zip`;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function fetchBytes(fetchImpl: typeof fetch, url: string): Promise<Uint8Array> {
  const response = await fetchImpl(url, {
    headers: { Accept: "*/*", "User-Agent": "agent-bridge" },
    redirect: "follow",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new BridgeError(`Download failed with HTTP ${response.status}.`, {
      code: "TUNNEL_DOWNLOAD_FAILED",
    });
  }

  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
    throw new BridgeError("Download exceeds the tunnel-client size limit.", {
      code: "TUNNEL_DOWNLOAD_TOO_LARGE",
    });
  }

  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.byteLength > MAX_DOWNLOAD_BYTES) {
    throw new BridgeError("Download exceeds the tunnel-client size limit.", {
      code: "TUNNEL_DOWNLOAD_TOO_LARGE",
    });
  }
  return buffer;
}

/**
 * Downloads a release asset with Node's https client, following GitHub's
 * redirect to release-assets.githubusercontent.com. The global fetch/undici
 * client times out on these large assets in some corporate networks.
 */
function httpsGetBytes(url: string, redirects = 0): Promise<Uint8Array> {
  if (redirects > 5) {
    return Promise.reject(
      new BridgeError("Too many redirects while downloading tunnel-client.", {
        code: "TUNNEL_DOWNLOAD_FAILED",
      }),
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const request = httpsGet(
      url,
      {
        headers: { Accept: "*/*", "User-Agent": "agent-bridge" },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && response.headers.location !== undefined) {
          response.resume();
          httpsGetBytes(response.headers.location, redirects + 1).then(resolve, fail);
          return;
        }
        if (status < 200 || status >= 300) {
          response.resume();
          fail(
            new BridgeError(`Download failed with HTTP ${status}.`, {
              code: "TUNNEL_DOWNLOAD_FAILED",
            }),
          );
          return;
        }

        const contentLength = Number(response.headers["content-length"] ?? 0);
        if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
          response.resume();
          fail(
            new BridgeError("Download exceeds the tunnel-client size limit.", {
              code: "TUNNEL_DOWNLOAD_TOO_LARGE",
            }),
          );
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;
        response.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_DOWNLOAD_BYTES) {
            response.destroy();
            fail(
              new BridgeError("Download exceeds the tunnel-client size limit.", {
                code: "TUNNEL_DOWNLOAD_TOO_LARGE",
              }),
            );
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          if (settled) return;
          settled = true;
          resolve(new Uint8Array(Buffer.concat(chunks)));
        });
        response.on("error", fail);
      },
    );

    request.on("timeout", () => {
      request.destroy();
      fail(
        new BridgeError("Download timed out.", {
          code: "TUNNEL_DOWNLOAD_FAILED",
        }),
      );
    });
    request.on("error", fail);
  });
}

async function downloadBytes(
  url: string,
  fetchImpl: typeof fetch | undefined,
): Promise<Uint8Array> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
    try {
      return fetchImpl === undefined ? await httpsGetBytes(url) : await fetchBytes(fetchImpl, url);
    } catch (error) {
      lastError = error;
      if (attempt < DOWNLOAD_ATTEMPTS) await sleep(500 * attempt);
    }
  }
  throw lastError;
}

async function latestTag(fetchImpl: typeof fetch): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchImpl(GITHUB_API, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "agent-bridge" },
        redirect: "follow",
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        throw new BridgeError(
          `Could not resolve the latest tunnel-client release (HTTP ${response.status}).`,
          {
            code: "TUNNEL_RELEASE_FAILED",
          },
        );
      }

      const body = (await response.json()) as { tag_name?: unknown };
      if (typeof body.tag_name !== "string" || body.tag_name.length === 0) {
        throw new BridgeError("The latest tunnel-client release has no tag.", {
          code: "TUNNEL_RELEASE_FAILED",
        });
      }
      return normalizeTag(body.tag_name);
    } catch (error) {
      lastError = error;
      if (attempt < DOWNLOAD_ATTEMPTS) await sleep(500 * attempt);
    }
  }
  throw lastError;
}

function checksumFor(text: string, filename: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match === null) continue;
    if (basename(match[2] ?? "") === filename) return match[1]?.toLowerCase();
  }
  return undefined;
}

function extractArchiveEntry(zip: Uint8Array, wanted: string): Uint8Array | undefined {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(zip, {
      filter: (file) => basename(file.name) === wanted,
    });
  } catch (error) {
    throw new BridgeError("tunnel-client archive is not a valid ZIP.", {
      code: "TUNNEL_ARCHIVE_INVALID",
      cause: error,
    });
  }

  const entry = Object.entries(files).find(([name]) => basename(name) === wanted);
  return entry?.[1];
}

function extractBinary(zip: Uint8Array, platform: NodeJS.Platform): Uint8Array {
  const wanted = platform === "win32" ? "tunnel-client.exe" : "tunnel-client";
  const binary = extractArchiveEntry(zip, wanted);
  if (binary === undefined) {
    throw new BridgeError(`tunnel-client archive does not contain ${wanted}.`, {
      code: "TUNNEL_ARCHIVE_INVALID",
    });
  }
  return binary;
}

function writeExecutable(directory: string, name: string, binary: Uint8Array): string {
  const target = join(directory, name);
  const temporary = join(directory, `.${name}-${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(temporary, binary, { mode: 0o755, flag: "wx" });
    renameSync(temporary, target);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Best-effort cleanup.
    }
    throw new BridgeError("Could not write tunnel-client to the local bin directory.", {
      code: "TUNNEL_INSTALL_FAILED",
      cause: error,
    });
  }
  return target;
}

/**
 * Downloads the official tunnel-client release for the current platform,
 * verifies it against SHA256SUMS.txt, extracts the executables and writes them
 * atomically into the local Agent Bridge bin directory. Windows releases also
 * include the cloudflared companion used by tunnel-client.
 */
export async function installTunnel(
  options: InstallTunnelOptions = {},
): Promise<InstallTunnelResult> {
  const platform = options.platform ?? process.platform;
  const arch = archName(options.arch ?? process.arch);
  const osName = platformName(platform);
  const fetchImpl = options.fetchImpl;
  const targetDirectory =
    options.targetDirectory ?? join(resolveConfigHome({ env: options.env ?? process.env }), "bin");
  const target = join(
    targetDirectory,
    platform === "win32" ? "tunnel-client.exe" : "tunnel-client",
  );
  const cloudflaredTarget =
    platform === "win32" ? join(targetDirectory, "cloudflared.exe") : undefined;
  const existingCloudflared =
    cloudflaredTarget !== undefined && existsSync(cloudflaredTarget)
      ? { cloudflaredPath: cloudflaredTarget }
      : {};

  if (options.force !== true && existsSync(target)) {
    const probe = await probeCommand(target, ["--version"], { timeoutMs: 5_000 });
    if (!probe.available) {
      throw new BridgeError(
        "Existing tunnel-client cannot be executed. Use --force to reinstall it.",
        { code: "TUNNEL_INSTALL_FAILED" },
      );
    }

    const existingVersion = probe.stdout.split(/\s+/)[0] ?? "installed";
    if (options.version === undefined) {
      return {
        path: target,
        version: existingVersion.replace(/^v/, ""),
        sha256: "",
        downloaded: false,
        ...existingCloudflared,
      };
    }

    const desired = normalizeTag(options.version);
    if (existingVersion.includes(desired.replace(/^v/, ""))) {
      return {
        path: target,
        version: desired,
        sha256: "",
        downloaded: false,
        ...existingCloudflared,
      };
    }
  }

  const tag =
    options.version === undefined
      ? await latestTag(fetchImpl ?? fetch)
      : normalizeTag(options.version);
  const filename = assetName(tag, osName, arch);
  const checksums = await downloadBytes(`${GITHUB_RELEASES}/${tag}/SHA256SUMS.txt`, fetchImpl);
  const checksum = checksumFor(new TextDecoder().decode(checksums), filename);
  if (checksum === undefined) {
    throw new BridgeError(`No checksum found for ${filename}.`, {
      code: "TUNNEL_CHECKSUM_MISSING",
    });
  }

  const zip = await downloadBytes(`${GITHUB_RELEASES}/${tag}/${filename}`, fetchImpl);
  const actual = sha256(zip);
  if (actual !== checksum) {
    throw new BridgeError(`Checksum mismatch for ${filename}.`, {
      code: "TUNNEL_CHECKSUM_MISMATCH",
    });
  }

  const binary = extractBinary(zip, platform);
  if (binary.byteLength < 1024 || binary.byteLength > MAX_DOWNLOAD_BYTES) {
    throw new BridgeError("tunnel-client executable has an unexpected size.", {
      code: "TUNNEL_ARCHIVE_INVALID",
    });
  }

  mkdirSync(targetDirectory, { recursive: true, mode: 0o700 });
  writeExecutable(targetDirectory, basename(target), binary);

  let cloudflaredPath: string | undefined;
  if (cloudflaredTarget !== undefined) {
    const cloudflared = extractArchiveEntry(zip, "cloudflared.exe");
    if (cloudflared !== undefined && cloudflared.byteLength >= 1024) {
      cloudflaredPath = writeExecutable(targetDirectory, "cloudflared.exe", cloudflared);
    }
  }

  if (options.verifyExecutable !== false) {
    const probe = await probeCommand(target, ["--version"], { timeoutMs: 5_000 });
    if (!probe.available) {
      throw new BridgeError("Downloaded tunnel-client could not be executed.", {
        code: "TUNNEL_INSTALL_FAILED",
      });
    }
  }

  return {
    path: target,
    version: tag,
    sha256: actual,
    downloaded: true,
    ...(cloudflaredPath === undefined ? {} : { cloudflaredPath }),
  };
}
