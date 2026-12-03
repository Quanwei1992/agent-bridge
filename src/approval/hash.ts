import { createHash } from "node:crypto";
import { BridgeError } from "../shared/errors.js";

function invalidParams(): BridgeError {
  return new BridgeError("Approval params must be JSON-serializable.", {
    code: "INVALID_ARGUMENT",
  });
}

function canonicalize(value: unknown, seen: Set<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalidParams();
    return value;
  }

  if (typeof value !== "object") {
    // undefined, bigint, function and symbol have no stable JSON form.
    throw invalidParams();
  }

  if (seen.has(value)) throw invalidParams();
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((entry) => canonicalize(entry, seen));
    }

    if (value instanceof Date) return value.toISOString();

    const record = value as Record<string, unknown>;
    // Null prototype so keys such as "__proto__" serialize as data, not as a
    // prototype mutation.
    const result = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) result[key] = canonicalize(entry, seen);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

/**
 * Stable JSON hash: object keys are sorted recursively, array order is
 * preserved, and the canonical JSON is hashed with SHA-256 (lowercase hex).
 */
export function hashParams(value: unknown): string {
  const json = JSON.stringify(canonicalize(value, new Set()));
  if (json === undefined) throw invalidParams();
  return createHash("sha256").update(json, "utf8").digest("hex");
}
