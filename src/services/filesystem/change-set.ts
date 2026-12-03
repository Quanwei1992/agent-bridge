import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import { createReadStream } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { SecurityConfig } from "../../config/schema.js";
import {
  type ResolvedWorkspace,
  resolveWorkspacePath,
  type WorkspaceManager,
} from "../../core/workspace/index.js";
import { BridgeError, isErrnoError } from "../../shared/errors.js";
import {
  type ChangeJournal,
  type ChangeJournalStep,
  changeSetDirectory,
  isChangeSetId,
  isSafeRelativePath,
  readChangeJournal,
  resolveWithin,
  writeChangeJournal,
} from "./change-journal.js";
import {
  type Change,
  type ChangeSetAppliedEntry,
  type ChangeSetApprovalDecision,
  type ChangeSetConflict,
  ChangeSetError,
  type ChangeSetInput,
  type ChangeSetOperation,
  type ChangeSetOptions,
  type ChangeSetPolicyOperation,
  type ChangeSetRecoveryResult,
  type ChangeSetResult,
} from "./change-set-types.js";
import type { FileService } from "./file-service.js";
import { countOccurrences, isBinaryBuffer, sha256 } from "./internal.js";
import type { FileStatResult } from "./types.js";

const MAX_CHANGESET_CHANGES = 50;
const MAX_PATCH_EDITS = 50;
const MAX_PATCH_TEXT_BYTES = 65_536;
const HASH_PATTERN = /^[a-fA-F0-9]{64}$/;
const BACKUP_DIRECTORY = "backups";

interface PreparedChange {
  readonly index: number;
  readonly change: Change;
  readonly type: ChangeSetOperation;
  readonly policyOperation: ChangeSetPolicyOperation;
  target: string;
  source?: string;
  destination?: string;
  /** Expected hash of the primary target (destination for copy/move). */
  targetExpectedHash?: string;
  /** Expected hash of a move source. */
  sourceExpectedHash?: string;
  /** Hash of the primary target before the change. */
  beforeHash?: string;
  /** Hash of a copy/move source. */
  sourceHash?: string;
  /** Expected hash of the primary target after the change. */
  afterHash?: string;
  bytes: number;
  changed: boolean;
  overwrite: boolean;
  hadOriginal: boolean;
  readonly decision: ChangeSetApprovalDecision;
  readonly conflicts: ChangeSetConflict[];
}

interface PreflightResult {
  readonly plans: PreparedChange[];
  readonly conflicts: ChangeSetConflict[];
  readonly approvalRequired: boolean;
}

interface ApplyOutcome {
  readonly status: "applied" | "unchanged";
  readonly sha256?: string;
  readonly bytesWritten?: number;
}

interface NormalizedInput {
  readonly workspaceId: string;
  readonly changes: Change[];
  readonly dryRun: boolean;
  readonly approvalId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalKey(value: string): string {
  const normalized = posix.normalize(value.replaceAll("\\", "/"));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function sameRelativePath(left: string, right: string): boolean {
  return canonicalKey(left) === canonicalKey(right);
}

function pathsOverlap(left: string, right: string): boolean {
  const a = canonicalKey(left);
  const b = canonicalKey(right);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function displayRelativePath(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return "";

  const slashed = trimmed.replaceAll("\\", "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed) || slashed.startsWith("~")) {
    return "";
  }

  const normalized = posix.normalize(slashed);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return "";
  return normalized;
}

function canonicalPathForHash(value: string): string {
  return posix.normalize(value.replaceAll("\\", "/"));
}

function stableStringify(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  return "null";
}

function canonicalChange(change: Change): unknown {
  switch (change.type) {
    case "write":
      return {
        type: change.type,
        path: canonicalPathForHash(change.path),
        content: change.content,
        ...(change.expectedHash === undefined ? {} : { expectedHash: change.expectedHash }),
      };
    case "patch":
      return {
        type: change.type,
        path: canonicalPathForHash(change.path),
        expectedHash: change.expectedHash,
        edits: change.edits.map((edit) => ({
          oldText: edit.oldText,
          newText: edit.newText,
          ...(edit.replaceAll === true ? { replaceAll: true } : {}),
        })),
      };
    case "copy":
      return {
        type: change.type,
        source: canonicalPathForHash(change.source),
        destination: canonicalPathForHash(change.destination),
        overwrite: change.overwrite === true,
        ...(change.expectedHash === undefined ? {} : { expectedHash: change.expectedHash }),
      };
    case "move":
      return {
        type: change.type,
        source: canonicalPathForHash(change.source),
        destination: canonicalPathForHash(change.destination),
        expectedHash: change.expectedHash,
        overwrite: change.overwrite === true,
        ...(change.destinationExpectedHash === undefined
          ? {}
          : { destinationExpectedHash: change.destinationExpectedHash }),
      };
    case "delete":
      return {
        type: change.type,
        path: canonicalPathForHash(change.path),
        expectedHash: change.expectedHash,
      };
  }
}

function paramsHashFor(workspaceId: string, changes: Change[]): string {
  const canonical = {
    version: 1,
    workspaceId,
    changes: changes.map(canonicalChange),
  };
  return sha256(Buffer.from(stableStringify(canonical), "utf8"));
}

function invalidChange(index: number, detail: string): ChangeSetError {
  return new ChangeSetError(`Invalid change at index ${index}: ${detail}`, "INVALID_CHANGE", {
    index,
  });
}

function normalizeHash(value: unknown, index: number): string {
  if (typeof value !== "string" || !HASH_PATTERN.test(value)) {
    throw new ChangeSetError(
      `Invalid SHA-256 hash at change index ${index}; expected 64 hexadecimal characters.`,
      "INVALID_HASH",
      { index },
    );
  }
  return value.toLowerCase();
}

function requiredPath(record: Record<string, unknown>, key: string, index: number): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw invalidChange(index, `${key} must be a non-empty string without NUL characters.`);
  }
  return value;
}

function requiredText(record: Record<string, unknown>, key: string, index: number): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw invalidChange(index, `${key} must be a string.`);
  }
  return value;
}

function optionalBoolean(
  record: Record<string, unknown>,
  key: string,
  index: number,
): boolean | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw invalidChange(index, `${key} must be a boolean.`);
  }
  return value;
}

/** Validates untrusted change input and returns a canonical typed value. */
function validateChangeShape(value: unknown, index: number): Change {
  if (!isRecord(value)) throw invalidChange(index, "change must be an object.");

  switch (value.type) {
    case "write": {
      const expectedHash = value.expectedHash;
      return {
        type: "write",
        path: requiredPath(value, "path", index),
        content: requiredText(value, "content", index),
        ...(expectedHash === undefined ? {} : { expectedHash: normalizeHash(expectedHash, index) }),
      };
    }
    case "patch": {
      const editsValue = value.edits;
      if (!Array.isArray(editsValue)) {
        throw invalidChange(index, "edits must be an array.");
      }
      const edits = editsValue.map((edit, editIndex) => {
        if (
          !isRecord(edit) ||
          typeof edit.oldText !== "string" ||
          edit.oldText.length === 0 ||
          typeof edit.newText !== "string"
        ) {
          throw new ChangeSetError(
            `Patch edit at index ${editIndex} must contain a non-empty oldText and a string newText.`,
            "INVALID_PATCH",
            { index: editIndex },
          );
        }
        const replaceAll = edit.replaceAll;
        if (replaceAll !== undefined && typeof replaceAll !== "boolean") {
          throw new ChangeSetError(
            `Patch edit at index ${editIndex} has an invalid replaceAll value.`,
            "INVALID_PATCH",
            { index: editIndex },
          );
        }
        return {
          oldText: edit.oldText,
          newText: edit.newText,
          ...(replaceAll === true ? { replaceAll: true } : {}),
        };
      });
      return {
        type: "patch",
        path: requiredPath(value, "path", index),
        expectedHash: normalizeHash(value.expectedHash, index),
        edits,
      };
    }
    case "copy": {
      const overwrite = optionalBoolean(value, "overwrite", index);
      const expectedHash = value.expectedHash;
      return {
        type: "copy",
        source: requiredPath(value, "source", index),
        destination: requiredPath(value, "destination", index),
        ...(overwrite === undefined ? {} : { overwrite }),
        ...(expectedHash === undefined ? {} : { expectedHash: normalizeHash(expectedHash, index) }),
      };
    }
    case "move": {
      const overwrite = optionalBoolean(value, "overwrite", index);
      const destinationExpectedHash = value.destinationExpectedHash;
      return {
        type: "move",
        source: requiredPath(value, "source", index),
        destination: requiredPath(value, "destination", index),
        expectedHash: normalizeHash(value.expectedHash, index),
        ...(overwrite === undefined ? {} : { overwrite }),
        ...(destinationExpectedHash === undefined
          ? {}
          : { destinationExpectedHash: normalizeHash(destinationExpectedHash, index) }),
      };
    }
    case "delete":
      return {
        type: "delete",
        path: requiredPath(value, "path", index),
        expectedHash: normalizeHash(value.expectedHash, index),
      };
    default:
      throw invalidChange(index, "type must be write, patch, copy, move, or delete.");
  }
}

function hashMismatch(currentHash?: string): ChangeSetError {
  return new ChangeSetError(
    "The file hash does not match the expected hash.",
    "HASH_MISMATCH",
    currentHash === undefined ? {} : { currentHash },
  );
}

function notAFile(): ChangeSetError {
  return new ChangeSetError("The path is not a regular file.", "NOT_A_FILE");
}

function tooLarge(): ChangeSetError {
  return new ChangeSetError("The file exceeds the configured maximum file size.", "FILE_TOO_LARGE");
}

function destinationExists(): ChangeSetError {
  return new ChangeSetError(
    "The destination already exists; set overwrite and provide its expected hash.",
    "DESTINATION_EXISTS",
  );
}

function samePath(): ChangeSetError {
  return new ChangeSetError("The source and destination must be different paths.", "SAME_PATH");
}

function safeErrorInfo(error: unknown, fallbackMessage: string): { code: string; message: string } {
  if (error instanceof BridgeError) {
    return { code: error.code, message: error.message };
  }
  return { code: "IO_ERROR", message: fallbackMessage };
}

function unitType(change: Change): ChangeSetOperation {
  return change.type;
}

function policyOperationFor(change: Change): ChangeSetPolicyOperation {
  return change.type === "patch" ? "write" : change.type;
}

function primaryTarget(change: Change): string {
  return change.type === "copy" || change.type === "move" ? change.destination : change.path;
}

function isContained(base: string, candidate: string): boolean {
  const rel = relative(resolve(base), resolve(candidate));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function unlinkIfExists(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!isErrnoError(error, "ENOENT")) throw error;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isErrnoError(error, "ENOENT") || isErrnoError(error, "ENOTDIR")) return false;
    throw error;
  }
}

/**
 * Applies bounded, explicitly described changes to one workspace.
 *
 * Each file operation is atomic (same-directory staging plus rename) but a
 * change set is not a database-level cross-file transaction: external
 * processes can modify files between preflight and apply, and rollback/journal
 * recovery are best effort. Failed sets are rolled back from per-step backups;
 * an unrecoverable rollback throws `ROLLBACK_FAILED` and leaves the journal for
 * `recoverPendingChangesets`.
 */
export class ChangeSetService {
  private readonly workspaceManager: WorkspaceManager;
  private readonly fileService: FileService;
  private readonly security: SecurityConfig;
  private readonly dataDir: string;
  private readonly policy: ChangeSetOptions["policy"];
  private readonly logger: ChangeSetOptions["logger"];
  private readonly now: () => number;
  private readonly failAfter: number | undefined;

  constructor(options: ChangeSetOptions) {
    this.workspaceManager = options.workspaceManager;
    this.fileService = options.fileService;
    this.security = options.security;
    this.dataDir = resolve(options.dataDir);
    this.policy = options.policy;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.failAfter = options.failAfter;
  }

  async apply(input: ChangeSetInput): Promise<ChangeSetResult> {
    const normalized = this.normalizeInput(input);
    const workspace = await this.workspaceManager.require(normalized.workspaceId);
    const paramsHash = paramsHashFor(normalized.workspaceId, normalized.changes);
    const transactionId = `cs_${randomUUID()}`;

    if (normalized.changes.length === 0) {
      return {
        transactionId,
        dryRun: normalized.dryRun,
        paramsHash,
        approvalRequired: false,
        wouldChange: false,
        applied: [],
        conflicts: [],
        truncated: false,
      };
    }

    const preflight = await this.preflight(workspace, normalized.changes);

    if (normalized.dryRun) {
      return {
        transactionId,
        dryRun: true,
        paramsHash,
        approvalRequired: preflight.approvalRequired,
        wouldChange:
          preflight.conflicts.length === 0 && preflight.plans.some((plan) => plan.changed),
        applied: preflight.plans.map((plan) => this.plannedEntry(plan)),
        conflicts: preflight.conflicts,
        truncated: false,
      };
    }

    if (preflight.conflicts.length > 0) {
      const denied = preflight.conflicts.some((conflict) => conflict.code === "POLICY_DENIED");
      throw new ChangeSetError(
        denied ? "The change set was denied by policy." : "The change set has conflicts.",
        denied ? "POLICY_DENIED" : "CHANGESET_CONFLICT",
        { conflicts: preflight.conflicts },
      );
    }

    if (preflight.approvalRequired && normalized.approvalId === undefined) {
      const approvalId = await this.policy.createApproval({
        workspaceId: normalized.workspaceId,
        operation: "fs.changeset",
        target: preflight.plans[0]?.target ?? ".",
        paramsHash,
        riskSummary: this.riskSummary(preflight.plans),
      });
      throw new ChangeSetError("The change set requires approval.", "APPROVAL_REQUIRED", {
        approvalId,
        paramsHash,
      });
    }

    if (preflight.approvalRequired && normalized.approvalId !== undefined) {
      await this.policy.consumeApproval(normalized.approvalId, paramsHash);
    }

    const txnDir = changeSetDirectory(this.dataDir, transactionId);
    const createdAt = this.now();
    const journal: ChangeJournal = {
      version: 1,
      txnId: transactionId,
      workspaceId: normalized.workspaceId,
      status: "applying",
      paramsHash,
      createdAt,
      updatedAt: createdAt,
      steps: preflight.plans.map((plan) => this.makeJournalStep(plan, createdAt)),
    };

    try {
      await writeChangeJournal(txnDir, journal);
    } catch (error) {
      throw new ChangeSetError(
        "The change-set journal could not be created.",
        "CHANGESET_FAILED",
        { transactionId },
        error,
      );
    }

    const applied: ChangeSetAppliedEntry[] = [];
    let appliedCount = 0;

    try {
      if (this.failAfter !== undefined && this.failAfter <= 0) {
        throw new ChangeSetError("Injected change-set failure.", "INJECTED_FAILURE", {
          transactionId,
        });
      }

      for (const [position, plan] of preflight.plans.entries()) {
        const step = journal.steps[position];
        if (step === undefined) {
          throw new ChangeSetError("The change-set journal is inconsistent.", "CHANGESET_FAILED", {
            transactionId,
          });
        }

        if (plan.type === "patch" && !plan.changed) {
          step.status = "skipped";
          step.updatedAt = this.now();
          await writeChangeJournal(txnDir, journal);
          applied.push({
            index: plan.index,
            type: plan.type,
            status: "unchanged",
            path: plan.target,
            ...(plan.afterHash === undefined ? {} : { sha256: plan.afterHash }),
          });
          continue;
        }

        this.prepareStepPaths(step, plan, transactionId);
        step.status = "applying";
        step.updatedAt = this.now();
        await writeChangeJournal(txnDir, journal);

        let outcome: ApplyOutcome;
        try {
          outcome = await this.executeChange(workspace, plan, step, txnDir);
        } catch (error) {
          step.status = "failed";
          step.updatedAt = this.now();
          try {
            await writeChangeJournal(txnDir, journal);
          } catch {
            // The in-memory state is still used for rollback.
          }
          applied.push(this.failedEntry(plan, error));
          throw error;
        }

        step.status = "applied";
        step.afterHash = outcome.sha256 ?? plan.afterHash;
        step.updatedAt = this.now();
        await writeChangeJournal(txnDir, journal);
        applied.push(this.appliedEntry(plan, outcome));
        appliedCount += 1;

        if (this.failAfter !== undefined && appliedCount >= this.failAfter) {
          throw new ChangeSetError("Injected change-set failure.", "INJECTED_FAILURE", {
            transactionId,
          });
        }
      }

      journal.status = "completed";
      journal.updatedAt = this.now();
      await writeChangeJournal(txnDir, journal);
      try {
        await this.cleanupTransaction(txnDir, journal, workspace);
      } catch {
        // The transaction is already committed; cleanup is best effort.
      }

      this.logger?.debug("changeset.completed", {
        transactionId,
        workspaceId: normalized.workspaceId,
        changes: preflight.plans.length,
      });

      return {
        transactionId,
        dryRun: false,
        paramsHash,
        approvalRequired: preflight.approvalRequired,
        wouldChange: preflight.plans.some((plan) => plan.changed),
        applied,
        conflicts: [],
        truncated: false,
      };
    } catch (error) {
      try {
        await this.rollbackJournal(workspace, txnDir, journal);
        journal.status = "rolled_back";
        journal.updatedAt = this.now();
        await writeChangeJournal(txnDir, journal);
        try {
          await this.cleanupTransaction(txnDir, journal, workspace);
        } catch {
          // Rollback succeeded; leftover cleanup is handled by recovery.
        }
      } catch (rollbackError) {
        journal.status = "failed";
        journal.updatedAt = this.now();
        try {
          await writeChangeJournal(txnDir, journal);
        } catch {
          // Leave the previous journal on disk for recovery.
        }
        this.logger?.warn("changeset.rollback_failed", {
          transactionId,
          workspaceId: normalized.workspaceId,
        });
        throw new ChangeSetError(
          "The change set failed and rollback did not complete; files may need recovery.",
          "ROLLBACK_FAILED",
          { transactionId, txnId: transactionId, applied },
          rollbackError,
        );
      }

      const reason = safeErrorInfo(error, "The change could not be applied.");
      this.logger?.warn("changeset.rolled_back", {
        transactionId,
        workspaceId: normalized.workspaceId,
        code: reason.code,
      });
      throw new ChangeSetError(
        `The change set failed and was rolled back: ${reason.message}`,
        "CHANGESET_FAILED",
        { transactionId, applied },
        error,
      );
    }
  }

  /**
   * Scans only `<dataDir>/changesets/<txnId>/journal.json`, never recursively
   * deleting user directories. Incomplete transactions are rolled back; completed
   * transactions have their backup/staging files removed.
   */
  async recoverPendingChangesets(): Promise<ChangeSetRecoveryResult> {
    const root = join(this.dataDir, "changesets");
    const recovered: string[] = [];
    const failed: Array<{ transactionId: string; message: string }> = [];
    const cleaned: string[] = [];

    let dirents: Dirent<string>[];
    try {
      dirents = await readdir(root, { withFileTypes: true, encoding: "utf8" });
    } catch (error) {
      if (isErrnoError(error, "ENOENT")) {
        return { recovered, failed, cleaned };
      }
      throw new ChangeSetError(
        "The change-set journal directory could not be read.",
        "CHANGESET_RECOVERY_FAILED",
      );
    }

    for (const dirent of dirents) {
      if (!dirent.isDirectory() || !isChangeSetId(dirent.name)) continue;
      const transactionId = dirent.name;
      const txnDir = join(root, transactionId);

      let journal: ChangeJournal;
      try {
        journal = await readChangeJournal(txnDir, transactionId);
      } catch (error) {
        failed.push({
          transactionId,
          message: safeErrorInfo(error, "The journal is invalid.").message,
        });
        continue;
      }

      if (journal.status === "completed" || journal.status === "rolled_back") {
        let workspace: ResolvedWorkspace | undefined;
        try {
          workspace = await this.workspaceManager.require(journal.workspaceId);
        } catch {
          workspace = undefined;
        }
        try {
          await this.cleanupTransaction(txnDir, journal, workspace);
          cleaned.push(transactionId);
        } catch (error) {
          failed.push({
            transactionId,
            message: safeErrorInfo(error, "Temporary files could not be cleaned.").message,
          });
        }
        continue;
      }

      try {
        const workspace = await this.workspaceManager.require(journal.workspaceId);
        await this.rollbackJournal(workspace, txnDir, journal);
        journal.status = "rolled_back";
        journal.updatedAt = this.now();
        await writeChangeJournal(txnDir, journal);
        try {
          await this.cleanupTransaction(txnDir, journal, workspace);
        } catch {
          // The rollback itself succeeded; a later recovery run can clean up.
        }
        recovered.push(transactionId);
      } catch (error) {
        try {
          journal.status = "failed";
          journal.updatedAt = this.now();
          await writeChangeJournal(txnDir, journal);
        } catch {
          // The files remain for manual recovery.
        }
        failed.push({
          transactionId,
          message: safeErrorInfo(error, "The transaction could not be recovered.").message,
        });
      }
    }

    this.logger?.info("changeset.recovery", {
      recovered: recovered.length,
      failed: failed.length,
      cleaned: cleaned.length,
    });

    return { recovered, failed, cleaned };
  }

  private normalizeInput(input: ChangeSetInput): NormalizedInput {
    if (!isRecord(input)) {
      throw new ChangeSetError("The change set input must be an object.", "INVALID_ARGUMENT");
    }

    const workspaceId = input.workspaceId;
    if (typeof workspaceId !== "string" || workspaceId.length === 0) {
      throw new ChangeSetError(
        "The change set workspaceId must be a non-empty string.",
        "INVALID_ARGUMENT",
      );
    }

    const changesValue = input.changes;
    if (!Array.isArray(changesValue)) {
      throw new ChangeSetError("The change set changes must be an array.", "INVALID_ARGUMENT");
    }

    const limit = this.maxChanges();
    if (changesValue.length > limit) {
      throw new ChangeSetError(
        `The change set contains more than ${limit} changes.`,
        "TOO_MANY_CHANGES",
        { limit },
      );
    }

    const dryRunValue = input.dryRun;
    if (dryRunValue !== undefined && typeof dryRunValue !== "boolean") {
      throw new ChangeSetError("dryRun must be a boolean.", "INVALID_ARGUMENT");
    }

    const approvalIdValue = input.approvalId;
    if (
      approvalIdValue !== undefined &&
      (typeof approvalIdValue !== "string" || approvalIdValue.length === 0)
    ) {
      throw new ChangeSetError("approvalId must be a non-empty string.", "INVALID_ARGUMENT");
    }

    return {
      workspaceId,
      changes: changesValue.map((change, index) => validateChangeShape(change, index)),
      dryRun: dryRunValue === true,
      ...(approvalIdValue === undefined ? {} : { approvalId: approvalIdValue }),
    };
  }

  private maxChanges(): number {
    const value = (this.security as SecurityConfig & { readonly maxBatchChanges?: number })
      .maxBatchChanges;
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) {
      return value;
    }
    return MAX_CHANGESET_CHANGES;
  }

  private async preflight(
    workspace: ResolvedWorkspace,
    changes: Change[],
  ): Promise<PreflightResult> {
    const plans: PreparedChange[] = [];

    for (const [index, change] of changes.entries()) {
      const policyOperation = policyOperationFor(change);
      const decision = await this.policy.decide(
        workspace.id,
        policyOperation,
        displayRelativePath(primaryTarget(change)),
      );

      const plan: PreparedChange = {
        index,
        change,
        type: unitType(change),
        policyOperation,
        target: displayRelativePath(primaryTarget(change)),
        bytes: 0,
        changed: false,
        overwrite:
          change.type === "copy" || change.type === "move" ? change.overwrite === true : false,
        hadOriginal: false,
        decision,
        conflicts: [],
      };

      if (decision === "deny") {
        plan.conflicts.push({
          index,
          code: "POLICY_DENIED",
          message: "The operation was denied by the configured policy.",
          path: plan.target,
        });
      } else {
        try {
          await this.prepareChange(workspace, plan);
        } catch (error) {
          const info = safeErrorInfo(error, "The change could not be validated.");
          plan.conflicts.push({
            index,
            code: info.code,
            message: info.message,
            path: plan.target,
          });
        }
      }

      plans.push(plan);
    }

    this.markPathConflicts(plans);

    const byteLimit = this.batchByteLimit();
    if (byteLimit !== undefined) {
      const totalBytes = plans.reduce(
        (total, plan) => total + (plan.type === "delete" ? 0 : plan.bytes),
        0,
      );
      if (totalBytes > byteLimit) {
        const first = plans[0];
        if (first !== undefined) {
          first.conflicts.push({
            index: first.index,
            code: "CHANGESET_TOO_LARGE",
            message: "The change set content exceeds the configured batch byte limit.",
            path: first.target,
          });
        }
      }
    }

    const conflicts = plans.flatMap((plan) => plan.conflicts);
    return {
      plans,
      conflicts,
      approvalRequired: plans.some((plan) => plan.decision === "approval"),
    };
  }

  private batchByteLimit(): number | undefined {
    const value = (this.security as SecurityConfig & { readonly maxBatchBytes?: number })
      .maxBatchBytes;
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) return value;
    return undefined;
  }

  private markPathConflicts(plans: PreparedChange[]): void {
    const touched = plans.map((plan) => this.touchedPaths(plan));

    for (let index = 0; index < plans.length; index += 1) {
      const current = plans[index];
      const currentPaths = touched[index];
      if (current === undefined || currentPaths === undefined) continue;

      for (let otherIndex = 0; otherIndex < index; otherIndex += 1) {
        const other = plans[otherIndex];
        const otherPaths = touched[otherIndex];
        if (other === undefined || otherPaths === undefined) continue;

        const conflict = currentPaths.some((left) =>
          otherPaths.some(
            (right) => (left.mutating || right.mutating) && pathsOverlap(left.path, right.path),
          ),
        );
        if (!conflict) continue;

        this.addPathConflict(current);
        this.addPathConflict(other);
      }
    }
  }

  private touchedPaths(plan: PreparedChange): Array<{ path: string; mutating: boolean }> {
    const paths: Array<{ path: string; mutating: boolean }> = [];
    if (plan.source !== undefined) {
      paths.push({ path: plan.source, mutating: plan.type === "move" });
    }
    if (plan.destination !== undefined) {
      paths.push({ path: plan.destination, mutating: true });
    }
    if (plan.type !== "copy" && plan.type !== "move" && plan.target.length > 0) {
      paths.push({ path: plan.target, mutating: true });
    }
    return paths;
  }

  private addPathConflict(plan: PreparedChange): void {
    if (plan.conflicts.some((conflict) => conflict.code === "CONFLICTING_TARGET")) return;
    plan.conflicts.push({
      index: plan.index,
      code: "CONFLICTING_TARGET",
      message: "This change touches a path used by another change in the set.",
      path: plan.target,
    });
  }

  private async prepareChange(workspace: ResolvedWorkspace, plan: PreparedChange): Promise<void> {
    switch (plan.change.type) {
      case "write":
        await this.prepareWrite(workspace, plan, plan.change);
        return;
      case "patch":
        await this.preparePatch(workspace, plan, plan.change);
        return;
      case "copy":
        await this.prepareCopy(workspace, plan, plan.change);
        return;
      case "move":
        await this.prepareMove(workspace, plan, plan.change);
        return;
      case "delete":
        await this.prepareDelete(workspace, plan, plan.change);
        return;
    }
  }

  private async prepareWrite(
    workspace: ResolvedWorkspace,
    plan: PreparedChange,
    change: Extract<Change, { type: "write" }>,
  ): Promise<void> {
    const resolved = await resolveWorkspacePath(workspace, this.security, change.path, {
      allowMissing: true,
    });
    plan.target = resolved.relative;
    plan.bytes = Buffer.byteLength(change.content, "utf8");
    if (plan.bytes > this.security.maxFileBytes) throw tooLarge();
    plan.afterHash = sha256(Buffer.from(change.content, "utf8"));

    const existing = await this.tryStat(workspace, resolved.relative);
    if (existing === undefined) {
      if (change.expectedHash !== undefined) throw hashMismatch(undefined);
      await this.requireParentDirectory(workspace, resolved.relative);
      plan.changed = true;
      return;
    }

    if (existing.type !== "file") throw notAFile();
    if (existing.size > this.security.maxFileBytes) throw tooLarge();
    if (change.expectedHash === undefined) {
      throw new ChangeSetError(
        "expectedHash is required when overwriting an existing file.",
        "HASH_REQUIRED",
      );
    }
    if (existing.sha256 === undefined) throw tooLarge();
    if (existing.sha256 !== change.expectedHash) throw hashMismatch(existing.sha256);

    plan.hadOriginal = true;
    plan.beforeHash = existing.sha256;
    plan.targetExpectedHash = change.expectedHash;
    plan.changed = existing.sha256 !== plan.afterHash;
  }

  private async preparePatch(
    workspace: ResolvedWorkspace,
    plan: PreparedChange,
    change: Extract<Change, { type: "patch" }>,
  ): Promise<void> {
    const resolved = await resolveWorkspacePath(workspace, this.security, change.path, {
      requireFile: true,
    });
    plan.target = resolved.relative;

    const existing = await this.tryStat(workspace, resolved.relative);
    if (existing === undefined) {
      throw new ChangeSetError("The patch target does not exist.", "NOT_FOUND");
    }
    if (existing.type !== "file") throw notAFile();
    if (existing.size > this.security.maxFileBytes) throw tooLarge();
    if (existing.sha256 === undefined) throw tooLarge();
    if (existing.sha256 !== change.expectedHash) throw hashMismatch(existing.sha256);
    if (change.edits.length === 0) {
      throw new ChangeSetError("edits must be a non-empty array.", "INVALID_PATCH");
    }
    if (change.edits.length > MAX_PATCH_EDITS) {
      throw new ChangeSetError(
        `edits must contain at most ${MAX_PATCH_EDITS} entries.`,
        "INVALID_PATCH",
      );
    }

    const buffer = await readFile(resolved.absolute);
    if (buffer.length > this.security.maxFileBytes) throw tooLarge();
    if (isBinaryBuffer(buffer)) {
      throw new ChangeSetError("Binary files cannot be patched as text.", "BINARY_FILE");
    }

    let content = buffer.toString("utf8");
    const original = content;

    for (const [editIndex, edit] of change.edits.entries()) {
      if (
        Buffer.byteLength(edit.oldText, "utf8") > MAX_PATCH_TEXT_BYTES ||
        Buffer.byteLength(edit.newText, "utf8") > MAX_PATCH_TEXT_BYTES
      ) {
        throw new ChangeSetError(
          `Each edit text must be at most ${MAX_PATCH_TEXT_BYTES} bytes.`,
          "INVALID_PATCH",
          { index: editIndex },
        );
      }

      const count = countOccurrences(content, edit.oldText);
      if (count === 0) {
        throw new ChangeSetError(
          `Patch edit at index ${editIndex} did not match any text.`,
          "PATCH_NOT_APPLIED",
          { index: editIndex },
        );
      }
      if (count > 1 && edit.replaceAll !== true) {
        throw new ChangeSetError(
          `Patch edit at index ${editIndex} matched ${count} locations; set replaceAll or add context.`,
          "PATCH_AMBIGUOUS",
          { index: editIndex, count },
        );
      }

      if (edit.replaceAll === true) {
        content = content.split(edit.oldText).join(edit.newText);
      } else {
        const at = content.indexOf(edit.oldText);
        content = `${content.slice(0, at)}${edit.newText}${content.slice(at + edit.oldText.length)}`;
      }
      if (Buffer.byteLength(content, "utf8") > this.security.maxFileBytes) throw tooLarge();
    }

    const next = Buffer.from(content, "utf8");
    if (next.length > this.security.maxFileBytes) throw tooLarge();

    plan.hadOriginal = true;
    plan.beforeHash = existing.sha256;
    plan.targetExpectedHash = change.expectedHash;
    plan.afterHash = sha256(next);
    plan.bytes = next.length;
    plan.changed = content !== original;
  }

  private async prepareCopy(
    workspace: ResolvedWorkspace,
    plan: PreparedChange,
    change: Extract<Change, { type: "copy" }>,
  ): Promise<void> {
    const source = await resolveWorkspacePath(workspace, this.security, change.source, {
      requireFile: true,
    });
    const destination = await resolveWorkspacePath(workspace, this.security, change.destination, {
      allowMissing: true,
    });

    plan.source = source.relative;
    plan.destination = destination.relative;
    plan.target = destination.relative;

    if (sameRelativePath(source.relative, destination.relative)) throw samePath();

    const sourceStat = await this.tryStat(workspace, source.relative);
    if (sourceStat === undefined) {
      throw new ChangeSetError("The copy source does not exist.", "NOT_FOUND");
    }
    if (sourceStat.type !== "file") throw notAFile();
    if (sourceStat.size > this.security.maxFileBytes) throw tooLarge();
    if (sourceStat.sha256 === undefined) throw tooLarge();

    plan.sourceHash = sourceStat.sha256;
    plan.afterHash = sourceStat.sha256;
    plan.bytes = sourceStat.size;

    const destinationStat = await this.tryStat(workspace, destination.relative);
    if (destinationStat === undefined) {
      if (change.expectedHash !== undefined) throw hashMismatch(undefined);
      await this.requireParentDirectory(workspace, destination.relative);
      plan.changed = true;
      return;
    }

    if (!plan.overwrite) throw destinationExists();
    if (destinationStat.type !== "file") throw notAFile();
    if (destinationStat.size > this.security.maxFileBytes) throw tooLarge();
    if (change.expectedHash === undefined) {
      throw new ChangeSetError(
        "expectedHash is required when overwriting the destination.",
        "HASH_REQUIRED",
      );
    }
    if (destinationStat.sha256 === undefined) throw tooLarge();
    if (destinationStat.sha256 !== change.expectedHash) {
      throw hashMismatch(destinationStat.sha256);
    }

    plan.hadOriginal = true;
    plan.beforeHash = destinationStat.sha256;
    plan.targetExpectedHash = change.expectedHash;
    plan.changed = destinationStat.sha256 !== sourceStat.sha256;
  }

  private async prepareMove(
    workspace: ResolvedWorkspace,
    plan: PreparedChange,
    change: Extract<Change, { type: "move" }>,
  ): Promise<void> {
    const source = await resolveWorkspacePath(workspace, this.security, change.source, {
      requireFile: true,
    });
    const destination = await resolveWorkspacePath(workspace, this.security, change.destination, {
      allowMissing: true,
    });

    plan.source = source.relative;
    plan.destination = destination.relative;
    plan.target = destination.relative;

    if (sameRelativePath(source.relative, destination.relative)) throw samePath();

    const sourceStat = await this.tryStat(workspace, source.relative);
    if (sourceStat === undefined) {
      throw new ChangeSetError("The move source does not exist.", "NOT_FOUND");
    }
    if (sourceStat.type !== "file") throw notAFile();
    if (sourceStat.size > this.security.maxFileBytes) throw tooLarge();
    if (sourceStat.sha256 === undefined) throw tooLarge();
    if (sourceStat.sha256 !== change.expectedHash) throw hashMismatch(sourceStat.sha256);

    plan.sourceHash = sourceStat.sha256;
    plan.sourceExpectedHash = change.expectedHash;
    plan.afterHash = sourceStat.sha256;
    plan.bytes = sourceStat.size;
    plan.changed = true;

    const destinationStat = await this.tryStat(workspace, destination.relative);
    if (destinationStat === undefined) {
      if (change.destinationExpectedHash !== undefined) throw hashMismatch(undefined);
      await this.requireParentDirectory(workspace, destination.relative);
      return;
    }

    if (!plan.overwrite) throw destinationExists();
    if (destinationStat.type !== "file") throw notAFile();
    if (destinationStat.size > this.security.maxFileBytes) throw tooLarge();
    if (change.destinationExpectedHash === undefined) {
      throw new ChangeSetError(
        "destinationExpectedHash is required when overwriting the move destination.",
        "HASH_REQUIRED",
      );
    }
    if (destinationStat.sha256 === undefined) throw tooLarge();
    if (destinationStat.sha256 !== change.destinationExpectedHash) {
      throw hashMismatch(destinationStat.sha256);
    }

    plan.hadOriginal = true;
    plan.beforeHash = destinationStat.sha256;
    plan.targetExpectedHash = change.destinationExpectedHash;
  }

  private async prepareDelete(
    workspace: ResolvedWorkspace,
    plan: PreparedChange,
    change: Extract<Change, { type: "delete" }>,
  ): Promise<void> {
    const resolved = await resolveWorkspacePath(workspace, this.security, change.path, {
      requireFile: true,
    });
    plan.target = resolved.relative;

    const existing = await this.tryStat(workspace, resolved.relative);
    if (existing === undefined) {
      throw new ChangeSetError("The delete target does not exist.", "NOT_FOUND");
    }
    if (existing.type !== "file") throw notAFile();

    const currentHash = existing.sha256 ?? (await this.hashAbsolute(resolved.absolute));
    if (currentHash !== change.expectedHash) throw hashMismatch(currentHash);

    plan.hadOriginal = true;
    plan.beforeHash = currentHash;
    plan.targetExpectedHash = change.expectedHash;
    plan.bytes = existing.size;
    plan.changed = true;
  }

  private async tryStat(
    workspace: ResolvedWorkspace,
    relativePath: string,
  ): Promise<FileStatResult | undefined> {
    try {
      return await this.fileService.stat(workspace.id, {
        path: relativePath,
        includeHash: true,
      });
    } catch (error) {
      if (error instanceof BridgeError && error.code === "NOT_FOUND") return undefined;
      throw error;
    }
  }

  private async requireParentDirectory(
    workspace: ResolvedWorkspace,
    relativePath: string,
  ): Promise<void> {
    const parent = posix.dirname(relativePath);
    if (parent === ".") return;
    await resolveWorkspacePath(workspace, this.security, parent, {
      requireDirectory: true,
    });
  }

  private makeJournalStep(plan: PreparedChange, timestamp: number): ChangeJournalStep {
    return {
      index: plan.index,
      type: plan.type,
      status: "pending",
      path: plan.target,
      ...(plan.source === undefined ? {} : { sourcePath: plan.source }),
      ...(plan.destination === undefined ? {} : { destinationPath: plan.destination }),
      ...(plan.beforeHash === undefined ? {} : { beforeHash: plan.beforeHash }),
      ...(plan.sourceHash === undefined ? {} : { sourceHash: plan.sourceHash }),
      ...(plan.afterHash === undefined ? {} : { afterHash: plan.afterHash }),
      hadOriginal: plan.hadOriginal,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  private prepareStepPaths(
    step: ChangeJournalStep,
    plan: PreparedChange,
    transactionId: string,
  ): void {
    if (plan.type === "write" || plan.type === "patch") {
      if (plan.hadOriginal) {
        step.backupPath = `${BACKUP_DIRECTORY}/${plan.index}-target`;
      }
      return;
    }

    if (plan.type === "copy") {
      if (plan.hadOriginal) {
        step.backupPath = `${BACKUP_DIRECTORY}/${plan.index}-destination`;
      }
      step.temporaryPath = this.temporaryRelativePath(plan.target, transactionId, plan.index);
      return;
    }

    if (plan.type === "move") {
      step.backupPath = `${BACKUP_DIRECTORY}/${plan.index}-source`;
      if (plan.hadOriginal) {
        step.destinationBackupPath = `${BACKUP_DIRECTORY}/${plan.index}-destination`;
      }
      step.temporaryPath = this.temporaryRelativePath(plan.target, transactionId, plan.index);
      return;
    }

    step.trashPath = `trash/${transactionId}/${plan.target}`;
  }

  private temporaryRelativePath(
    destinationRelative: string,
    transactionId: string,
    index: number,
  ): string {
    const name = `.agent-bridge-cs-${transactionId}-${index}-${randomBytes(6).toString("hex")}.tmp`;
    const parent = posix.dirname(destinationRelative);
    return parent === "." ? name : `${parent}/${name}`;
  }

  private async executeChange(
    workspace: ResolvedWorkspace,
    plan: PreparedChange,
    step: ChangeJournalStep,
    txnDir: string,
  ): Promise<ApplyOutcome> {
    switch (plan.change.type) {
      case "write":
        return this.applyWrite(workspace, plan, plan.change, step, txnDir);
      case "patch":
        return this.applyPatch(workspace, plan, plan.change, step, txnDir);
      case "copy":
        return this.applyCopy(workspace, plan, plan.change, step, txnDir);
      case "move":
        return this.applyMove(workspace, plan, plan.change, step, txnDir);
      case "delete":
        return this.applyDelete(workspace, plan, plan.change, step);
    }
  }

  private async applyWrite(
    workspace: ResolvedWorkspace,
    plan: PreparedChange,
    change: Extract<Change, { type: "write" }>,
    step: ChangeJournalStep,
    txnDir: string,
  ): Promise<ApplyOutcome> {
    const resolved = await resolveWorkspacePath(workspace, this.security, plan.target, {
      allowMissing: true,
    });
    const info = await this.lstatOptional(resolved.absolute);

    if (info !== undefined) {
      if (!info.isFile()) throw notAFile();
      if (info.size > this.security.maxFileBytes) throw tooLarge();
      const bytes = await readFile(resolved.absolute);
      if (bytes.length > this.security.maxFileBytes) throw tooLarge();
      const currentHash = sha256(bytes);
      if (!plan.hadOriginal) throw hashMismatch(currentHash);
      if (plan.beforeHash !== undefined && currentHash !== plan.beforeHash) {
        throw hashMismatch(currentHash);
      }
      if (step.backupPath === undefined) {
        throw new ChangeSetError("The write backup path is missing.", "CHANGESET_FAILED");
      }
      await this.writeBackup(txnDir, step.backupPath, bytes);
    } else if (plan.hadOriginal) {
      throw hashMismatch(undefined);
    }

    const result = await this.fileService.write(workspace.id, {
      path: plan.target,
      content: change.content,
      ...(plan.targetExpectedHash === undefined ? {} : { expectedHash: plan.targetExpectedHash }),
      skipApprovalCheck: true,
    });

    return { status: "applied", sha256: result.sha256, bytesWritten: result.bytesWritten };
  }

  private async applyPatch(
    workspace: ResolvedWorkspace,
    plan: PreparedChange,
    change: Extract<Change, { type: "patch" }>,
    step: ChangeJournalStep,
    txnDir: string,
  ): Promise<ApplyOutcome> {
    const resolved = await resolveWorkspacePath(workspace, this.security, plan.target, {
      requireFile: true,
    });
    const info = await lstat(resolved.absolute);
    if (!info.isFile()) throw notAFile();
    if (info.size > this.security.maxFileBytes) throw tooLarge();

    const bytes = await readFile(resolved.absolute);
    if (bytes.length > this.security.maxFileBytes) throw tooLarge();
    const currentHash = sha256(bytes);
    if (plan.beforeHash !== undefined && currentHash !== plan.beforeHash) {
      throw hashMismatch(currentHash);
    }
    if (step.backupPath === undefined) {
      throw new ChangeSetError("The patch backup path is missing.", "CHANGESET_FAILED");
    }
    await this.writeBackup(txnDir, step.backupPath, bytes);

    if (plan.targetExpectedHash === undefined) {
      throw new ChangeSetError("The patch expected hash is missing.", "CHANGESET_FAILED");
    }

    const result = await this.fileService.patch(workspace.id, {
      path: plan.target,
      expectedHash: plan.targetExpectedHash,
      edits: change.edits,
      skipApprovalCheck: true,
    });

    return {
      status: result.changed ? "applied" : "unchanged",
      sha256: result.sha256,
      bytesWritten: result.bytesWritten,
    };
  }

  private async applyCopy(
    workspace: ResolvedWorkspace,
    plan: PreparedChange,
    change: Extract<Change, { type: "copy" }>,
    step: ChangeJournalStep,
    txnDir: string,
  ): Promise<ApplyOutcome> {
    const source = await resolveWorkspacePath(workspace, this.security, change.source, {
      requireFile: true,
    });
    const sourceInfo = await lstat(source.absolute);
    if (!sourceInfo.isFile()) throw notAFile();
    if (sourceInfo.size > this.security.maxFileBytes) throw tooLarge();

    const bytes = await readFile(source.absolute);
    if (bytes.length > this.security.maxFileBytes) throw tooLarge();
    const currentHash = sha256(bytes);
    if (plan.sourceHash !== undefined && currentHash !== plan.sourceHash) {
      throw hashMismatch(currentHash);
    }

    const destinationCheck = await this.revalidateDestination(
      workspace,
      change.destination,
      plan.overwrite,
      plan.targetExpectedHash,
      plan.hadOriginal,
    );
    if (destinationCheck.existed) {
      if (step.backupPath === undefined) {
        throw new ChangeSetError("The copy backup path is missing.", "CHANGESET_FAILED");
      }
      await this.writeBackup(txnDir, step.backupPath, destinationCheck.bytes);
    }

    if (step.temporaryPath === undefined) {
      throw new ChangeSetError("The copy staging path is missing.", "CHANGESET_FAILED");
    }

    const temporary = await resolveWorkspacePath(workspace, this.security, step.temporaryPath, {
      allowMissing: true,
    });
    await this.requireParentDirectory(workspace, change.destination);

    try {
      await this.writeDurableFile(temporary.absolute, bytes, sourceInfo.mode & 0o777);
      const rechecked = await this.revalidateDestination(
        workspace,
        change.destination,
        plan.overwrite,
        plan.targetExpectedHash,
        plan.hadOriginal,
      );
      await rename(temporary.absolute, rechecked.absolute);
    } catch (error) {
      await unlinkIfExists(temporary.absolute).catch(() => undefined);
      throw error;
    }

    return {
      status: "applied",
      sha256: currentHash,
      bytesWritten: bytes.length,
    };
  }

  private async applyMove(
    workspace: ResolvedWorkspace,
    plan: PreparedChange,
    change: Extract<Change, { type: "move" }>,
    step: ChangeJournalStep,
    txnDir: string,
  ): Promise<ApplyOutcome> {
    const source = await resolveWorkspacePath(workspace, this.security, change.source, {
      requireFile: true,
    });
    const sourceInfo = await lstat(source.absolute);
    if (!sourceInfo.isFile()) throw notAFile();
    if (sourceInfo.size > this.security.maxFileBytes) throw tooLarge();

    const bytes = await readFile(source.absolute);
    if (bytes.length > this.security.maxFileBytes) throw tooLarge();
    const currentHash = sha256(bytes);
    if (plan.sourceExpectedHash === undefined || currentHash !== plan.sourceExpectedHash) {
      throw hashMismatch(currentHash);
    }

    const destinationCheck = await this.revalidateDestination(
      workspace,
      change.destination,
      plan.overwrite,
      plan.targetExpectedHash,
      plan.hadOriginal,
    );

    if (step.backupPath === undefined) {
      throw new ChangeSetError("The move source backup path is missing.", "CHANGESET_FAILED");
    }
    await this.writeBackup(txnDir, step.backupPath, bytes);

    if (destinationCheck.existed) {
      if (step.destinationBackupPath === undefined) {
        throw new ChangeSetError(
          "The move destination backup path is missing.",
          "CHANGESET_FAILED",
        );
      }
      await this.writeBackup(txnDir, step.destinationBackupPath, destinationCheck.bytes);
    }

    try {
      await rename(source.absolute, destinationCheck.absolute);
    } catch (error) {
      if (!isErrnoError(error, "EXDEV")) throw error;
      if (step.temporaryPath === undefined) {
        throw new ChangeSetError("The move staging path is missing.", "CHANGESET_FAILED");
      }

      const temporary = await resolveWorkspacePath(workspace, this.security, step.temporaryPath, {
        allowMissing: true,
      });
      await this.requireParentDirectory(workspace, change.destination);

      try {
        await this.writeDurableFile(temporary.absolute, bytes, sourceInfo.mode & 0o777);
        const rechecked = await this.revalidateDestination(
          workspace,
          change.destination,
          plan.overwrite,
          plan.targetExpectedHash,
          plan.hadOriginal,
        );
        await rename(temporary.absolute, rechecked.absolute);
        await unlink(source.absolute);
      } catch (copyError) {
        await unlinkIfExists(temporary.absolute).catch(() => undefined);
        throw copyError;
      }
    }

    return {
      status: "applied",
      sha256: currentHash,
      bytesWritten: bytes.length,
    };
  }

  private async applyDelete(
    workspace: ResolvedWorkspace,
    plan: PreparedChange,
    _change: Extract<Change, { type: "delete" }>,
    step: ChangeJournalStep,
  ): Promise<ApplyOutcome> {
    const resolved = await resolveWorkspacePath(workspace, this.security, plan.target, {
      requireFile: true,
    });
    const info = await lstat(resolved.absolute);
    if (!info.isFile()) throw notAFile();

    const currentHash = await this.hashAbsolute(resolved.absolute);
    if (plan.targetExpectedHash === undefined || currentHash !== plan.targetExpectedHash) {
      throw hashMismatch(currentHash);
    }

    if (step.trashPath === undefined) {
      throw new ChangeSetError("The delete trash path is missing.", "CHANGESET_FAILED");
    }

    const trash = this.resolveDataPath(step.trashPath);
    await mkdir(dirname(trash), { recursive: true, mode: 0o700 });

    try {
      await rename(resolved.absolute, trash);
    } catch (error) {
      if (!isErrnoError(error, "EXDEV")) throw error;
      await copyFile(resolved.absolute, trash);
      await unlink(resolved.absolute);
    }

    try {
      await chmod(trash, 0o600);
    } catch {
      // Trash permissions are best effort (notably on Windows).
    }

    return { status: "applied" };
  }

  private async revalidateDestination(
    workspace: ResolvedWorkspace,
    destination: string,
    overwrite: boolean,
    expectedHash: string | undefined,
    hadOriginal: boolean,
  ): Promise<{ absolute: string; existed: boolean; bytes: Buffer }> {
    const resolved = await resolveWorkspacePath(workspace, this.security, destination, {
      allowMissing: true,
    });
    const info = await this.lstatOptional(resolved.absolute);

    if (info === undefined) {
      if (hadOriginal) throw hashMismatch(undefined);
      if (expectedHash !== undefined) throw hashMismatch(undefined);
      await this.requireParentDirectory(workspace, resolved.relative);
      return { absolute: resolved.absolute, existed: false, bytes: Buffer.alloc(0) };
    }

    if (!info.isFile()) throw notAFile();
    if (!overwrite) throw destinationExists();
    if (info.size > this.security.maxFileBytes) throw tooLarge();

    const bytes = await readFile(resolved.absolute);
    if (bytes.length > this.security.maxFileBytes) throw tooLarge();
    const currentHash = sha256(bytes);
    if (expectedHash === undefined) {
      throw new ChangeSetError(
        "expectedHash is required when overwriting the destination.",
        "HASH_REQUIRED",
      );
    }
    if (currentHash !== expectedHash) throw hashMismatch(currentHash);
    if (!hadOriginal) throw hashMismatch(currentHash);

    return { absolute: resolved.absolute, existed: true, bytes };
  }

  private async rollbackJournal(
    workspace: ResolvedWorkspace,
    txnDir: string,
    journal: ChangeJournal,
  ): Promise<void> {
    const failures: string[] = [];

    for (let position = journal.steps.length - 1; position >= 0; position -= 1) {
      const step = journal.steps[position];
      if (step === undefined) continue;
      if (step.status !== "applying" && step.status !== "applied" && step.status !== "failed") {
        continue;
      }

      try {
        await this.rollbackStep(workspace, txnDir, journal.txnId, step);
        step.status = "rolled_back";
      } catch (error) {
        step.status = "failed";
        failures.push(safeErrorInfo(error, "A rollback step failed.").message);
      }

      step.updatedAt = this.now();
      try {
        await writeChangeJournal(txnDir, journal);
      } catch {
        failures.push("The journal could not be updated during rollback.");
      }
    }

    if (failures.length > 0) {
      throw new ChangeSetError("Rollback did not complete.", "ROLLBACK_FAILED", {
        transactionId: journal.txnId,
      });
    }
  }

  private async rollbackStep(
    workspace: ResolvedWorkspace,
    txnDir: string,
    transactionId: string,
    step: ChangeJournalStep,
  ): Promise<void> {
    switch (step.type) {
      case "write":
      case "patch":
        await this.rollbackTarget(workspace, txnDir, transactionId, step);
        return;
      case "copy":
        await this.rollbackCopy(workspace, txnDir, transactionId, step);
        return;
      case "move":
        await this.rollbackMove(workspace, txnDir, transactionId, step);
        return;
      case "delete":
        await this.rollbackDelete(workspace, txnDir, transactionId, step);
        return;
    }
  }

  private async rollbackTarget(
    workspace: ResolvedWorkspace,
    txnDir: string,
    transactionId: string,
    step: ChangeJournalStep,
  ): Promise<void> {
    const backup = await this.readBackupIfPresent(txnDir, step.backupPath);
    if (backup !== undefined) {
      await this.restoreWorkspaceBytes(workspace, transactionId, step.path, backup);
      return;
    }

    if (step.hadOriginal) {
      // The backup is written before the file is modified. If it is absent the
      // step cannot have committed, so an applying/failed step needs no undo.
      if (step.status === "applying" || step.status === "failed") return;
      throw new ChangeSetError("The original content backup is missing.", "ROLLBACK_FAILED", {
        transactionId,
      });
    }

    await this.removeCreatedFile(workspace, transactionId, step.path, step.afterHash);
  }

  private async rollbackCopy(
    workspace: ResolvedWorkspace,
    txnDir: string,
    transactionId: string,
    step: ChangeJournalStep,
  ): Promise<void> {
    const backup = await this.readBackupIfPresent(txnDir, step.backupPath);
    if (backup !== undefined) {
      await this.restoreWorkspaceBytes(workspace, transactionId, step.path, backup);
      return;
    }

    if (step.hadOriginal) {
      if (step.status === "applying" || step.status === "failed") return;
      throw new ChangeSetError("The destination backup is missing.", "ROLLBACK_FAILED", {
        transactionId,
      });
    }

    await this.removeCreatedFile(workspace, transactionId, step.path, step.afterHash);
  }

  private async rollbackMove(
    workspace: ResolvedWorkspace,
    txnDir: string,
    transactionId: string,
    step: ChangeJournalStep,
  ): Promise<void> {
    const sourceBackup = await this.readBackupIfPresent(txnDir, step.backupPath);
    if (sourceBackup === undefined) {
      if (step.status === "applying" || step.status === "failed") return;
      throw new ChangeSetError("The move source backup is missing.", "ROLLBACK_FAILED", {
        transactionId,
      });
    }

    if (step.hadOriginal) {
      const destinationBackup = await this.readBackupIfPresent(txnDir, step.destinationBackupPath);
      if (destinationBackup === undefined) {
        // The destination backup is created before the rename; without it the
        // move cannot have committed for an applying/failed step.
        if (step.status === "applying" || step.status === "failed") {
          if (step.sourcePath === undefined) {
            throw new ChangeSetError("The move source path is missing.", "ROLLBACK_FAILED", {
              transactionId,
            });
          }
          await this.restoreWorkspaceBytes(workspace, transactionId, step.sourcePath, sourceBackup);
          return;
        }
        throw new ChangeSetError("The move destination backup is missing.", "ROLLBACK_FAILED", {
          transactionId,
        });
      }
      await this.restoreWorkspaceBytes(workspace, transactionId, step.path, destinationBackup);
    } else {
      await this.removeCreatedFile(workspace, transactionId, step.path, step.afterHash);
    }

    if (step.sourcePath === undefined) {
      throw new ChangeSetError("The move source path is missing.", "ROLLBACK_FAILED", {
        transactionId,
      });
    }
    await this.restoreWorkspaceBytes(workspace, transactionId, step.sourcePath, sourceBackup);
  }

  private async rollbackDelete(
    workspace: ResolvedWorkspace,
    _txnDir: string,
    transactionId: string,
    step: ChangeJournalStep,
  ): Promise<void> {
    if (step.trashPath === undefined) {
      throw new ChangeSetError("The delete trash path is missing.", "ROLLBACK_FAILED", {
        transactionId,
      });
    }

    const trash = this.resolveDataPath(step.trashPath);
    if (!(await pathExists(trash))) {
      if (step.status === "applying") return;

      const currentHash = await this.workspaceFileHash(workspace, step.path);
      if (step.beforeHash !== undefined && currentHash === step.beforeHash) return;

      throw new ChangeSetError("The deleted file is missing from trash.", "ROLLBACK_FAILED", {
        transactionId,
      });
    }

    const target = await resolveWorkspacePath(workspace, this.security, step.path, {
      allowMissing: true,
    });
    if (await pathExists(target.absolute)) {
      const currentHash = await this.hashAbsolute(target.absolute);
      if (step.beforeHash !== undefined && currentHash === step.beforeHash) {
        await unlinkIfExists(trash);
        return;
      }
      throw new ChangeSetError(
        "The delete target was replaced by another file.",
        "ROLLBACK_FAILED",
        { transactionId },
      );
    }

    await this.requireParentDirectory(workspace, step.path);

    try {
      await rename(trash, target.absolute);
    } catch (error) {
      if (!isErrnoError(error, "EXDEV")) throw error;
      await copyFile(trash, target.absolute);
      await unlink(trash);
    }
  }

  private async readBackupIfPresent(
    txnDir: string,
    backupPath: string | undefined,
  ): Promise<Buffer | undefined> {
    if (backupPath === undefined) return undefined;
    const absolute = resolveWithin(txnDir, backupPath);
    if (!(await pathExists(absolute))) return undefined;
    return readFile(absolute);
  }

  private async restoreWorkspaceBytes(
    workspace: ResolvedWorkspace,
    transactionId: string,
    relativePath: string,
    bytes: Buffer,
  ): Promise<void> {
    await resolveWorkspacePath(workspace, this.security, relativePath, {
      allowMissing: true,
    });
    await this.requireParentDirectory(workspace, relativePath);

    const temporaryRelative = this.restoreTemporaryPath(relativePath, transactionId);
    const temporary = await resolveWorkspacePath(workspace, this.security, temporaryRelative, {
      allowMissing: true,
    });

    try {
      await this.writeDurableFile(temporary.absolute, bytes, 0o644);
      const rechecked = await resolveWorkspacePath(workspace, this.security, relativePath, {
        allowMissing: true,
      });
      await rename(temporary.absolute, rechecked.absolute);
    } catch (error) {
      await unlinkIfExists(temporary.absolute).catch(() => undefined);
      throw error;
    }
  }

  private restoreTemporaryPath(relativePath: string, transactionId: string): string {
    const name = `.agent-bridge-cs-restore-${transactionId}-${randomBytes(6).toString("hex")}.tmp`;
    const parent = posix.dirname(relativePath);
    return parent === "." ? name : `${parent}/${name}`;
  }

  private async removeCreatedFile(
    workspace: ResolvedWorkspace,
    transactionId: string,
    relativePath: string,
    expectedHash: string | undefined,
  ): Promise<void> {
    const target = await resolveWorkspacePath(workspace, this.security, relativePath, {
      allowMissing: true,
    });
    const info = await this.lstatOptional(target.absolute);
    if (info === undefined) return;
    if (!info.isFile()) throw notAFile();

    if (expectedHash === undefined) {
      throw new ChangeSetError(
        "The created file hash is unknown; refusing to remove it.",
        "ROLLBACK_FAILED",
        { transactionId },
      );
    }

    const currentHash = await this.hashAbsolute(target.absolute);
    if (currentHash !== expectedHash) throw hashMismatch(currentHash);
    await unlink(target.absolute);
  }

  private async workspaceFileHash(
    workspace: ResolvedWorkspace,
    relativePath: string,
  ): Promise<string | undefined> {
    try {
      const resolved = await resolveWorkspacePath(workspace, this.security, relativePath, {
        allowMissing: true,
      });
      const info = await this.lstatOptional(resolved.absolute);
      if (info === undefined || !info.isFile()) return undefined;
      return await this.hashAbsolute(resolved.absolute);
    } catch {
      return undefined;
    }
  }

  private async writeBackup(txnDir: string, backupPath: string, bytes: Buffer): Promise<void> {
    const absolute = resolveWithin(txnDir, backupPath);
    await mkdir(dirname(absolute), { recursive: true, mode: 0o700 });
    await this.writeDurableFile(absolute, bytes, 0o600);
  }

  private async writeDurableFile(absolute: string, bytes: Buffer, mode: number): Promise<void> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(absolute, "wx", 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = undefined;
    } catch (error) {
      if (handle !== undefined) {
        try {
          await handle.close();
        } catch {
          // Best-effort close before removing the partial file.
        }
      }
      await unlinkIfExists(absolute).catch(() => undefined);
      throw error;
    }

    try {
      await chmod(absolute, mode & 0o777);
    } catch {
      // Mode preservation is best effort (notably on Windows).
    }
  }

  private async cleanupTransaction(
    txnDir: string,
    journal: ChangeJournal,
    workspace: ResolvedWorkspace | undefined,
  ): Promise<void> {
    for (const step of journal.steps) {
      for (const backupPath of [step.backupPath, step.destinationBackupPath]) {
        if (backupPath === undefined) continue;
        try {
          await unlinkIfExists(resolveWithin(txnDir, backupPath));
        } catch {
          // Cleanup is best effort; recovery can retry.
        }
      }

      if (step.temporaryPath !== undefined && workspace !== undefined) {
        try {
          const resolved = await resolveWorkspacePath(
            workspace,
            this.security,
            step.temporaryPath,
            { allowMissing: true },
          );
          const info = await this.lstatOptional(resolved.absolute);
          if (info?.isFile()) await unlink(resolved.absolute);
        } catch {
          // The staging file may already have been renamed or removed.
        }
      }
    }

    try {
      await rmdir(join(txnDir, BACKUP_DIRECTORY));
    } catch {
      // Keep a non-empty backup directory; only specific files are removed.
    }

    try {
      const names = await readdir(txnDir);
      for (const name of names) {
        if (/^\.journal-.*\.tmp$/.test(name)) {
          await unlinkIfExists(join(txnDir, name));
        }
      }
    } catch {
      // Journal temporary cleanup is best effort.
    }
  }

  private async lstatOptional(absolute: string): Promise<Stats | undefined> {
    try {
      return await lstat(absolute);
    } catch (error) {
      if (isErrnoError(error, "ENOENT") || isErrnoError(error, "ENOTDIR")) {
        return undefined;
      }
      throw error;
    }
  }

  private async hashAbsolute(absolute: string): Promise<string> {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(absolute)) {
      hash.update(chunk as Buffer);
    }
    return hash.digest("hex");
  }

  private resolveDataPath(relativePath: string): string {
    if (!isSafeRelativePath(relativePath)) {
      throw new ChangeSetError("The transaction path is invalid.", "CHANGESET_FAILED");
    }
    const absolute = resolve(this.dataDir, ...relativePath.split("/"));
    if (!isContained(this.dataDir, absolute)) {
      throw new ChangeSetError(
        "The transaction path escapes the data directory.",
        "CHANGESET_FAILED",
      );
    }
    return absolute;
  }

  private plannedEntry(plan: PreparedChange): ChangeSetAppliedEntry {
    const error = plan.conflicts[0];
    const status: ChangeSetAppliedEntry["status"] =
      error !== undefined ? "conflict" : plan.changed ? "would_apply" : "unchanged";

    return {
      index: plan.index,
      type: plan.type,
      status,
      path: plan.target,
      ...(plan.source === undefined ? {} : { sourcePath: plan.source }),
      ...(plan.destination === undefined ? {} : { destinationPath: plan.destination }),
      ...(plan.bytes > 0 ? { bytesWritten: plan.bytes } : {}),
      ...(plan.afterHash === undefined ? {} : { sha256: plan.afterHash }),
      ...(error === undefined ? {} : { error: { code: error.code, message: error.message } }),
    };
  }

  private appliedEntry(plan: PreparedChange, outcome: ApplyOutcome): ChangeSetAppliedEntry {
    return {
      index: plan.index,
      type: plan.type,
      status: outcome.status,
      path: plan.target,
      ...(plan.source === undefined ? {} : { sourcePath: plan.source }),
      ...(plan.destination === undefined ? {} : { destinationPath: plan.destination }),
      ...(outcome.bytesWritten === undefined ? {} : { bytesWritten: outcome.bytesWritten }),
      ...(outcome.sha256 === undefined && plan.afterHash === undefined
        ? {}
        : { sha256: outcome.sha256 ?? plan.afterHash }),
    };
  }

  private failedEntry(plan: PreparedChange, error: unknown): ChangeSetAppliedEntry {
    const info = safeErrorInfo(error, "The change could not be applied.");
    return {
      index: plan.index,
      type: plan.type,
      status: "failed",
      path: plan.target,
      ...(plan.source === undefined ? {} : { sourcePath: plan.source }),
      ...(plan.destination === undefined ? {} : { destinationPath: plan.destination }),
      error: info,
    };
  }

  private riskSummary(plans: PreparedChange[]): string {
    const counts = new Map<ChangeSetOperation, number>();
    for (const plan of plans) {
      counts.set(plan.type, (counts.get(plan.type) ?? 0) + 1);
    }
    const summary = [...counts.entries()].map(([type, count]) => `${count} ${type}`).join(", ");
    const paths = plans
      .slice(0, 8)
      .map((plan) => `${plan.type}:${plan.target}`)
      .join(", ");
    const suffix = plans.length > 8 ? `, ... (${plans.length - 8} more)` : "";
    return `${plans.length} file change(s): ${summary}; ${paths}${suffix}`.slice(0, 500);
  }
}
