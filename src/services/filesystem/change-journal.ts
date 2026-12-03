import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { BridgeError, isErrnoError } from "../../shared/errors.js";
import type { ChangeSetOperation } from "./change-set-types.js";

export const CHANGE_SET_ID_PATTERN =
  /^cs_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const CHANGE_TYPES = ["write", "patch", "copy", "move", "delete"] as const;
const JOURNAL_STATUSES = ["applying", "completed", "rolled_back", "failed"] as const;
const STEP_STATUSES = [
  "pending",
  "applying",
  "applied",
  "skipped",
  "failed",
  "rolled_back",
] as const;

export type ChangeJournalStatus = (typeof JOURNAL_STATUSES)[number];
export type ChangeJournalStepStatus = (typeof STEP_STATUSES)[number];

export interface ChangeJournalStep {
  index: number;
  type: ChangeSetOperation;
  status: ChangeJournalStepStatus;
  /** Primary target, workspace-relative. */
  path: string;
  sourcePath?: string;
  destinationPath?: string;
  /** Hash of the primary target before the change. */
  beforeHash?: string;
  /** Hash of the move/copy source. */
  sourceHash?: string;
  /** Expected hash of the primary target after the change. */
  afterHash?: string;
  /** Backup path, relative to the transaction directory. */
  backupPath?: string;
  /** Move destination backup path, relative to the transaction directory. */
  destinationBackupPath?: string;
  /** Deleted file location, relative to the data directory. */
  trashPath?: string;
  /** Staging file, workspace-relative. */
  temporaryPath?: string;
  /** Whether the primary target existed before the change. */
  hadOriginal: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ChangeJournal {
  version: 1;
  txnId: string;
  workspaceId: string;
  status: ChangeJournalStatus;
  paramsHash: string;
  createdAt: number;
  updatedAt: number;
  steps: ChangeJournalStep[];
}

function invalidJournal(reason: string): BridgeError {
  return new BridgeError(`Invalid change-set journal: ${reason}`, {
    code: "INVALID_CHANGESET_JOURNAL",
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && HASH_PATTERN.test(value);
}

function isChangeType(value: unknown): value is ChangeSetOperation {
  return typeof value === "string" && (CHANGE_TYPES as readonly string[]).includes(value);
}

function isJournalStatus(value: unknown): value is ChangeJournalStatus {
  return typeof value === "string" && (JOURNAL_STATUSES as readonly string[]).includes(value);
}

function isStepStatus(value: unknown): value is ChangeJournalStepStatus {
  return typeof value === "string" && (STEP_STATUSES as readonly string[]).includes(value);
}

/** True for a non-empty POSIX relative path without `..` or drive/UNC roots. */
export function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) return false;
  if (posix.isAbsolute(value) || win32.isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    return false;
  }

  const normalized = posix.normalize(value.replaceAll("\\", "/"));
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return false;
  return !normalized.split("/").includes("..");
}

export function isChangeSetId(value: unknown): value is string {
  return typeof value === "string" && CHANGE_SET_ID_PATTERN.test(value);
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw invalidJournal(`${key} must be a non-empty string`);
  }
  return value;
}

function optionalHash(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!isHash(value)) throw invalidJournal(`${key} must be a lowercase SHA-256 value`);
  return value;
}

function optionalRelativePath(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!isSafeRelativePath(value)) {
    throw invalidJournal(`${key} must be a safe relative path`);
  }
  return value;
}

function requiredTimestamp(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw invalidJournal(`${key} must be a non-negative timestamp`);
  }
  return value;
}

function parseStep(value: unknown, position: number): ChangeJournalStep {
  if (!isRecord(value)) throw invalidJournal(`steps[${position}] must be an object`);

  const index = value.index;
  if (
    typeof index !== "number" ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index !== position
  ) {
    throw invalidJournal(`steps[${position}].index must equal its position`);
  }

  const type = value.type;
  if (!isChangeType(type)) throw invalidJournal(`steps[${position}].type is invalid`);

  const status = value.status;
  if (!isStepStatus(status)) throw invalidJournal(`steps[${position}].status is invalid`);

  const path = requiredString(value, "path");
  if (!isSafeRelativePath(path)) {
    throw invalidJournal(`steps[${position}].path must be a safe relative path`);
  }

  const hadOriginal = value.hadOriginal;
  if (typeof hadOriginal !== "boolean") {
    throw invalidJournal(`steps[${position}].hadOriginal must be a boolean`);
  }

  const sourcePath = optionalRelativePath(value, "sourcePath");
  const destinationPath = optionalRelativePath(value, "destinationPath");
  const beforeHash = optionalHash(value, "beforeHash");
  const sourceHash = optionalHash(value, "sourceHash");
  const afterHash = optionalHash(value, "afterHash");
  const backupPath = optionalRelativePath(value, "backupPath");
  const destinationBackupPath = optionalRelativePath(value, "destinationBackupPath");
  const trashPath = optionalRelativePath(value, "trashPath");
  const temporaryPath = optionalRelativePath(value, "temporaryPath");

  return {
    index,
    type,
    status,
    path,
    ...(sourcePath === undefined ? {} : { sourcePath }),
    ...(destinationPath === undefined ? {} : { destinationPath }),
    ...(beforeHash === undefined ? {} : { beforeHash }),
    ...(sourceHash === undefined ? {} : { sourceHash }),
    ...(afterHash === undefined ? {} : { afterHash }),
    ...(backupPath === undefined ? {} : { backupPath }),
    ...(destinationBackupPath === undefined ? {} : { destinationBackupPath }),
    ...(trashPath === undefined ? {} : { trashPath }),
    ...(temporaryPath === undefined ? {} : { temporaryPath }),
    hadOriginal,
    createdAt: requiredTimestamp(value, "createdAt"),
    updatedAt: requiredTimestamp(value, "updatedAt"),
  };
}

/** Validates an untrusted journal object read from disk. */
export function parseChangeJournal(value: unknown, expectedTxnId: string): ChangeJournal {
  if (!isRecord(value)) throw invalidJournal("journal must be an object");
  if (value.version !== 1) throw invalidJournal("version must be 1");

  const txnId = value.txnId;
  if (!isChangeSetId(txnId) || txnId !== expectedTxnId) {
    throw invalidJournal("txnId does not match its directory");
  }

  const workspaceId = requiredString(value, "workspaceId");
  const status = value.status;
  if (!isJournalStatus(status)) throw invalidJournal("status is invalid");

  const paramsHash = value.paramsHash;
  if (!isHash(paramsHash)) throw invalidJournal("paramsHash must be a SHA-256 value");

  const stepsValue = value.steps;
  if (!Array.isArray(stepsValue)) throw invalidJournal("steps must be an array");

  return {
    version: 1,
    txnId,
    workspaceId,
    status,
    paramsHash,
    createdAt: requiredTimestamp(value, "createdAt"),
    updatedAt: requiredTimestamp(value, "updatedAt"),
    steps: stepsValue.map((step, position) => parseStep(step, position)),
  };
}

export function changeSetDirectory(dataDir: string, txnId: string): string {
  if (!isChangeSetId(txnId)) {
    throw new BridgeError("Invalid change-set transaction id.", {
      code: "INVALID_CHANGESET_ID",
    });
  }
  return join(dataDir, "changesets", txnId);
}

async function unlinkIfExists(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!isErrnoError(error, "ENOENT")) throw error;
  }
}

/**
 * Atomically replaces `journal.json` in the transaction directory. The payload
 * is written to a same-directory temporary file, fsynced, then renamed.
 */
export async function writeChangeJournal(directory: string, journal: ChangeJournal): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, "journal.json");
  const temporary = join(
    directory,
    `.journal-${process.pid}-${randomBytes(8).toString("hex")}.tmp`,
  );
  const payload = `${JSON.stringify(journal, null, 2)}\n`;

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(payload, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, target);
  } catch (error) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Best-effort close before removing the temporary journal file.
      }
    }
    try {
      await unlinkIfExists(temporary);
    } catch {
      // Cleanup is best effort; the original journal is untouched.
    }
    throw error;
  }
}

/** Reads and validates `journal.json`; rejects symlinks and malformed data. */
export async function readChangeJournal(
  directory: string,
  expectedTxnId: string,
): Promise<ChangeJournal> {
  const file = join(directory, "journal.json");

  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(file);
  } catch (error) {
    if (isErrnoError(error, "ENOENT")) {
      throw new BridgeError("Change-set journal does not exist.", {
        code: "INVALID_CHANGESET_JOURNAL",
      });
    }
    throw new BridgeError("Change-set journal could not be inspected.", {
      code: "INVALID_CHANGESET_JOURNAL",
    });
  }

  if (info.isSymbolicLink() || !info.isFile()) {
    throw invalidJournal("journal.json must be a regular file");
  }
  if (info.size > 4_194_304) {
    throw invalidJournal("journal.json is too large");
  }

  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    throw new BridgeError("Change-set journal could not be read.", {
      code: "INVALID_CHANGESET_JOURNAL",
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalidJournal("journal.json is not valid JSON");
  }

  return parseChangeJournal(parsed, expectedTxnId);
}

/** Resolves a safe relative path below `base`, rejecting traversal. */
export function resolveWithin(base: string, relativePath: string): string {
  if (!isSafeRelativePath(relativePath)) {
    throw new BridgeError("Journal path is not a safe relative path.", {
      code: "INVALID_CHANGESET_JOURNAL",
    });
  }
  return join(base, ...relativePath.split("/"));
}
