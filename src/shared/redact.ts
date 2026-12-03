export const REDACTED = "[REDACTED]";
const CIRCULAR = "[Circular]";

/**
 * Key names that may carry credentials or other values that must never reach a
 * log line. Matches on substrings so `authTokenEnv`, `runtimeKeyEnv`,
 * `authorization`, `set-cookie`, etc. are all covered.
 */
const SENSITIVE_KEY_PATTERN =
  /token|secret|password|passwd|authorization|auth[-_]?key|api[-_]?key|credential|cookie|runtime[-_]?key|private[-_]?key/i;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

function redactError(error: Error, seen: WeakSet<object>): Record<string, unknown> {
  const result: Record<string, unknown> = { name: error.name, message: error.message };
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" || typeof code === "number") result.code = code;
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== undefined) result.cause = redactValue(cause, seen);
  return result;
}

/**
 * Produces a JSON-safe deep copy with sensitive keys redacted.
 *
 * - Never mutates the input.
 * - Handles cycles, errors, dates and bigints.
 */
export function redactValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null) return null;
  if (value === undefined) return undefined;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return redactError(value, seen);
  if (seen.has(value)) return CIRCULAR;

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, seen));
    }

    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = isSensitiveKey(key) ? REDACTED : redactValue(item, seen);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

export function redactRecord(record: Record<string, unknown>): Record<string, unknown> {
  const redacted = redactValue(record);
  return typeof redacted === "object" && redacted !== null && !Array.isArray(redacted)
    ? (redacted as Record<string, unknown>)
    : {};
}
