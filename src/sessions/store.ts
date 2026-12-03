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
import { SESSION_ID_PATTERN, type SessionRecord, sessionRecordSchema } from "./types.js";

export interface SessionStoreOptions {
  /** Directory containing session records, normally `<dataDir>/sessions`. */
  readonly directory: string;
  readonly logger?: Logger;
}

function invalidId(): BridgeError {
  return new BridgeError("Session id is invalid.", { code: "SESSION_INVALID" });
}

function invalidRecord(): BridgeError {
  return new BridgeError("Session record is invalid.", { code: "SESSION_INVALID" });
}

function corrupt(cause?: unknown): BridgeError {
  return new BridgeError("Session record could not be read.", {
    code: "SESSION_CORRUPT",
    ...(cause === undefined ? {} : { cause }),
  });
}

function storeFailure(cause?: unknown): BridgeError {
  return new BridgeError("Session store is unavailable.", {
    code: "SESSION_STORE_ERROR",
    ...(cause === undefined ? {} : { cause }),
  });
}

/**
 * File-backed Bridge session records. Each session is one JSON file under
 * `<dataDir>/sessions`, written with a same-directory temporary file, fsync and
 * rename. Session ids are validated before they ever reach a path, and invalid
 * records are skipped during listing rather than deleting unrelated files.
 */
export class SessionStore {
  readonly directory: string;
  private readonly logger?: Logger;

  constructor(options: SessionStoreOptions) {
    this.directory = options.directory;
    this.logger = options.logger;
  }

  /** Returns undefined for a valid id whose record does not exist. */
  read(sessionId: string): SessionRecord | undefined {
    const path = this.filePath(sessionId);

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

    const parsed = sessionRecordSchema.safeParse(value);
    if (!parsed.success) throw corrupt(parsed.error);
    if (parsed.data.sessionId !== sessionId) throw corrupt();
    return parsed.data;
  }

  /** Reads every valid record; unreadable records are skipped and logged. */
  list(): SessionRecord[] {
    let entries: Dirent[];
    try {
      entries = readdirSync(this.directory, { withFileTypes: true });
    } catch (error) {
      if (isErrnoError(error, "ENOENT")) return [];
      throw storeFailure(error);
    }

    const records: SessionRecord[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const sessionId = entry.name.slice(0, -".json".length);
      if (!SESSION_ID_PATTERN.test(sessionId)) continue;

      try {
        const record = this.read(sessionId);
        if (record !== undefined) records.push(record);
      } catch (error) {
        if (
          error instanceof BridgeError &&
          (error.code === "SESSION_CORRUPT" || error.code === "SESSION_NOT_FOUND")
        ) {
          this.logger?.warn("session record skipped", { reason: "unreadable" });
          continue;
        }
        throw error;
      }
    }

    return records.sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) ||
        left.sessionId.localeCompare(right.sessionId),
    );
  }

  /** Atomically creates or replaces one record with owner-only permissions. */
  write(record: SessionRecord): void {
    if (!SESSION_ID_PATTERN.test(record.sessionId)) throw invalidId();
    const parsed = sessionRecordSchema.safeParse(record);
    if (!parsed.success) throw invalidRecord();

    this.ensureDirectory();
    const path = this.filePath(parsed.data.sessionId);
    const temporary = join(
      this.directory,
      `.${parsed.data.sessionId}-${process.pid}-${randomBytes(8).toString("hex")}.tmp`,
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
        // Best-effort cleanup of one temporary file; report the write error.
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

  private filePath(sessionId: string): string {
    if (!SESSION_ID_PATTERN.test(sessionId)) throw invalidId();
    return join(this.directory, `${sessionId}.json`);
  }
}
