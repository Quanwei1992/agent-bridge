import { randomBytes } from "node:crypto";
import {
  closeSync,
  type Dirent,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { BridgeError, isErrnoError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { APPROVAL_ID_PATTERN, type ApprovalRequest, approvalRequestSchema } from "./types.js";

export interface ApprovalStoreOptions {
  /** Absolute or relative data directory; records go into `<directory>/approvals`. */
  readonly directory: string;
  readonly logger?: Logger;
}

function notFound(): BridgeError {
  return new BridgeError("Approval request was not found.", { code: "APPROVAL_NOT_FOUND" });
}

function corrupt(cause?: unknown): BridgeError {
  return new BridgeError("Approval request could not be read.", {
    code: "APPROVAL_CORRUPT",
    ...(cause === undefined ? {} : { cause }),
  });
}

function storeFailure(cause?: unknown): BridgeError {
  return new BridgeError("Approval store is unavailable.", {
    code: "APPROVAL_STORE_ERROR",
    ...(cause === undefined ? {} : { cause }),
  });
}

/**
 * File-backed approval records. Each request is one JSON file under
 * `<dataDir>/approvals`, written with a same-directory temporary file, fsync and
 * rename. Approval ids are validated before they ever reach a path.
 */
export class ApprovalStore {
  readonly directory: string;
  private readonly logger?: Logger;

  constructor(options: ApprovalStoreOptions) {
    this.directory = options.directory;
    this.logger = options.logger;
  }

  /** Returns undefined for a valid id whose record does not exist. */
  read(id: string): ApprovalRequest | undefined {
    const path = this.filePath(id);

    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if (isErrnoError(error, "ENOENT")) return undefined;
      throw storeFailure(error);
    }

    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw corrupt(error);
    }

    const parsed = approvalRequestSchema.safeParse(value);
    if (!parsed.success) throw corrupt(parsed.error);
    return parsed.data;
  }

  /** Reads every valid record; unreadable records are skipped and logged. */
  list(): ApprovalRequest[] {
    let entries: Dirent[];
    try {
      entries = readdirSync(this.directory, { withFileTypes: true });
    } catch (error) {
      if (isErrnoError(error, "ENOENT")) return [];
      throw storeFailure(error);
    }

    const requests: ApprovalRequest[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const id = entry.name.slice(0, -".json".length);
      if (!APPROVAL_ID_PATTERN.test(id)) continue;

      try {
        const request = this.read(id);
        if (request !== undefined) requests.push(request);
      } catch (error) {
        if (
          error instanceof BridgeError &&
          (error.code === "APPROVAL_CORRUPT" || error.code === "APPROVAL_NOT_FOUND")
        ) {
          this.logger?.warn("approval record skipped", { reason: "unreadable" });
          continue;
        }
        throw error;
      }
    }

    return requests;
  }

  /** Atomically creates or replaces one record with owner-only permissions. */
  write(request: ApprovalRequest): void {
    const parsed = approvalRequestSchema.safeParse(request);
    if (!parsed.success) throw corrupt(parsed.error);

    this.ensureDirectory();
    const path = this.filePath(parsed.data.approvalId);
    const temporary = join(
      this.directory,
      `.${parsed.data.approvalId}-${process.pid}-${randomBytes(8).toString("hex")}.tmp`,
    );

    try {
      const descriptor = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(descriptor, `${JSON.stringify(parsed.data, null, 2)}\n`, "utf8");
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      renameSync(temporary, path);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // Best-effort cleanup of a single temporary file; report the write error.
      }
      throw storeFailure(error);
    }
  }

  private ensureDirectory(): void {
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw storeFailure(error);
    }
  }

  private filePath(id: string): string {
    if (!APPROVAL_ID_PATTERN.test(id)) throw notFound();
    return join(this.directory, `${id}.json`);
  }
}
