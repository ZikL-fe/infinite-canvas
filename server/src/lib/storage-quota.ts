/** 云端存储配额聚合与独立存储资源包有效期解析模块。 */
import { desc, eq, inArray } from "drizzle-orm";

import { db, userStorageGrants, type StorageGrantSource, type StorageGrantStatus } from "../db/index.ts";
import { getPlatformMailConfig, getPlatformStorageExpiryPolicy } from "./settings.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

type DbExecutor = Pick<typeof db, "select" | "query">;

export type UserBaseQuotaInput = {
  id: string;
  storageQuotaBytes: number;
  storageQuotaExpiresAt: Date | null;
};

export type StorageGrantRow = {
  id: string;
  userId: string;
  quotaBytes: number;
  durationDays: number | null;
  expiresAt: Date | null;
  source: StorageGrantSource;
  refId: string | null;
  codeId: string | null;
  note: string;
  status: StorageGrantStatus;
  createdAt: Date;
};

export type StorageQuotaSummary = {
  storageQuotaBytes: number;
  storageQuotaExpiresAt: Date | null;
  baseStorageQuotaBytes: number;
  baseStorageQuotaExpiresAt: Date | null;
  storageGrantsQuotaBytes: number;
  activeGrantCount: number;
  permanentQuotaBytes: number;
  timedQuotaBytes: number;
  earliestActiveExpiresAt: Date | null;
};

/** 合并基础存储配额与未过期的独立资源包，计算有效总配额、永久/限时拆分及最近到期时间。 */
export function resolveEffectiveStorageQuota(
  baseQuotaBytesInput: number,
  baseExpiresAtInput: Date | null | undefined,
  grants: Array<Pick<StorageGrantRow, "quotaBytes" | "expiresAt" | "status">>,
  now = new Date(),
): StorageQuotaSummary {
  const nowMs = now.getTime();
  const baseQuotaBytes = Math.max(0, Number(baseQuotaBytesInput || 0));
  const baseExpiresAt = baseExpiresAtInput ? new Date(baseExpiresAtInput) : null;
  const baseExpired = Boolean(baseExpiresAt && baseExpiresAt.getTime() <= nowMs);
  const baseActiveBytes = baseQuotaBytes > 0 && !baseExpired ? baseQuotaBytes : 0;

  let grantsActiveBytes = 0;
  let activeGrantCount = 0;
  let permanentQuotaBytes = baseActiveBytes > 0 && !baseExpiresAt ? baseActiveBytes : 0;
  let timedQuotaBytes = baseActiveBytes > 0 && baseExpiresAt ? baseActiveBytes : 0;
  let hasPermanentActive = baseActiveBytes > 0 && !baseExpiresAt;
  let earliestActiveExpiresAt: Date | null = baseActiveBytes > 0 && baseExpiresAt ? baseExpiresAt : null;
  let latestActiveExpiresAt: Date | null = baseActiveBytes > 0 && baseExpiresAt ? baseExpiresAt : null;
  let latestExpiredAt: Date | null = baseQuotaBytes > 0 && baseExpired && baseExpiresAt ? baseExpiresAt : null;

  for (const grant of grants) {
    const bytes = Math.max(0, Number(grant.quotaBytes || 0));
    if (grant.status !== "active" || bytes <= 0) continue;
    const exp = grant.expiresAt ? new Date(grant.expiresAt) : null;
    if (exp && exp.getTime() <= nowMs) {
      if (!latestExpiredAt || exp.getTime() > latestExpiredAt.getTime()) {
        latestExpiredAt = exp;
      }
      continue;
    }
    grantsActiveBytes += bytes;
    activeGrantCount += 1;
    if (!exp) {
      hasPermanentActive = true;
      permanentQuotaBytes += bytes;
    } else {
      timedQuotaBytes += bytes;
      if (!earliestActiveExpiresAt || exp.getTime() < earliestActiveExpiresAt.getTime()) {
        earliestActiveExpiresAt = exp;
      }
      if (!latestActiveExpiresAt || exp.getTime() > latestActiveExpiresAt.getTime()) {
        latestActiveExpiresAt = exp;
      }
    }
  }

  const storageQuotaBytes = baseActiveBytes + grantsActiveBytes;
  const storageQuotaExpiresAt =
    storageQuotaBytes > 0 ? (hasPermanentActive ? null : latestActiveExpiresAt) : latestExpiredAt;

  return {
    storageQuotaBytes,
    storageQuotaExpiresAt,
    baseStorageQuotaBytes: baseQuotaBytes,
    baseStorageQuotaExpiresAt: baseExpiresAt,
    storageGrantsQuotaBytes: grantsActiveBytes,
    activeGrantCount,
    permanentQuotaBytes,
    timedQuotaBytes,
    earliestActiveExpiresAt,
  };
}

/** 序列化单条存储资源包记录，补充 `isExpired` 与 `isEffective` 状态供接口返回。 */
export function serializeStorageGrant(grant: StorageGrantRow, nowMs = Date.now()) {
  const expMs = grant.expiresAt ? new Date(grant.expiresAt).getTime() : null;
  const isExpired = Boolean(expMs !== null && expMs <= nowMs);
  const isEffective = grant.status === "active" && grant.quotaBytes > 0 && !isExpired;
  return {
    id: grant.id,
    quotaBytes: grant.quotaBytes,
    durationDays: grant.durationDays,
    expiresAt: grant.expiresAt ? new Date(grant.expiresAt).toISOString() : null,
    source: grant.source,
    refId: grant.refId,
    note: grant.note,
    status: grant.status,
    isExpired,
    isEffective,
    createdAt: new Date(grant.createdAt).toISOString(),
  };
}

/** 查询单个用户的全部存储资源包并汇总当前有效云端存储配额。 */
export async function getUserStorageQuotaSummary(userRow: UserBaseQuotaInput, executor: DbExecutor = db) {
  const grants = await executor.query.userStorageGrants.findMany({
    where: eq(userStorageGrants.userId, userRow.id),
    orderBy: [desc(userStorageGrants.createdAt)],
  });
  const summary = resolveEffectiveStorageQuota(userRow.storageQuotaBytes, userRow.storageQuotaExpiresAt, grants);
  return {
    ...summary,
    grants,
  };
}

/** 查找预警窗口内最早即将到期的时间点；默认仅在到期后会导致超额时返回（邮件清理使用），前端展示可放宽为任意即将到期配额。 */
export function getEarliestPreExpiryWarningTimestamp(
  baseQuotaBytes: number,
  baseExpiresAt: Date | null | undefined,
  grants: Array<Pick<StorageGrantRow, "quotaBytes" | "expiresAt" | "status">>,
  usedBytes: number,
  nowMs: number,
  warnWindowMs: number,
  requireOverQuotaAfterExpiry = true,
): Date | null {
  if (warnWindowMs <= 0) return null;
  const windowEnd = nowMs + warnWindowMs;
  const candidates: Date[] = [];

  if ((baseQuotaBytes ?? 0) > 0 && baseExpiresAt) {
    const ms = baseExpiresAt.getTime();
    if (ms > nowMs && ms <= windowEnd) candidates.push(baseExpiresAt);
  }
  for (const grant of grants) {
    if (grant.status !== "active" || (grant.quotaBytes ?? 0) <= 0 || !grant.expiresAt) continue;
    const ms = grant.expiresAt.getTime();
    if (ms > nowMs && ms <= windowEnd) candidates.push(grant.expiresAt);
  }
  if (!candidates.length) return null;

  candidates.sort((a, b) => a.getTime() - b.getTime());
  if (!requireOverQuotaAfterExpiry) {
    return candidates[0] ?? null;
  }
  for (const candidate of candidates) {
    const afterExpiry = resolveEffectiveStorageQuota(baseQuotaBytes, baseExpiresAt, grants, candidate);
    if (afterExpiry.storageQuotaBytes <= 0 || usedBytes > afterExpiry.storageQuotaBytes) {
      return candidate;
    }
  }
  return null;
}

export type UserQuotaAlertMeta = {
  lowBalanceThreshold: number;
  storageWarningDays: number;
  storageExpiringAt: string | null;
  storageExpiringBytes: number;
  storageRemainingAfterExpiryBytes: number | null;
  storageExpiringWillExceed: boolean;
  storagePermanentBytes: number;
  storageTimedBytes: number;
  storageTimedExpiresAt: string | null;
  storageGracePeriodDays: number;
  storageGraceEndsAt: string | null;
  storageExpiryEnabled: boolean;
};

/** 查找基础配额或有效（active）存储资源包中最近一次已到期的时间点（忽略已撤销资源包）。 */
export function getLatestExpiredTimestamp(
  baseQuotaBytes: number,
  baseExpiresAt: Date | null | undefined,
  grants: Array<Pick<StorageGrantRow, "quotaBytes" | "expiresAt" | "status">>,
  nowMs = Date.now(),
): Date | null {
  let latest: Date | null = null;
  const pick = (candidate: Date | null | undefined) => {
    if (!candidate) return;
    const ms = new Date(candidate).getTime();
    if (ms <= nowMs && (!latest || ms > latest.getTime())) {
      latest = new Date(ms);
    }
  };

  if ((baseQuotaBytes ?? 0) > 0 && baseExpiresAt) {
    pick(baseExpiresAt);
  }
  for (const grant of grants) {
    if (grant.status !== "active" || (grant.quotaBytes ?? 0) <= 0 || !grant.expiresAt) continue;
    pick(grant.expiresAt);
  }
  return latest;
}

/** 当存在已到期配额且用户当前无有效配额或已用超额时，返回宽限期截止时间；否则返回 null。 */
export function resolveStorageGraceEndsAt(input: {
  storageUsedBytes: number;
  effectiveQuotaBytes: number;
  baseStorageQuotaBytes: number;
  baseStorageQuotaExpiresAt: Date | null | undefined;
  grants: Array<Pick<StorageGrantRow, "quotaBytes" | "expiresAt" | "status">>;
  gracePeriodDays: number;
  nowMs?: number;
}): Date | null {
  const nowMs = input.nowMs ?? Date.now();
  const latestExpiredAt = getLatestExpiredTimestamp(
    input.baseStorageQuotaBytes,
    input.baseStorageQuotaExpiresAt,
    input.grants,
    nowMs,
  );
  if (!latestExpiredAt) return null;
  const isExpiredOverQuota =
    input.effectiveQuotaBytes <= 0 || Math.max(0, Number(input.storageUsedBytes || 0)) > input.effectiveQuotaBytes;
  if (!isExpiredOverQuota) return null;
  return new Date(latestExpiredAt.getTime() + input.gracePeriodDays * DAY_MS);
}

/** 聚合当前用户的低积分阈值、永久/限时存储构成及即将到期预警信息，供前端统一提示。 */
export async function getUserQuotaAlertMeta(input: {
  lowBalanceThreshold?: number | null;
  storageUsedBytes: number;
  baseStorageQuotaBytes: number;
  baseStorageQuotaExpiresAt: Date | null;
  grants: Array<Pick<StorageGrantRow, "quotaBytes" | "expiresAt" | "status">>;
}): Promise<UserQuotaAlertMeta> {
  const [mailConfig, expiryPolicy] = await Promise.all([
    getPlatformMailConfig(),
    getPlatformStorageExpiryPolicy(),
  ]);
  const now = new Date();
  const nowMs = now.getTime();
  const currentSummary = resolveEffectiveStorageQuota(
    input.baseStorageQuotaBytes,
    input.baseStorageQuotaExpiresAt,
    input.grants,
    now,
  );
  const storageWarningDays = expiryPolicy.preExpiryWarnDays;
  const expiringAtDate = getEarliestPreExpiryWarningTimestamp(
    input.baseStorageQuotaBytes,
    input.baseStorageQuotaExpiresAt,
    input.grants,
    input.storageUsedBytes,
    nowMs,
    storageWarningDays * DAY_MS,
    false,
  );

  let storageExpiringBytes = 0;
  let storageRemainingAfterExpiryBytes: number | null = null;
  let storageExpiringWillExceed = false;
  if (expiringAtDate) {
    const afterExpiry = resolveEffectiveStorageQuota(
      input.baseStorageQuotaBytes,
      input.baseStorageQuotaExpiresAt,
      input.grants,
      expiringAtDate,
    );
    storageRemainingAfterExpiryBytes = afterExpiry.storageQuotaBytes;
    storageExpiringBytes = Math.max(0, currentSummary.storageQuotaBytes - afterExpiry.storageQuotaBytes);
    storageExpiringWillExceed = afterExpiry.storageQuotaBytes <= 0 || input.storageUsedBytes > afterExpiry.storageQuotaBytes;
  }

  const graceEndsAtDate = resolveStorageGraceEndsAt({
    storageUsedBytes: input.storageUsedBytes,
    effectiveQuotaBytes: currentSummary.storageQuotaBytes,
    baseStorageQuotaBytes: input.baseStorageQuotaBytes,
    baseStorageQuotaExpiresAt: input.baseStorageQuotaExpiresAt,
    grants: input.grants,
    gracePeriodDays: expiryPolicy.gracePeriodDays,
    nowMs,
  });

  return {
    lowBalanceThreshold: input.lowBalanceThreshold ?? mailConfig.lowBalanceThreshold,
    storageWarningDays,
    storageExpiringAt: expiringAtDate ? expiringAtDate.toISOString() : null,
    storageExpiringBytes,
    storageRemainingAfterExpiryBytes,
    storageExpiringWillExceed,
    storagePermanentBytes: currentSummary.permanentQuotaBytes,
    storageTimedBytes: currentSummary.timedQuotaBytes,
    storageTimedExpiresAt: currentSummary.earliestActiveExpiresAt ? currentSummary.earliestActiveExpiresAt.toISOString() : null,
    storageGracePeriodDays: expiryPolicy.gracePeriodDays,
    storageGraceEndsAt: graceEndsAtDate ? graceEndsAtDate.toISOString() : null,
    storageExpiryEnabled: expiryPolicy.enabled,
  };
}

/** 批量查询多个用户的存储资源包并聚合有效配额映射，避免列表接口产生 N+1 查询。 */
export async function getUsersStorageQuotaMap(userRows: UserBaseQuotaInput[], executor: DbExecutor = db) {
  const result = new Map<string, StorageQuotaSummary>();
  if (!userRows.length) return result;

  const userIds = Array.from(new Set(userRows.map((row) => row.id)));
  const grantRows = await executor.query.userStorageGrants.findMany({
    where: inArray(userStorageGrants.userId, userIds),
  });

  const grantsByUser = new Map<string, StorageGrantRow[]>();
  for (const grant of grantRows) {
    const list = grantsByUser.get(grant.userId);
    if (list) list.push(grant);
    else grantsByUser.set(grant.userId, [grant]);
  }

  const now = new Date();
  for (const row of userRows) {
    const summary = resolveEffectiveStorageQuota(
      row.storageQuotaBytes,
      row.storageQuotaExpiresAt,
      grantsByUser.get(row.id) || [],
      now,
    );
    result.set(row.id, summary);
  }
  return result;
}
