export type BadgeTone = "ok" | "warn" | "bad" | "info" | "muted";

export function formatDate(value: string | undefined): string {
  if (value === undefined) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

export function formatTime(value: string | undefined): string {
  if (value === undefined) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleTimeString();
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return "—";
  if (ms < 1_000) return `${ms} ms`;
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  return `${minutes}m ${remaining}s`;
}

export function formatCountdown(expiresAt: string, now: number): string {
  const expires = Date.parse(expiresAt);
  if (Number.isNaN(expires)) return "unknown";
  const remaining = expires - now;
  if (remaining <= 0) return "expired";
  const seconds = Math.ceil(remaining / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}m ${rest}s`;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function taskStatusTone(status: string): BadgeTone {
  switch (status) {
    case "succeeded":
      return "ok";
    case "running":
    case "queued":
    case "awaiting_approval":
    case "cancelling":
      return "warn";
    case "failed":
    case "timed_out":
    case "interrupted":
      return "bad";
    case "cancelled":
      return "muted";
    default:
      return "muted";
  }
}

export function approvalStatusTone(status: string): BadgeTone {
  switch (status) {
    case "approved":
    case "used":
      return "ok";
    case "pending":
      return "warn";
    case "denied":
    case "expired":
      return "bad";
    default:
      return "muted";
  }
}

export function sessionStatusTone(status: string): BadgeTone {
  switch (status) {
    case "active":
      return "ok";
    case "running":
      return "warn";
    case "recovery_failed":
      return "bad";
    case "closed":
      return "muted";
    default:
      return "muted";
  }
}

export function permissionTone(policy: string): BadgeTone {
  switch (policy) {
    case "allow":
      return "ok";
    case "approval":
      return "warn";
    case "deny":
      return "bad";
    default:
      return "muted";
  }
}
