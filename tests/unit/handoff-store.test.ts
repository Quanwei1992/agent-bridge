import { createHash, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileHandoffStore } from "../../src/desktop/handoff-store.js";
import type { HandoffRecord } from "../../src/desktop/types.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const directories: string[] = [];

afterEach(async () => {
  await cleanupTempDirectories(directories);
});

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function record(overrides: Partial<HandoffRecord> = {}): HandoffRecord {
  const handoffId = `hof_${randomUUID()}`;
  const now = new Date().toISOString();
  return {
    handoffId,
    workspaceId: "demo",
    title: "Design handoff",
    contentType: "prompt",
    strategy: "native_queue",
    contentSha256: digest("content"),
    contentBytes: 7,
    titleSha256: digest("Design handoff"),
    status: "partially_completed",
    steps: {
      sessionCreated: true,
      queuedInputWritten: true,
      draftWritten: false,
      desktopNavigationRequested: true,
      desktopOpened: false,
    },
    warnings: ["queued"],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("FileHandoffStore", () => {
  it("writes and reads metadata without prompt content", async () => {
    const dataDir = await makeTempDirectory("agent-bridge-phase1-handoff-store-");
    directories.push(dataDir);
    const store = new FileHandoffStore({ dataDir });
    const value = record();
    store.write(value);

    const loaded = store.read(value.handoffId);
    expect(loaded).toEqual(value);
    expect(JSON.stringify(loaded)).not.toContain("prompt text");
    expect(store.list()).toHaveLength(1);
  });

  it("rejects invalid ids and skips corrupt records during list", async () => {
    const dataDir = await makeTempDirectory("agent-bridge-phase1-handoff-store-");
    directories.push(dataDir);
    const store = new FileHandoffStore({ dataDir });
    const value = record();
    store.write(value);
    writeFileSync(join(dataDir, "handoffs", `hof_${randomUUID()}.json`), "not-json", "utf8");

    expect(() => store.read("../escape")).toThrow();
    expect(store.list()).toHaveLength(1);
  });
});
