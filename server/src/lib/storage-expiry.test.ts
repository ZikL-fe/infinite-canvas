import { describe, expect, it } from "bun:test";

import { selectMediaForCleanup } from "./storage-expiry.ts";
import { getLatestExpiredTimestamp, resolveEffectiveStorageQuota, resolveStorageGraceEndsAt } from "./storage-quota.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("selectMediaForCleanup", () => {
  it("按最老优先（createdAt ASC 输入顺序）删除并在剩余空间 <= 可用配额时立即停止", () => {
    const rows = [
      { id: "m1", objectKey: "k1", sizeBytes: 400, meta: { thumbBytes: 100 } }, // total 500 (oldest)
      { id: "m2", objectKey: "k2", sizeBytes: 300, meta: null }, // total 300
      { id: "m3", objectKey: "k3", sizeBytes: 250, meta: { thumbBytes: 50 } }, // total 300
      { id: "m4", objectKey: "k4", sizeBytes: 400, meta: null }, // total 400 (newest)
    ];
    // actualUsedBytes = 1500, effectiveQuotaBytes = 800
    // delete m1 (500) -> remaining 1000 > 800
    // delete m2 (300) -> remaining 700 <= 800 -> stop
    const plan = selectMediaForCleanup(rows, 800);
    expect(plan.actualUsedBytes).toBe(1500);
    expect(plan.targets.map((r) => r.id)).toEqual(["m1", "m2"]);
    expect(plan.freedBytes).toBe(800);
    expect(plan.remainingBytes).toBe(700);
  });

  it("可用配额为 0 时清理全部媒体", () => {
    const rows = [
      { id: "m1", objectKey: "k1", sizeBytes: 200, meta: null },
      { id: "m2", objectKey: "k2", sizeBytes: 300, meta: { thumbBytes: 50 } },
    ];
    const plan = selectMediaForCleanup(rows, 0);
    expect(plan.actualUsedBytes).toBe(550);
    expect(plan.targets.map((r) => r.id)).toEqual(["m1", "m2"]);
    expect(plan.freedBytes).toBe(550);
    expect(plan.remainingBytes).toBe(0);
  });

  it("未超额时不删除任何媒体", () => {
    const rows = [
      { id: "m1", objectKey: "k1", sizeBytes: 200, meta: null },
      { id: "m2", objectKey: "k2", sizeBytes: 300, meta: null },
    ];
    const plan = selectMediaForCleanup(rows, 500);
    expect(plan.targets).toEqual([]);
    expect(plan.freedBytes).toBe(0);
    expect(plan.remainingBytes).toBe(500);
  });
});

describe("getLatestExpiredTimestamp", () => {
  const now = new Date("2026-06-10T12:00:00.000Z");
  const nowMs = now.getTime();

  it("忽略已撤销（revoked）的过期资源包，仅取 active 资源包与基础配额中的最近到期时间", () => {
    const activeExpired = new Date("2026-06-05T00:00:00.000Z");
    const revokedNewerExpired = new Date("2026-06-09T00:00:00.000Z");

    const latest = getLatestExpiredTimestamp(
      0,
      null,
      [
        { quotaBytes: 1024, expiresAt: activeExpired, status: "active" },
        { quotaBytes: 2048, expiresAt: revokedNewerExpired, status: "revoked" },
      ],
      nowMs,
    );
    expect(latest?.toISOString()).toBe(activeExpired.toISOString());
  });

  it("仅有已撤销的过期资源包时返回 null", () => {
    const latest = getLatestExpiredTimestamp(
      0,
      null,
      [{ quotaBytes: 2048, expiresAt: new Date("2026-06-09T00:00:00.000Z"), status: "revoked" }],
      nowMs,
    );
    expect(latest).toBeNull();
  });

  it("无过期配额时返回 null", () => {
    const latest = getLatestExpiredTimestamp(
      1000,
      null,
      [{ quotaBytes: 2048, expiresAt: new Date("2026-06-20T00:00:00.000Z"), status: "active" }],
      nowMs,
    );
    expect(latest).toBeNull();
  });
});

describe("resolveStorageGraceEndsAt", () => {
  const now = new Date("2026-06-10T12:00:00.000Z");
  const nowMs = now.getTime();

  it("混合配额（永久基础配额 + 已过期限时包导致超额）返回准确的宽限期截止时间", () => {
    const expiredGrantAt = new Date("2026-06-08T12:00:00.000Z");
    const grants = [{ quotaBytes: 5000, expiresAt: expiredGrantAt, status: "active" as const }];
    const summary = resolveEffectiveStorageQuota(1000, null, grants, now);

    // 有效总配额回落至永久基础配额 1000，storageQuotaExpiresAt 为 null（因仍有永久配额）
    expect(summary.storageQuotaBytes).toBe(1000);
    expect(summary.storageQuotaExpiresAt).toBeNull();

    const graceEndsAt = resolveStorageGraceEndsAt({
      storageUsedBytes: 2500,
      effectiveQuotaBytes: summary.storageQuotaBytes,
      baseStorageQuotaBytes: 1000,
      baseStorageQuotaExpiresAt: null,
      grants,
      gracePeriodDays: 7,
      nowMs,
    });
    expect(graceEndsAt?.toISOString()).toBe(new Date(expiredGrantAt.getTime() + 7 * DAY_MS).toISOString());
  });

  it("混合配额中已用空间未超出剩余有效配额时返回 null", () => {
    const expiredGrantAt = new Date("2026-06-08T12:00:00.000Z");
    const grants = [{ quotaBytes: 5000, expiresAt: expiredGrantAt, status: "active" as const }];
    const summary = resolveEffectiveStorageQuota(1000, null, grants, now);

    const graceEndsAt = resolveStorageGraceEndsAt({
      storageUsedBytes: 800,
      effectiveQuotaBytes: summary.storageQuotaBytes,
      baseStorageQuotaBytes: 1000,
      baseStorageQuotaExpiresAt: null,
      grants,
      gracePeriodDays: 7,
      nowMs,
    });
    expect(graceEndsAt).toBeNull();
  });

  it("全部配额均已过期（有效配额为 0）时返回 latestExpiredAt + gracePeriodDays", () => {
    const baseExpiredAt = new Date("2026-06-07T00:00:00.000Z");
    const summary = resolveEffectiveStorageQuota(1000, baseExpiredAt, [], now);
    expect(summary.storageQuotaBytes).toBe(0);

    const graceEndsAt = resolveStorageGraceEndsAt({
      storageUsedBytes: 500,
      effectiveQuotaBytes: summary.storageQuotaBytes,
      baseStorageQuotaBytes: 1000,
      baseStorageQuotaExpiresAt: baseExpiredAt,
      grants: [],
      gracePeriodDays: 5,
      nowMs,
    });
    expect(graceEndsAt?.toISOString()).toBe(new Date(baseExpiredAt.getTime() + 5 * DAY_MS).toISOString());
  });
});
