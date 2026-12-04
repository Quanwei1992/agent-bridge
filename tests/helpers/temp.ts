import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";

/**
 * Returns the canonical temporary base. GitHub Actions sets TEMP to an 8.3
 * short path (for example C:\Users\RUNNER~1\...), while workspace roots are
 * canonicalized to the long form. Returning the short form makes path
 * comparisons and workspace-root redaction inconsistent.
 */
function preferredTempBase(): string {
  const opencode = join(tmpdir(), "opencode");
  return realpathSync.native(existsSync(opencode) ? opencode : tmpdir());
}

export async function makeTempDirectory(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(preferredTempBase(), prefix)));
}

/**
 * Removes only a directory that was created by `makeTempDirectory`: it must be
 * directly below the OS temp base and its name must carry the Phase 1 prefix.
 */
export async function removeTempDirectory(directory: string): Promise<void> {
  const base = preferredTempBase();
  const baseWithSeparator = base.endsWith(sep) ? base : `${base}${sep}`;

  if (
    !directory.startsWith(baseWithSeparator) ||
    !basename(directory).startsWith("agent-bridge-phase1-")
  ) {
    throw new Error("Refusing to remove an unverified temporary directory.");
  }

  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export async function cleanupTempDirectories(directories: string[]): Promise<void> {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined) await removeTempDirectory(directory);
  }
}
