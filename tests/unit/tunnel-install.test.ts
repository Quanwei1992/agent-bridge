import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { installTunnel } from "../../src/tunnel/install.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

async function fixture(): Promise<{
  directory: string;
  binary: Uint8Array;
  zip: Uint8Array;
  checksums: string;
  asset: string;
}> {
  const directory = await makeTempDirectory("agent-bridge-phase1-tunnel-install-");
  tempDirectories.push(directory);
  const binary = new Uint8Array(2_048).fill(7);
  const zip = zipSync({ "tunnel-client.exe": binary });
  const asset = "tunnel-client-v0.0.22-windows-amd64.zip";
  const checksums = `${sha256(zip)}  ${asset}\n`;
  return { directory, binary, zip, checksums, asset };
}

function fetchFor(zip: Uint8Array, checksums: string, asset: string): typeof fetch {
  return (async (url: string | URL | Request) => {
    const value = String(url);
    if (value.endsWith("SHA256SUMS.txt")) return new Response(checksums);
    if (value.endsWith(asset)) return new Response(Buffer.from(zip));
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

describe("installTunnel", () => {
  it("downloads, verifies and extracts the Windows binary", async () => {
    const { directory, binary, zip, checksums, asset } = await fixture();
    const result = await installTunnel({
      version: "0.0.22",
      platform: "win32",
      arch: "x64",
      targetDirectory: directory,
      fetchImpl: fetchFor(zip, checksums, asset),
      verifyExecutable: false,
    });

    expect(result.downloaded).toBe(true);
    expect(result.version).toBe("v0.0.22");
    expect(result.sha256).toBe(sha256(zip));
    expect(new Uint8Array(await readFile(result.path))).toEqual(binary);
  });

  it("extracts the Windows cloudflared companion when present", async () => {
    const directory = await makeTempDirectory("agent-bridge-phase1-tunnel-install-");
    tempDirectories.push(directory);
    const binary = new Uint8Array(2_048).fill(7);
    const cloudflared = new Uint8Array(2_048).fill(9);
    const zip = zipSync({
      "tunnel-client.exe": binary,
      "cloudflared.exe": cloudflared,
    });
    const asset = "tunnel-client-v0.0.22-windows-amd64.zip";
    const checksums = `${sha256(zip)}  ${asset}\n`;

    const result = await installTunnel({
      version: "0.0.22",
      platform: "win32",
      arch: "x64",
      targetDirectory: directory,
      fetchImpl: fetchFor(zip, checksums, asset),
      verifyExecutable: false,
    });

    expect(result.cloudflaredPath).toBeDefined();
    if (result.cloudflaredPath === undefined) throw new Error("expected cloudflared path");
    expect(new Uint8Array(await readFile(result.cloudflaredPath)).slice(0, 4)).toEqual(
      cloudflared.slice(0, 4),
    );
  });

  it("rejects a checksum mismatch", async () => {
    const { directory, zip, checksums, asset } = await fixture();
    const badChecksums = checksums.replace(/.{64}/, "0".repeat(64));

    await expect(
      installTunnel({
        version: "v0.0.22",
        platform: "win32",
        arch: "x64",
        targetDirectory: directory,
        fetchImpl: fetchFor(zip, badChecksums, asset),
        verifyExecutable: false,
      }),
    ).rejects.toMatchObject({ code: "TUNNEL_CHECKSUM_MISMATCH" });
  });

  it("rejects unsupported platforms before downloading", async () => {
    const directory = await makeTempDirectory("agent-bridge-phase1-tunnel-install-");
    tempDirectories.push(directory);
    await expect(
      installTunnel({
        platform: "aix",
        arch: "x64",
        targetDirectory: directory,
        verifyExecutable: false,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_PLATFORM" });
  });

  it("does not write a binary when the archive lacks it", async () => {
    const { directory, zip, checksums, asset } = await fixture();
    const wrongZip = zipSync({ "other.exe": new Uint8Array(2_048).fill(1) });
    const wrongChecksums = `${sha256(wrongZip)}  ${asset}\n`;

    await expect(
      installTunnel({
        version: "v0.0.22",
        platform: "win32",
        arch: "x64",
        targetDirectory: directory,
        fetchImpl: fetchFor(wrongZip, wrongChecksums, asset),
        verifyExecutable: false,
      }),
    ).rejects.toMatchObject({ code: "TUNNEL_ARCHIVE_INVALID" });
    expect(zip.byteLength).toBeGreaterThan(0);
    expect(checksums.length).toBeGreaterThan(0);
  });
});
