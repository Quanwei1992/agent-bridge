import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ApprovalRequest,
  ApprovalService,
  type CreateApprovalRequestInput,
} from "../../src/approval/index.js";
import { BridgeError } from "../../src/shared/errors.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

const tempDirectories: string[] = [];

const VALID_ID = "apr_00000000-0000-4000-8000-000000000000";

function clock(start: string): { now: () => Date; advance: (milliseconds: number) => void } {
  let current = Date.parse(start);
  return {
    now: () => new Date(current),
    advance: (milliseconds) => {
      current += milliseconds;
    },
  };
}

async function fixture(
  options: { ttlSeconds?: number; now?: () => Date } = {},
): Promise<{ dataDir: string; service: ApprovalService; serviceDir: string }> {
  const dataDir = await makeTempDirectory("agent-bridge-phase1-approval-");
  tempDirectories.push(dataDir);
  const service = new ApprovalService({
    dataDir,
    ...(options.ttlSeconds === undefined ? {} : { ttlSeconds: options.ttlSeconds }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { dataDir, service, serviceDir: join(dataDir, "approvals") };
}

function requestInput(
  overrides: Partial<CreateApprovalRequestInput> = {},
): CreateApprovalRequestInput {
  return {
    workspaceId: "demo",
    operation: "filesystem.write",
    target: "src/index.ts",
    params: { path: "src/index.ts", contentHash: "a".repeat(64) },
    riskSummary: "Overwrite one tracked source file.",
    requestedBy: "agent:opencode",
    taskId: "task_00000000-0000-4000-8000-000000000000",
    ...overrides,
  };
}

async function expectBridgeError(run: () => Promise<unknown>, code: string): Promise<BridgeError> {
  let caught: unknown;
  try {
    await run();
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

describe("ApprovalService", () => {
  it("creates a pending request, persists it atomically, and reads it back", async () => {
    const { service, serviceDir } = await fixture();
    const request = await service.createRequest(requestInput());

    expect(request.approvalId).toMatch(/^apr_[0-9a-f-]{36}$/);
    expect(request.status).toBe("pending");
    expect(Number.isNaN(Date.parse(request.createdAt))).toBe(false);
    expect(Date.parse(request.expiresAt)).toBeGreaterThan(Date.parse(request.createdAt));
    expect(request.paramsHash).toMatch(/^[0-9a-f]{64}$/);

    await expect(service.get(request.approvalId)).resolves.toEqual(request);
    expect(readdirSync(serviceDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    const path = join(serviceDir, `${request.approvalId}.json`);
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });

  it("hashes params stably regardless of object key order", async () => {
    const { service } = await fixture();
    const left = service.hashParams({ b: [2, 1], a: { d: 4, c: 3 } });
    const right = service.hashParams({ a: { c: 3, d: 4 }, b: [2, 1] });

    expect(left).toBe(right);
    expect(() => service.hashParams({ a: [1, 2] })).not.toThrow();
    expect(service.hashParams({ a: [1, 2] })).not.toBe(service.hashParams({ a: [2, 1] }));
    expect(() => service.hashParams(undefined)).toThrow(/JSON-serializable/);

    const prototypeKey = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
    expect(service.hashParams(prototypeKey)).not.toBe(service.hashParams({}));
  });

  it("lists requests newest first and filters by status", async () => {
    const clockValue = clock("2026-01-01T00:00:00.000Z");
    const { service } = await fixture({ now: clockValue.now });

    const first = await service.createRequest(requestInput({ target: "first.ts" }));
    clockValue.advance(1000);
    const second = await service.createRequest(requestInput({ target: "second.ts" }));
    await service.approve(second.approvalId);

    const all = await service.list();
    expect(all.map((request) => request.approvalId)).toEqual([second.approvalId, first.approvalId]);

    const pending = await service.list("pending");
    expect(pending.map((request) => request.approvalId)).toEqual([first.approvalId]);
    expect((await service.list("approved")).map((request) => request.approvalId)).toEqual([
      second.approvalId,
    ]);
    expect(await service.list("denied")).toEqual([]);
  });

  it("approves and consumes a matching request exactly once", async () => {
    const { service } = await fixture();
    const request = await service.createRequest(requestInput());
    const hash = service.hashParams({
      path: "src/index.ts",
      contentHash: "a".repeat(64),
    });

    const approved = await service.approve(request.approvalId);
    expect(approved.status).toBe("approved");
    expect(approved.resolvedAt).toBeDefined();

    const used = await service.consume(request.approvalId, hash);
    expect(used.status).toBe("used");
    expect(used.usedAt).toBeDefined();

    await expectBridgeError(
      () => service.consume(request.approvalId, hash),
      "APPROVAL_ALREADY_USED",
    );
  });

  it("rejects consuming a request that is still pending", async () => {
    const { service } = await fixture();
    const request = await service.createRequest(requestInput());

    const error = await expectBridgeError(
      () => service.consume(request.approvalId, request.paramsHash),
      "APPROVAL_DENIED",
    );
    expect(error.message).toContain("has not been approved");
    expect((await service.get(request.approvalId)).status).toBe("pending");
  });

  it("rejects a wrong params hash without consuming the approval", async () => {
    const { service } = await fixture();
    const request = await service.createRequest(requestInput());
    await service.approve(request.approvalId);

    const error = await expectBridgeError(
      () => service.consume(request.approvalId, "b".repeat(64)),
      "APPROVAL_HASH_MISMATCH",
    );
    expect(error.message).not.toContain(request.target);

    expect((await service.get(request.approvalId)).status).toBe("approved");
  });

  it("serializes concurrent consumes so only one succeeds", async () => {
    const { service } = await fixture();
    const request = await service.createRequest(requestInput());
    const hash = service.hashParams({
      path: "src/index.ts",
      contentHash: "a".repeat(64),
    });
    await service.approve(request.approvalId);

    const results = await Promise.allSettled([
      service.consume(request.approvalId, hash),
      service.consume(request.approvalId, hash),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.status).toBe("rejected");
    if (rejected?.status === "rejected") {
      expect((rejected.reason as BridgeError).code).toBe("APPROVAL_ALREADY_USED");
    }
  });

  it("denies a request and refuses to consume it", async () => {
    const { service } = await fixture();
    const request = await service.createRequest(requestInput());
    const hash = service.hashParams({
      path: "src/index.ts",
      contentHash: "a".repeat(64),
    });

    const denied = await service.deny(request.approvalId);
    expect(denied.status).toBe("denied");
    expect(denied.resolvedAt).toBeDefined();

    await expectBridgeError(() => service.approve(request.approvalId), "APPROVAL_DENIED");
    await expectBridgeError(() => service.consume(request.approvalId, hash), "APPROVAL_DENIED");
  });

  it("reports missing and invalid approval ids without leaking paths", async () => {
    const { dataDir, service } = await fixture();

    for (const id of [VALID_ID, "../../config", "not-an-approval"]) {
      const error = await expectBridgeError(() => service.get(id), "APPROVAL_NOT_FOUND");
      expect(error.message).not.toContain(dataDir);
    }
  });

  it("expires pending requests after the TTL", async () => {
    const clockValue = clock("2026-01-01T00:00:00.000Z");
    const { service } = await fixture({ ttlSeconds: 30, now: clockValue.now });
    const request = await service.createRequest(requestInput());
    const hash = service.hashParams({
      path: "src/index.ts",
      contentHash: "a".repeat(64),
    });

    clockValue.advance(29_999);
    expect((await service.get(request.approvalId)).status).toBe("pending");

    clockValue.advance(1);
    expect((await service.get(request.approvalId)).status).toBe("expired");
    await expectBridgeError(() => service.approve(request.approvalId), "APPROVAL_EXPIRED");
    await expectBridgeError(() => service.consume(request.approvalId, hash), "APPROVAL_EXPIRED");
    expect(await service.list("pending")).toEqual([]);
  });

  it("expires an approved request before it is consumed", async () => {
    const clockValue = clock("2026-01-01T00:00:00.000Z");
    const { service } = await fixture({ now: clockValue.now });
    const request = await service.createRequest(requestInput());
    await service.approve(request.approvalId);

    clockValue.advance(300_000);
    expect((await service.get(request.approvalId)).status).toBe("expired");
    await expectBridgeError(
      () => service.consume(request.approvalId, service.hashParams({})),
      "APPROVAL_EXPIRED",
    );
  });

  it("expirePending marks stale requests and returns the count", async () => {
    const clockValue = clock("2026-01-01T00:00:00.000Z");
    const { service } = await fixture({ now: clockValue.now });

    const first = await service.createRequest(requestInput({ target: "one.ts" }));
    await service.createRequest(requestInput({ target: "two.ts" }));
    clockValue.advance(300_000);

    expect(service.expirePending()).toBe(2);
    expect(service.expirePending()).toBe(0);
    expect((await service.get(first.approvalId)).status).toBe("expired");
  });

  it("validates ttl bounds, targets, operations and summaries", async () => {
    const { service } = await fixture();

    await expectBridgeError(
      () => service.createRequest(requestInput({ ttlSeconds: 29 })),
      "INVALID_ARGUMENT",
    );
    await expectBridgeError(
      () => service.createRequest(requestInput({ ttlSeconds: 3601 })),
      "INVALID_ARGUMENT",
    );

    for (const target of [
      "C:\\secret\\file.txt",
      "/etc/passwd",
      "\\\\server\\share\\file",
      "../outside.txt",
      "src/../../outside.txt",
      "~/secret",
      "",
      "bad\ntarget",
    ]) {
      await expectBridgeError(
        () => service.createRequest(requestInput({ target })),
        "INVALID_ARGUMENT",
      );
    }

    await expectBridgeError(
      () => service.createRequest(requestInput({ operation: "Filesystem Write" })),
      "INVALID_ARGUMENT",
    );
    await expectBridgeError(
      () => service.createRequest(requestInput({ riskSummary: "line one\nline two" })),
      "INVALID_ARGUMENT",
    );
    await expectBridgeError(
      () => service.createRequest(requestInput({ requestedBy: "bad\nuser" })),
      "INVALID_ARGUMENT",
    );
  });

  it("accepts an explicit paramsHash and rejects malformed hashes", async () => {
    const { service } = await fixture();
    const hash = service.hashParams({ value: 1 });
    const request = await service.createRequest(
      requestInput({ params: undefined, paramsHash: hash }),
    );
    expect(request.paramsHash).toBe(hash);

    await expectBridgeError(
      () => service.createRequest(requestInput({ paramsHash: "not-a-hash" })),
      "INVALID_ARGUMENT",
    );
  });

  it("rejects out-of-range service TTLs", () => {
    expect(() => new ApprovalService({ dataDir: "C:\\data", ttlSeconds: 29 })).toThrow(
      /ttlSeconds/,
    );
    expect(() => new ApprovalService({ dataDir: "C:\\data", ttlSeconds: 3601 })).toThrow(
      /ttlSeconds/,
    );
  });

  it("returns the persisted request fields without leaking the request object", async () => {
    const { service } = await fixture();
    const request: ApprovalRequest = await service.createRequest(requestInput());
    expect(request.requestedBy).toBe("agent:opencode");
    expect(request.taskId).toBe("task_00000000-0000-4000-8000-000000000000");
    expect(JSON.stringify(request)).not.toContain("C:\\");
  });
});
