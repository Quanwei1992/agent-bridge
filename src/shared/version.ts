/**
 * Application identity constants.
 *
 * Keep this in sync with package.json; the config unit tests guard the package
 * version against this constant.
 */
export const APP_NAME = "agent-bridge";
export const VERSION = "0.8.0";

/** Protocol revisions advertised by the health snapshot. */
export const MODERN_PROTOCOL_VERSION = "2026-07-28";
export const LEGACY_PROTOCOL_MODE = "stateless";

/** Base features always advertised. Agent capabilities are added when enabled. */
export const CAPABILITIES = [
  "bridge.health",
  "workspace",
  "workspace.context",
  "filesystem",
  "filesystem.batch",
  "filesystem.changeset",
  "git.read",
  "git.refs",
  "approval.local",
  "task.store",
  "task.logs",
] as const;
