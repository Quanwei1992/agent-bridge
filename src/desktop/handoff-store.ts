import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as z from "zod/v4";
import { BridgeError, isErrnoError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import {
  HANDOFF_ID_PATTERN,
  HANDOFF_TITLE_MAX_LENGTH,
  type HandoffRecord,
  type HandoffStore,
  NATIVE_MESSAGE_ID_PATTERN,
  NATIVE_SESSION_ID_PATTERN,
} from "./types.js";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

const handoffStepsSchema = z
  .object({
    sessionCreated: z.boolean(),
    queuedInputWritten: z.boolean(),
    draftWritten: z.boolean(),
    desktopNavigationRequested: z.boolean(),
    desktopOpened: z.boolean(),
  })
  .strict();

const handoffRecordSchema = z
  .object({
    handoffId: z.string().regex(HANDOFF_ID_PATTERN, "handoffId must match hof_<uuid>"),
    workspaceId: z.string().min(1).max(64),
    title: z.string().min(1).max(HANDOFF_TITLE_MAX_LENGTH),
    contentType: z.enum(["prompt", "plan"]),
    strategy: z.enum(["native_queue", "desktop_draft", "file", "manual"]),
    nativeSessionId: z
      .string()
      .regex(NATIVE_SESSION_ID_PATTERN, "nativeSessionId is invalid")
      .optional(),
    messageId: z.string().regex(NATIVE_MESSAGE_ID_PATTERN, "messageId is invalid").optional(),
    contentSha256: z.string().regex(SHA256_PATTERN, "contentSha256 must be 64 hex characters"),
    contentBytes: z.number().int().nonnegative(),
    idempotencyKeyHash: z
      .string()
      .regex(SHA256_PATTERN, "idempotencyKeyHash must be 64 hex characters")
      .optional(),
    titleSha256: z.string().regex(SHA256_PATTERN, "titleSha256 must be 64 hex characters"),
    status: z.enum(["completed", "partially_completed", "unsupported", "failed"]),
    steps: handoffStepsSchema,
    warnings: z.array(z.string().min(1).max(500)).max(20),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();

function invalid(message: string, cause?: unknown): BridgeError {
  return new BridgeError(message, {
    code: "HANDOFF_INVALID",
    ...(cause === undefined ? {} : { cause }),
  });
}

function storeFailure(cause?: unknown): BridgeError {
  return new BridgeError("Handoff store is unavailable.", {
    code: "HANDOFF_STORE_ERROR",
    ...(cause === undefined ? {} : { cause }),
  });
}

function corrupt(cause?: unknown): BridgeError {
  return new BridgeError("Handoff record could not be read.", {
    code: "HANDOFF_STORE_CORRUPT",
    ...(cause === undefined ? {} : { cause }),
  });
}

function validateId(id: string): string {
  if (!HANDOFF_ID_PATTERN.test(id)) throw invalid("Handoff id is invalid.");
  return id;
}

function ensureDirectory(path: string): void {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw storeFailure(error);
  }

  let info: Stats;
  try {
    info = lstatSync(path);
  } catch (error) {
    throw storeFailure(error);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw storeFailure();
  }
}

function parse(value: unknown): HandoffRecord {
  const parsed = handoffRecordSchema.safeParse(value);
  if (!parsed.success) throw corrupt(parsed.error);
  return parsed.data;
}

export interface FileHandoffStoreOptions {
  readonly dataDir: string;
  readonly logger?: Logger;
  readonly now?: () => Date;
}

/** File-backed handoff metadata; prompt/content text is deliberately absent. */
export class FileHandoffStore implements HandoffStore {
  private readonly directory: string;
  private readonly logger?: Logger;
  private readonly now: () => Date;

  constructor(options: FileHandoffStoreOptions) {
    if (options.dataDir.trim().length === 0) {
      throw invalid("Handoff data directory must not be empty.");
    }
    this.directory = join(options.dataDir, "handoffs");
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
    ensureDirectory(this.directory);
  }

  private pathFor(id: string): string {
    return join(this.directory, `${validateId(id)}.json`);
  }

  read(handoffId: string): HandoffRecord | undefined {
    const path = this.pathFor(handoffId);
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
    return parse(value);
  }

  write(record: HandoffRecord): void {
    const validated = parse(record);
    const path = this.pathFor(validated.handoffId);
    const temporaryPath = join(
      this.directory,
      `.handoff-${process.pid}-${Math.random().toString(16).slice(2)}.tmp`,
    );

    try {
      const descriptor = openSync(temporaryPath, "wx", 0o600);
      try {
        writeFileSync(descriptor, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      renameSync(temporaryPath, path);
    } catch (error) {
      try {
        unlinkSync(temporaryPath);
      } catch {
        // Best-effort cleanup only.
      }
      throw storeFailure(error);
    }
  }

  list(): HandoffRecord[] {
    let names: string[];
    try {
      names = readdirSync(this.directory).filter((name) => name.endsWith(".json"));
    } catch (error) {
      throw storeFailure(error);
    }

    const records: HandoffRecord[] = [];
    for (const name of names) {
      const id = name.slice(0, -5);
      if (!HANDOFF_ID_PATTERN.test(id)) continue;
      try {
        const record = this.read(id);
        if (record !== undefined) records.push(record);
      } catch (error) {
        this.logger?.warn("handoff record skipped", {
          handoffId: id,
          reason: error instanceof BridgeError ? error.code : "HANDOFF_STORE_CORRUPT",
        });
      }
    }

    return records.sort(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) ||
        left.handoffId.localeCompare(right.handoffId),
    );
  }

  nowIso(): string {
    return this.now().toISOString();
  }
}
