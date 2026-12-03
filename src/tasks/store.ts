import { randomBytes } from "node:crypto";
import {
  closeSync,
  type Dirent,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { BridgeError, isErrnoError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import {
  ACTIVE_TASK_STATUSES,
  DEFAULT_TASK_LOG_LIMIT,
  MAX_TASK_LOG_LIMIT,
  MAX_TASK_LOG_TEXT_BYTES,
  TASK_ID_PATTERN,
  type TaskLogEntry,
  type TaskLogQuery,
  type TaskMeta,
  type TaskRecoveryEntry,
  type TaskResult,
  type TaskStatus,
  type TaskStore,
  taskLogEntrySchema,
  taskMetaSchema,
  taskResultSchema,
} from "./store-types.js";

const ACTIVE_STATUS_SET: ReadonlySet<TaskStatus> = new Set(ACTIVE_TASK_STATUSES);
const TASK_RECOVERY_MESSAGE = "Task was interrupted by a service restart.";
const TASK_RECOVERY_TEXT = "Task interrupted after service restart.";

export interface FileTaskStoreOptions {
  /** Agent Bridge data directory; tasks go into `<dataDir>/tasks/<taskId>/`. */
  readonly dataDir: string;
  readonly logger?: Logger;
  readonly now?: () => Date;
  /** Bounds each event's text in bytes. Defaults to 16 KiB. */
  readonly maxEventBytes?: number;
}

export interface InMemoryTaskStoreOptions {
  readonly logger?: Logger;
  readonly now?: () => Date;
  readonly maxEventBytes?: number;
}

function invalidArgument(message: string): BridgeError {
  return new BridgeError(message, { code: "INVALID_ARGUMENT" });
}

function invalidTaskId(): BridgeError {
  return invalidArgument("Task id is invalid.");
}

function notFound(): BridgeError {
  return new BridgeError("Task was not found.", { code: "TASK_NOT_FOUND" });
}

function conflict(): BridgeError {
  return new BridgeError("Task already exists.", { code: "TASK_STORE_CONFLICT" });
}

function storeFailure(cause?: unknown): BridgeError {
  return new BridgeError("Task store is unavailable.", {
    code: "TASK_STORE_ERROR",
    ...(cause === undefined ? {} : { cause }),
  });
}

function corrupt(cause?: unknown): BridgeError {
  return new BridgeError("Task record could not be read.", {
    code: "TASK_STORE_CORRUPT",
    ...(cause === undefined ? {} : { cause }),
  });
}

function capUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  return Buffer.from(value, "utf8").subarray(0, maxBytes).toString("utf8");
}

function validateTaskId(taskId: string): string {
  if (!TASK_ID_PATTERN.test(taskId)) throw invalidTaskId();
  return taskId;
}

function parseMeta(value: unknown): TaskMeta {
  const parsed = taskMetaSchema.safeParse(value);
  if (!parsed.success) throw invalidArgument("Task metadata is invalid.");
  return parsed.data;
}

function readMetaValue(value: unknown): TaskMeta {
  const parsed = taskMetaSchema.safeParse(value);
  if (!parsed.success) throw corrupt(parsed.error);
  return parsed.data;
}

function parseResultValue(value: unknown): TaskResult {
  const parsed = taskResultSchema.safeParse(value);
  if (!parsed.success) throw corrupt(parsed.error);
  return parsed.data;
}

function parseEventValue(value: unknown): TaskLogEntry | undefined {
  const parsed = taskLogEntrySchema.safeParse(value);
  if (!parsed.success) return undefined;
  return parsed.data;
}

function validateEventQuery(query: TaskLogQuery | undefined): {
  afterSeq: number;
  limit: number;
} {
  const afterSeq = query?.afterSeq ?? 0;
  if (!Number.isInteger(afterSeq) || afterSeq < 0) {
    throw invalidArgument("Task log afterSeq must be a non-negative integer.");
  }

  const limit = query?.limit ?? DEFAULT_TASK_LOG_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TASK_LOG_LIMIT) {
    throw invalidArgument(`Task log limit must be between 1 and ${MAX_TASK_LOG_LIMIT}.`);
  }

  return { afterSeq, limit };
}

function sortedMetas(metas: Iterable<TaskMeta>): TaskMeta[] {
  return [...metas].sort(
    (left, right) =>
      right.createdAt.localeCompare(left.createdAt) || right.taskId.localeCompare(left.taskId),
  );
}

function isActiveStatus(status: TaskStatus): boolean {
  return ACTIVE_STATUS_SET.has(status);
}

function recoveredMeta(meta: TaskMeta, timestamp: string): TaskMeta {
  const startedMs = meta.startedAt === undefined ? Number.NaN : Date.parse(meta.startedAt);
  const finishedMs = Date.parse(timestamp);
  const durationMs =
    Number.isFinite(startedMs) && Number.isFinite(finishedMs) && finishedMs >= startedMs
      ? finishedMs - startedMs
      : undefined;

  return {
    ...meta,
    status: "interrupted",
    finishedAt: timestamp,
    error: { code: "TASK_INTERRUPTED", message: TASK_RECOVERY_MESSAGE },
    ...(durationMs === undefined ? {} : { durationMs }),
  };
}

function prepareEvent(entry: TaskLogEntry, maxEventBytes: number): TaskLogEntry {
  const candidate: TaskLogEntry = {
    ...entry,
    ...(entry.text === undefined
      ? {}
      : { text: capUtf8(entry.text, Math.min(maxEventBytes, MAX_TASK_LOG_TEXT_BYTES)) }),
  };
  const parsed = taskLogEntrySchema.safeParse(candidate);
  if (!parsed.success) throw invalidArgument("Task log entry is invalid.");
  return parsed.data;
}

/**
 * File-backed task store.
 *
 * Every task lives in its own `<dataDir>/tasks/<taskId>` directory. Metadata is
 * written with a same-directory temporary file, fsync and rename (0600 best
 * effort); events are appended one JSON object per line. Task ids are validated
 * before any path is built and symlinked task directories or record files are
 * rejected.
 *
 * Retention: this slice deliberately does not delete task directories. Callers
 * that need pruning must add an explicit, non-recursive policy later.
 */
export class FileTaskStore implements TaskStore {
  readonly directory: string;
  private readonly logger?: Logger;
  private readonly now: () => Date;
  private readonly maxEventBytes: number;

  constructor(options: FileTaskStoreOptions) {
    if (options.dataDir.trim().length === 0) {
      throw invalidArgument("Task data directory must not be empty.");
    }

    this.directory = join(options.dataDir, "tasks");
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
    this.maxEventBytes = Math.max(
      1,
      Math.min(options.maxEventBytes ?? MAX_TASK_LOG_TEXT_BYTES, MAX_TASK_LOG_TEXT_BYTES),
    );
  }

  initialize(): void {
    this.ensureRoot();
  }

  recover(): TaskRecoveryEntry[] {
    const timestamp = this.now().toISOString();
    const entries: TaskRecoveryEntry[] = [];

    for (const meta of this.list()) {
      if (!isActiveStatus(meta.status)) {
        entries.push({ task: meta, interrupted: false });
        continue;
      }

      const recovered = recoveredMeta(meta, timestamp);
      this.update(recovered);
      this.appendEvent(meta.taskId, {
        sequence: this.lastSequence(meta.taskId) + 1,
        timestamp,
        type: "lifecycle",
        text: TASK_RECOVERY_TEXT,
      });
      entries.push({ task: recovered, interrupted: true });
    }

    return entries;
  }

  create(meta: TaskMeta): void {
    const parsed = parseMeta(meta);
    this.ensureRoot();

    if (this.existingTaskDirectory(parsed.taskId) !== undefined) throw conflict();

    const directory = this.taskDirectory(parsed.taskId);
    let createdDirectory = false;
    try {
      mkdirSync(directory, { mode: 0o700 });
      createdDirectory = true;
      this.assertTaskDirectory(directory);
      this.writeJsonAtomic(join(directory, "meta.json"), parsed);
    } catch (error) {
      if (createdDirectory) {
        // Best effort: remove only the empty directory this call just created.
        try {
          rmdirSync(directory);
        } catch {
          // Leave the directory for manual inspection; never delete recursively.
        }
      }
      throw error instanceof BridgeError ? error : storeFailure(error);
    }
  }

  update(meta: TaskMeta): void {
    const parsed = parseMeta(meta);
    const directory = this.requireTaskDirectory(parsed.taskId);
    this.writeJsonAtomic(join(directory, "meta.json"), parsed);
  }

  read(taskId: string): TaskMeta | undefined {
    const directory = this.existingTaskDirectory(validateTaskId(taskId));
    if (directory === undefined) return undefined;
    return this.readMetaFile(directory);
  }

  list(): TaskMeta[] {
    let entries: Dirent[];
    try {
      entries = readdirSync(this.directory, { withFileTypes: true });
    } catch (error) {
      if (isErrnoError(error, "ENOENT")) return [];
      throw storeFailure(error);
    }

    const metas: TaskMeta[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!TASK_ID_PATTERN.test(entry.name)) continue;

      try {
        const meta = this.read(entry.name);
        if (meta !== undefined) metas.push(meta);
      } catch (error) {
        if (error instanceof BridgeError && error.code === "TASK_STORE_CORRUPT") {
          this.logger?.warn("task record skipped", { reason: "unreadable" });
          continue;
        }
        throw error;
      }
    }

    return sortedMetas(metas);
  }

  appendEvent(taskId: string, entry: TaskLogEntry): void {
    const directory = this.requireTaskDirectory(validateTaskId(taskId));
    const prepared = prepareEvent(entry, this.maxEventBytes);
    const path = join(directory, "events.ndjson");
    this.assertRegularFileOrMissing(path);

    let descriptor: number | undefined;
    try {
      descriptor = openSync(path, "a", 0o600);
      writeFileSync(descriptor, `${JSON.stringify(prepared)}\n`, "utf8");
      fsyncSync(descriptor);
    } catch (error) {
      throw storeFailure(error);
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
    }
  }

  readEvents(taskId: string, query?: TaskLogQuery): TaskLogEntry[] {
    const { afterSeq, limit } = validateEventQuery(query);
    return this.readAllEvents(validateTaskId(taskId))
      .filter((entry) => entry.sequence > afterSeq)
      .slice(0, limit);
  }

  lastSequence(taskId: string): number {
    const entries = this.readAllEvents(validateTaskId(taskId));
    return entries.at(-1)?.sequence ?? 0;
  }

  writeResult(taskId: string, result: TaskResult): void {
    const directory = this.requireTaskDirectory(validateTaskId(taskId));
    const parsed = taskResultSchema.safeParse(result);
    if (!parsed.success) throw invalidArgument("Task result is invalid.");
    this.writeJsonAtomic(join(directory, "result.json"), parsed.data);
  }

  readResult(taskId: string): TaskResult | undefined {
    const directory = this.existingTaskDirectory(validateTaskId(taskId));
    if (directory === undefined) return undefined;

    const path = join(directory, "result.json");
    this.assertRegularFileOrMissing(path);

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
    return parseResultValue(value);
  }

  private readAllEvents(taskId: string): TaskLogEntry[] {
    const directory = this.existingTaskDirectory(taskId);
    if (directory === undefined) return [];

    const path = join(directory, "events.ndjson");
    this.assertRegularFileOrMissing(path);

    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if (isErrnoError(error, "ENOENT")) return [];
      throw storeFailure(error);
    }

    const entries: TaskLogEntry[] = [];
    for (const line of text.split("\n")) {
      if (line.trim().length === 0) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        this.logger?.warn("task event skipped", { reason: "unreadable" });
        continue;
      }
      const parsed = parseEventValue(value);
      if (parsed === undefined) {
        this.logger?.warn("task event skipped", { reason: "invalid" });
        continue;
      }
      entries.push(parsed);
    }

    return entries.sort((left, right) => left.sequence - right.sequence);
  }

  private readMetaFile(directory: string): TaskMeta | undefined {
    const path = join(directory, "meta.json");
    this.assertRegularFileOrMissing(path);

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
    return readMetaValue(value);
  }

  private ensureRoot(): void {
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const stat = lstatSync(this.directory);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw storeFailure();
    } catch (error) {
      throw error instanceof BridgeError ? error : storeFailure(error);
    }
  }

  private taskDirectory(taskId: string): string {
    return join(this.directory, validateTaskId(taskId));
  }

  private requireTaskDirectory(taskId: string): string {
    const directory = this.existingTaskDirectory(taskId);
    if (directory === undefined) throw notFound();
    return directory;
  }

  /** Returns undefined when the directory does not exist; rejects links/files. */
  private existingTaskDirectory(taskId: string): string | undefined {
    const directory = this.taskDirectory(taskId);
    try {
      this.assertTaskDirectory(directory);
    } catch (error) {
      if (error instanceof BridgeError && error.code === "TASK_NOT_FOUND") return undefined;
      throw error;
    }
    return directory;
  }

  private assertTaskDirectory(directory: string): void {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(directory);
    } catch (error) {
      if (isErrnoError(error, "ENOENT")) throw notFound();
      throw storeFailure(error);
    }

    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new BridgeError("Task directory is not safe.", { code: "TASK_STORE_ERROR" });
    }
  }

  private assertRegularFileOrMissing(path: string): void {
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new BridgeError("Task record is not a regular file.", {
          code: "TASK_STORE_ERROR",
        });
      }
    } catch (error) {
      if (isErrnoError(error, "ENOENT")) return;
      throw error instanceof BridgeError ? error : storeFailure(error);
    }
  }

  private writeJsonAtomic(path: string, value: unknown): void {
    const directory = dirname(path);
    const temporary = join(directory, `.${process.pid}-${randomBytes(8).toString("hex")}.tmp`);

    try {
      const descriptor = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, "utf8");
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
}

/**
 * In-memory fallback with the same contract as {@link FileTaskStore}. It is
 * used when TaskManager receives no store and by tests that do not need disk.
 */
export class InMemoryTaskStore implements TaskStore {
  private readonly now: () => Date;
  private readonly maxEventBytes: number;
  private readonly metas = new Map<string, TaskMeta>();
  private readonly events = new Map<string, TaskLogEntry[]>();
  private readonly results = new Map<string, TaskResult>();

  constructor(options: InMemoryTaskStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.maxEventBytes = Math.max(
      1,
      Math.min(options.maxEventBytes ?? MAX_TASK_LOG_TEXT_BYTES, MAX_TASK_LOG_TEXT_BYTES),
    );
  }

  initialize(): void {}

  recover(): TaskRecoveryEntry[] {
    const timestamp = this.now().toISOString();
    const entries: TaskRecoveryEntry[] = [];

    for (const meta of this.list()) {
      if (!isActiveStatus(meta.status)) {
        entries.push({ task: meta, interrupted: false });
        continue;
      }

      const recovered = recoveredMeta(meta, timestamp);
      this.metas.set(recovered.taskId, recovered);
      this.appendEvent(recovered.taskId, {
        sequence: this.lastSequence(recovered.taskId) + 1,
        timestamp,
        type: "lifecycle",
        text: TASK_RECOVERY_TEXT,
      });
      entries.push({ task: recovered, interrupted: true });
    }

    return entries;
  }

  create(meta: TaskMeta): void {
    const parsed = parseMeta(meta);
    if (this.metas.has(parsed.taskId)) throw conflict();
    this.metas.set(parsed.taskId, structuredClone(parsed));
  }

  update(meta: TaskMeta): void {
    const parsed = parseMeta(meta);
    if (!this.metas.has(parsed.taskId)) throw notFound();
    this.metas.set(parsed.taskId, structuredClone(parsed));
  }

  read(taskId: string): TaskMeta | undefined {
    const meta = this.metas.get(validateTaskId(taskId));
    return meta === undefined ? undefined : structuredClone(meta);
  }

  list(): TaskMeta[] {
    return sortedMetas(this.metas.values()).map((meta) => structuredClone(meta));
  }

  appendEvent(taskId: string, entry: TaskLogEntry): void {
    validateTaskId(taskId);
    if (!this.metas.has(taskId)) throw notFound();
    const prepared = prepareEvent(entry, this.maxEventBytes);
    const entries = this.events.get(taskId) ?? [];
    entries.push(structuredClone(prepared));
    this.events.set(taskId, entries);
  }

  readEvents(taskId: string, query?: TaskLogQuery): TaskLogEntry[] {
    const { afterSeq, limit } = validateEventQuery(query);
    validateTaskId(taskId);
    return (this.events.get(taskId) ?? [])
      .filter((entry) => entry.sequence > afterSeq)
      .slice(0, limit)
      .map((entry) => structuredClone(entry));
  }

  lastSequence(taskId: string): number {
    validateTaskId(taskId);
    return (this.events.get(taskId) ?? []).at(-1)?.sequence ?? 0;
  }

  writeResult(taskId: string, result: TaskResult): void {
    validateTaskId(taskId);
    if (!this.metas.has(taskId)) throw notFound();
    const parsed = taskResultSchema.safeParse(result);
    if (!parsed.success) throw invalidArgument("Task result is invalid.");
    this.results.set(taskId, structuredClone(parsed.data));
  }

  readResult(taskId: string): TaskResult | undefined {
    validateTaskId(taskId);
    const result = this.results.get(taskId);
    return result === undefined ? undefined : structuredClone(result);
  }
}

export function createTaskStore(options: FileTaskStoreOptions): FileTaskStore {
  return new FileTaskStore(options);
}
