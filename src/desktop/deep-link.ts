import { isAbsolute, posix } from "node:path";
import { BridgeError } from "../shared/errors.js";
import { NATIVE_SESSION_ID_PATTERN } from "./types.js";

function invalid(message: string): BridgeError {
  return new BridgeError(message, { code: "DESKTOP_INVALID_REQUEST" });
}

function hasUnsafeControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code === 0x7f) return true;
    if (code < 0x20 && character !== "\n" && character !== "\r" && character !== "\t") {
      return true;
    }
  }
  return false;
}

export function isSafeDesktopDirectory(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) return false;
  if (hasUnsafeControl(trimmed)) return false;
  if (!isAbsolute(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) return false;
  if (/^[\\/]{2}/.test(trimmed)) return false;

  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((segment) => segment === "." || segment === "..")) return false;
  if (posix.normalize(trimmed).startsWith("//")) return false;
  return true;
}

export function buildSessionOpenLink(nativeSessionId: string): string {
  if (!NATIVE_SESSION_ID_PATTERN.test(nativeSessionId)) {
    throw invalid("Native session id is invalid.");
  }
  return `opencode://session/${encodeURIComponent(nativeSessionId)}`;
}

export function buildNewSessionLink(directory: string, prompt: string, maxChars: number): string {
  if (!isSafeDesktopDirectory(directory)) {
    throw invalid("Desktop handoff directory is not a safe absolute directory.");
  }
  if (prompt.length === 0) throw invalid("Desktop draft prompt must not be empty.");
  if (prompt.length > maxChars) {
    throw invalid("Desktop draft prompt exceeds the configured deep-link limit.");
  }
  if (hasUnsafeControl(prompt)) {
    throw invalid("Desktop draft prompt contains unsupported control characters.");
  }

  return `opencode://new-session?directory=${encodeURIComponent(directory)}&prompt=${encodeURIComponent(prompt)}`;
}

export function buildOpenProjectLink(directory: string): string {
  if (!isSafeDesktopDirectory(directory)) {
    throw invalid("Desktop project directory is not a safe absolute directory.");
  }
  return `opencode://open-project?directory=${encodeURIComponent(directory)}`;
}
