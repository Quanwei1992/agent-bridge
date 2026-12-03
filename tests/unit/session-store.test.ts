import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionStore } from "../../src/sessions/store.js";
import type { SessionRecord } from "../../src/sessions/types.js";
import { BridgeError } from "../../src/shared/errors.js";
import { createLogger } from "../../src/shared/logger.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

const SESSION_A = "ags_00000000-0000-4000-8000-000000000001";
const SESSION_B = "ags_00000000-0000-4000-8000-000000000002";
const NATIVE = "ses_00000000-0000-4000-8000-0000000000aa";

function record(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: SESSION_A,
    workspaceId: "demo",
    agentId: "mock",
    nativeSessionId: NATIVE,
    title: "Demo session",
    mode: "plan",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

async function fixture(): Promise<{ dataDir: string; directory: string; store: SessionStore }> {
  const dataDir = await makeTempDirectory("agent-bridge-phase1-session-store-");
  tempDirectories.push(dataDir);
  const directory = join(dataDir, "sessions");
  return { dataDir, directory, store: new SessionStore({ directory }) };
}

function expectBridgeCode(run: () => unknown, code: string): BridgeError {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BridgeError);
  const bridgeError = caught as BridgeError;
  expect(bridgeError.code).toBe(code);
  return bridgeError;
}

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

describe("SessionStore", () => {
  it("writes, reads, and lists records atomically", async () => {
    const { directory, store } = await fixture();

    store.write(record());
    expect(store.read(SESSION_A)).toEqual(record());

    const files = readdirSync(directory);
    expect(files).toEqual([`${SESSION_A}.json`]);
    expect(files.some((name) => name.endsWith(".tmp"))).toBe(false);
    expect(JSON.parse(readFileSync(join(directory, `${SESSION_A}.json`), "utf8"))).toEqual(
      record(),
    );

    if (process.platform !== "win32") {
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(statSync(join(directory, `${SESSION_A}.json`)).mode & 0o777).toBe(0o600);
    }

    store.write(
      record({
        sessionId: SESSION_B,
        createdAt: "2026-01-02T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
    );
    expect(store.list().map((entry) => entry.sessionId)).toEqual([SESSION_A, SESSION_B]);

    store.write({ ...record(), title: "Renamed session", updatedAt: "2026-01-03T00:00:00.000Z" });
    expect(store.read(SESSION_A)?.title).toBe("Renamed session");
    expect(store.list()).toHaveLength(2);
    expect(readdirSync(directory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("rejects malformed ids and path traversal before touching a path", async () => {
    const { directory, store } = await fixture();

    expectBridgeCode(() => store.read("../evil"), "SESSION_INVALID");
    expectBridgeCode(() => store.read("ags_not-a-uuid"), "SESSION_INVALID");
    expectBridgeCode(() => store.read(`ags_../../${SESSION_A}`), "SESSION_INVALID");
    expectBridgeCode(() => store.write(record({ sessionId: "ags_../../evil" })), "SESSION_INVALID");
    expectBridgeCode(() => store.write(record({ sessionId: "../../evil" })), "SESSION_INVALID");

    expect(existsSync(directory)).toBe(false);
  });

  it("returns undefined only for a missing valid id", async () => {
    const { store } = await fixture();
    expect(store.read(SESSION_B)).toBeUndefined();
  });

  it("skips corrupt, mismatched, and unrelated records without deleting them", async () => {
    const { dataDir, directory, store } = await fixture();
    store.write(record());

    const messages: string[] = [];
    const loggedStore = new SessionStore({
      directory,
      logger: createLogger({
        level: "debug",
        sink: { write: (chunk: string) => messages.push(chunk) },
      }),
    });

    mkdirSync(directory, { recursive: true });
    const corruptId = SESSION_B;
    const corruptPath = join(directory, `${corruptId}.json`);
    writeFileSync(corruptPath, "{not json", "utf8");

    const mismatchId = "ags_00000000-0000-4000-8000-000000000003";
    writeFileSync(
      join(directory, `${mismatchId}.json`),
      JSON.stringify({ ...record(), sessionId: SESSION_A }),
      "utf8",
    );
    writeFileSync(join(directory, "notes.txt"), "unrelated", "utf8");
    writeFileSync(join(directory, "not-a-session.json"), "{}", "utf8");

    expect(loggedStore.list().map((entry) => entry.sessionId)).toEqual([SESSION_A]);
    expect(messages.join("")).toContain("session record skipped");
    expectBridgeCode(() => loggedStore.read(corruptId), "SESSION_CORRUPT");

    expect(readFileSync(corruptPath, "utf8")).toBe("{not json");
    expect(readFileSync(join(directory, "notes.txt"), "utf8")).toBe("unrelated");
    expect(readFileSync(join(directory, "not-a-session.json"), "utf8")).toBe("{}");
    expect(readdirSync(dataDir).includes("sessions")).toBe(true);
    expect(store.list()).toHaveLength(1);
  });

  it("rejects invalid record content and unknown fields", async () => {
    const { store } = await fixture();

    expectBridgeCode(() => store.write(record({ title: "bad\u0007title" })), "SESSION_INVALID");
    expectBridgeCode(() => store.write(record({ title: "x".repeat(201) })), "SESSION_INVALID");
    expectBridgeCode(
      () => store.write({ ...record(), extra: true } as unknown as SessionRecord),
      "SESSION_INVALID",
    );

    expect(store.read(SESSION_A)).toBeUndefined();
  });
});
