/** 平台全库异地 S3 备份与原子级灾备恢复引擎。 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { count, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";

import {
  aiBillingTasks,
  announcements,
  canvasProjects,
  creditLedger,
  creditWallets,
  db,
  emailVerificationCodes,
  inviteRebateRecords,
  mediaObjects,
  plans,
  redeemCodes,
  redeemRecords,
  sqlClient,
  systemSettings,
  userAssets,
  userSessions,
  userStorageGrants,
  userSubscriptions,
  users,
  workbenchLogs,
  type EmailCodePurpose,
  type MediaKind,
  type MediaStatus,
  type RedeemCodeKind,
  type StorageGrantSource,
  type StorageGrantStatus,
  type UserRole,
  type UserStatus,
  type UserWebdavConfig,
  type WorkbenchKind,
} from "../db/index.ts";
import { invalidateAnalyticsCache } from "./analytics.ts";
import { cleanupOrphanedProcessingTasks } from "./billing.ts";
import { decryptJson, encryptJson, encryptSecretValue, sha256Hex } from "./crypto.ts";
import { createS3Client, isS3NotFoundError } from "./s3.ts";
import {
  BACKUP_CONFIG_KEY,
  BACKUP_STATE_KEY,
  getPlatformBackupConfig,
  getPlatformBackupState,
  getS3StorageConfig,
  invalidateAllSettingsCache,
  isBackupS3Ready,
  normalizeBackupPrefix,
  savePlatformBackupState,
  type BackupRunKind,
  type PlatformBackupConfig,
  type PlatformBackupState,
  type S3Provider,
} from "./settings.ts";

export class BackupClientError extends Error {
  readonly status: 400 | 404 | 409;

  constructor(message: string, status: 400 | 404 | 409 = 400) {
    super(message);
    this.name = "BackupClientError";
    this.status = status;
  }
}

export type BackupS3Config = {
  provider: S3Provider;
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
};

export type RunningBackupTask = {
  kind: "backup" | "restore" | "delete";
  startedAt: string;
};

export type BackupItemKind = BackupRunKind | "unknown";

export type BackupHistoryItem = {
  key: string;
  filename: string;
  kind: BackupItemKind;
  encrypted: boolean;
  bytes: number;
  createdAt: string;
};

export type BackupTableName =
  | "plans"
  | "users"
  | "systemSettings"
  | "userSessions"
  | "userSubscriptions"
  | "creditWallets"
  | "creditLedger"
  | "aiBillingTasks"
  | "mediaObjects"
  | "canvasProjects"
  | "workbenchLogs"
  | "redeemCodes"
  | "announcements"
  | "emailVerificationCodes"
  | "inviteRebateRecords"
  | "userAssets"
  | "userStorageGrants"
  | "redeemRecords";

const BACKUP_TABLE_NAMES: readonly BackupTableName[] = [
  "plans",
  "users",
  "systemSettings",
  "userSessions",
  "userSubscriptions",
  "creditWallets",
  "creditLedger",
  "aiBillingTasks",
  "mediaObjects",
  "canvasProjects",
  "workbenchLogs",
  "redeemCodes",
  "announcements",
  "emailVerificationCodes",
  "inviteRebateRecords",
  "userAssets",
  "userStorageGrants",
  "redeemRecords",
];

type BackupPortableSecrets = {
  systemSettings: Record<string, unknown>;
  userWebdavPasswords: Record<string, string>;
};

export type BackupPayloadV1 = {
  format: "infinite-canvas-db-backup";
  schemaVersion: 1;
  createdAt: string;
  kind: BackupRunKind;
  note: string;
  sourceStorageBucket: string;
  counts: Record<BackupTableName, number>;
  tables: Record<BackupTableName, Array<Record<string, unknown>>>;
  portableSecrets: BackupPortableSecrets;
};

type BackupEnvelopeV1 =
  | {
      magic: "infinite-canvas-backup";
      version: 1;
      payloadSha256: string;
      encrypted: false;
      payloadGzipBase64: string;
    }
  | {
      magic: "infinite-canvas-backup";
      version: 1;
      payloadSha256: string;
      encrypted: true;
      kdf: "scrypt";
      cipher: "aes-256-gcm";
      saltBase64: string;
      ivBase64: string;
      tagBase64: string;
      ciphertextBase64: string;
    };

export type RestoreResult = {
  ok: true;
  source: string;
  restoredAt: string;
  preRestoreSnapshotKey: string | null;
  counts: Record<BackupTableName, number>;
  totalRows: number;
  sourceStorageBucket: string;
  currentStorageBucket: string;
  bucketMismatchWarning: string | null;
  reloginRequired: boolean;
};

const BACKUP_ADVISORY_LOCK_KEY = 847291053;
const MAX_GUNZIP_BYTES = 1024 * 1024 * 1024;
const MAX_LIST_ITEMS = 500;
const INSERT_BATCH_SIZE = 500;
const BACKUP_FILENAME_RE = /^backup-\d{8}-\d{6}-(manual|scheduled|pre_restore)-(enc|plain)-[A-Za-z0-9_-]+\.json\.gz$/;

let backupTaskInFlight: RunningBackupTask | null = null;
let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let schedulerInitTimer: ReturnType<typeof setTimeout> | null = null;

/** 返回当前进程内正在执行的备份/恢复/删除任务状态。 */
export function getRunningBackupTask(): RunningBackupTask | null {
  return backupTaskInFlight;
}

async function withBackupTaskLock<T>(
  kind: RunningBackupTask["kind"],
  options: { skipIfLocked?: boolean },
  fn: () => Promise<T>,
): Promise<T | null> {
  if (backupTaskInFlight) {
    if (options.skipIfLocked) return null;
    throw new BackupClientError("当前已有备份或恢复任务正在进行，请稍候再试", 409);
  }
  backupTaskInFlight = { kind, startedAt: new Date().toISOString() };
  let reserved: Awaited<ReturnType<typeof sqlClient.reserve>> | null = null;
  let advisoryLocked = false;
  try {
    reserved = await sqlClient.reserve();
    const lockRows = await reserved`SELECT pg_try_advisory_lock(${BACKUP_ADVISORY_LOCK_KEY}) AS locked`;
    advisoryLocked = Boolean((lockRows[0] as { locked?: boolean } | undefined)?.locked);
    if (!advisoryLocked) {
      if (options.skipIfLocked) return null;
      throw new BackupClientError("当前已有备份或恢复任务正在进行，请稍候再试", 409);
    }
    return await fn();
  } finally {
    if (reserved && advisoryLocked) {
      await reserved`SELECT pg_advisory_unlock(${BACKUP_ADVISORY_LOCK_KEY})`.catch(() => undefined);
    }
    if (reserved) {
      try {
        reserved.release();
      } catch {
        // ignore release failure
      }
    }
    backupTaskInFlight = null;
  }
}

async function withBackupS3Client<T>(config: BackupS3Config, fn: (client: S3Client) => Promise<T>): Promise<T> {
  const client = createS3Client({
    provider: config.provider,
    endpoint: config.endpoint,
    region: config.region,
    bucket: config.bucket,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    forcePathStyle: config.forcePathStyle,
    publicBaseUrl: "",
  });
  try {
    return await fn(client);
  } finally {
    try {
      client.destroy();
    } catch {
      // ignore destroy error
    }
  }
}

/** 严格校验云端备份对象 Key，阻止路径穿越、空文件名或越界访问。 */
export function isValidBackupKey(key: string, prefix: string): boolean {
  if (!key || key.includes("..") || key.includes("//") || key.includes("\\")) return false;
  if (/[\u0000-\u001F\u007F]/.test(key)) return false;
  const normalizedPrefix = normalizeBackupPrefix(prefix);
  const expectedStart = `${normalizedPrefix}/`;
  if (!key.startsWith(expectedStart) || !key.endsWith(".json.gz")) return false;
  const rel = key.slice(expectedStart.length);
  if (!rel || rel.startsWith("/") || rel.endsWith("/")) return false;
  const filename = rel.slice(rel.lastIndexOf("/") + 1);
  return filename.length > ".json.gz".length;
}

/** 探针式验证异地备份 S3 桶的访问、写入、读取、列表与删除权限。 */
export async function testBackupS3Connection(config: BackupS3Config, prefix: string): Promise<void> {
  const normalizedPrefix = normalizeBackupPrefix(prefix);
  const probeKey = `${normalizedPrefix}/.infinite-canvas-backup-probe-${nanoid(8)}.txt`;
  await withBackupS3Client(config, async (client) => {
    await client.send(new HeadBucketCommand({ Bucket: config.bucket }));
    let probeUploaded = false;
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: probeKey,
          Body: "infinite-canvas backup probe",
          ContentType: "text/plain",
        }),
      );
      probeUploaded = true;
      await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: probeKey }));
      await client.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: `${normalizedPrefix}/`,
          MaxKeys: 1,
        }),
      );
      await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: probeKey }));
      probeUploaded = false;
    } finally {
      if (probeUploaded) {
        await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: probeKey })).catch(() => undefined);
      }
    }
  });
}

async function listAllBackupS3Objects(config: BackupS3Config, prefix: string): Promise<BackupHistoryItem[]> {
  const normalizedPrefix = normalizeBackupPrefix(prefix);
  const listPrefix = `${normalizedPrefix}/`;
  const collected: Array<BackupHistoryItem & { _ts: number }> = [];

  await withBackupS3Client(config, async (client) => {
    let continuationToken: string | undefined;
    do {
      const res = await client.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: listPrefix,
          ContinuationToken: continuationToken,
        }),
      );
      for (const obj of res.Contents || []) {
        const key = obj.Key || "";
        if (!key.endsWith(".json.gz") || !isValidBackupKey(key, normalizedPrefix)) continue;
        const filename = key.slice(key.lastIndexOf("/") + 1);
        const match = filename.match(BACKUP_FILENAME_RE);
        const kind: BackupItemKind = match ? (match[1] as BackupRunKind) : "unknown";
        const encrypted = match ? match[2] === "enc" : false;
        const ts = obj.LastModified ? obj.LastModified.getTime() : 0;
        collected.push({
          key,
          filename,
          kind,
          encrypted,
          bytes: Number(obj.Size ?? 0),
          createdAt: obj.LastModified ? obj.LastModified.toISOString() : new Date(0).toISOString(),
          _ts: ts,
        });
      }
      continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (continuationToken);
  });

  collected.sort((a, b) => {
    if (b._ts !== a._ts) return b._ts - a._ts;
    return b.key.localeCompare(a.key);
  });

  return collected.map(({ _ts: _, ...item }) => item);
}

/** 列出异地备份桶中的历史归档（按时间倒序，最多返回 500 条并标记是否截断）。 */
export async function listBackupS3Objects(
  config: BackupS3Config,
  prefix: string,
): Promise<{ items: BackupHistoryItem[]; truncated: boolean }> {
  const all = await listAllBackupS3Objects(config, prefix);
  return {
    items: all.slice(0, MAX_LIST_ITEMS),
    truncated: all.length > MAX_LIST_ITEMS,
  };
}

/** 从异地备份桶下载指定 Key 的完整字节流；不存在时抛出 404 错误。 */
export async function getBackupS3Bytes(config: BackupS3Config, key: string): Promise<Buffer> {
  return withBackupS3Client(config, async (client) => {
    try {
      const res = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
      if (!res.Body) {
        throw new BackupClientError("指定的云端备份文件不存在", 404);
      }
      return Buffer.from(await res.Body.transformToByteArray());
    } catch (err) {
      if (isS3NotFoundError(err)) {
        throw new BackupClientError("指定的云端备份文件不存在", 404);
      }
      throw err;
    }
  });
}

/** 上传备份归档 Buffer 至异地 S3 桶。 */
export async function putBackupS3Object(config: BackupS3Config, key: string, body: Buffer): Promise<void> {
  await withBackupS3Client(config, async (client) => {
    await client.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: key,
        Body: body,
        ContentType: "application/gzip",
      }),
    );
  });
}

/** 从异地 S3 桶删除指定备份对象（对象不存在时视为已删除）。 */
export async function deleteBackupS3Object(config: BackupS3Config, key: string): Promise<void> {
  await withBackupS3Client(config, async (client) => {
    try {
      await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
    } catch (err) {
      if (isS3NotFoundError(err)) return;
      throw err;
    }
  });
}

function formatBeijingFilenameStamp(date = new Date()): string {
  const bj = new Date(date.getTime() + 8 * 3600_000);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return `${bj.getUTCFullYear()}${pad2(bj.getUTCMonth() + 1)}${pad2(bj.getUTCDate())}-${pad2(bj.getUTCHours())}${pad2(bj.getUTCMinutes())}${pad2(bj.getUTCSeconds())}`;
}

async function exportConsistentDatabasePayload(kind: BackupRunKind, note: string): Promise<BackupPayloadV1> {
  const sourceStorageBucket = (await getS3StorageConfig())?.bucket || "";
  const createdAt = new Date().toISOString();

  const exported = await db.transaction(async (tx) => {
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
    const plansRows = await tx.select().from(plans);
    const usersRows = await tx.select().from(users);
    const systemSettingsRows = (await tx.select().from(systemSettings)).filter(
      (row) => row.key !== BACKUP_CONFIG_KEY && row.key !== BACKUP_STATE_KEY,
    );
    const userSessionsRows = await tx.select().from(userSessions);
    const userSubscriptionsRows = await tx.select().from(userSubscriptions);
    const creditWalletsRows = await tx.select().from(creditWallets);
    const creditLedgerRows = await tx.select().from(creditLedger);
    const aiBillingTasksRows = await tx.select().from(aiBillingTasks);
    const mediaObjectsRows = await tx.select().from(mediaObjects);
    const canvasProjectsRows = await tx.select().from(canvasProjects);
    const workbenchLogsRows = await tx.select().from(workbenchLogs);
    const redeemCodesRows = await tx.select().from(redeemCodes);
    const announcementsRows = await tx.select().from(announcements);
    const emailVerificationCodesRows = await tx.select().from(emailVerificationCodes);
    const inviteRebateRecordsRows = await tx.select().from(inviteRebateRecords);
    const userAssetsRows = await tx.select().from(userAssets);
    const userStorageGrantsRows = await tx.select().from(userStorageGrants);
    const redeemRecordsRows = await tx.select().from(redeemRecords);

    return {
      plans: plansRows,
      users: usersRows,
      systemSettings: systemSettingsRows,
      userSessions: userSessionsRows,
      userSubscriptions: userSubscriptionsRows,
      creditWallets: creditWalletsRows,
      creditLedger: creditLedgerRows,
      aiBillingTasks: aiBillingTasksRows,
      mediaObjects: mediaObjectsRows,
      canvasProjects: canvasProjectsRows,
      workbenchLogs: workbenchLogsRows,
      redeemCodes: redeemCodesRows,
      announcements: announcementsRows,
      emailVerificationCodes: emailVerificationCodesRows,
      inviteRebateRecords: inviteRebateRecordsRows,
      userAssets: userAssetsRows,
      userStorageGrants: userStorageGrantsRows,
      redeemRecords: redeemRecordsRows,
    };
  });

  const systemSecrets: Record<string, unknown> = {};
  for (const row of exported.systemSettings) {
    if (!row.encryptedSecret) continue;
    try {
      systemSecrets[row.key] = decryptJson<unknown>(row.encryptedSecret);
    } catch {
      // 跳过密钥损坏或非当前主密钥加密的配置项
    }
  }

  const userWebdavPasswords: Record<string, string> = {};
  for (const row of exported.users) {
    const rawPwd = row.webdavConfig?.password;
    if (!rawPwd) continue;
    if (rawPwd.startsWith("enc:v1:")) {
      try {
        const decrypted = decryptJson<{ v?: string }>(rawPwd.slice("enc:v1:".length)).v || "";
        if (decrypted) {
          userWebdavPasswords[row.id] = decrypted;
        }
      } catch {
        // 跳过无法解密的用户 WebDAV 密码
      }
    } else {
      userWebdavPasswords[row.id] = rawPwd;
    }
  }

  const counts = {
    plans: exported.plans.length,
    users: exported.users.length,
    systemSettings: exported.systemSettings.length,
    userSessions: exported.userSessions.length,
    userSubscriptions: exported.userSubscriptions.length,
    creditWallets: exported.creditWallets.length,
    creditLedger: exported.creditLedger.length,
    aiBillingTasks: exported.aiBillingTasks.length,
    mediaObjects: exported.mediaObjects.length,
    canvasProjects: exported.canvasProjects.length,
    workbenchLogs: exported.workbenchLogs.length,
    redeemCodes: exported.redeemCodes.length,
    announcements: exported.announcements.length,
    emailVerificationCodes: exported.emailVerificationCodes.length,
    inviteRebateRecords: exported.inviteRebateRecords.length,
    userAssets: exported.userAssets.length,
    userStorageGrants: exported.userStorageGrants.length,
    redeemRecords: exported.redeemRecords.length,
  } satisfies Record<BackupTableName, number>;

  return {
    format: "infinite-canvas-db-backup",
    schemaVersion: 1,
    createdAt,
    kind,
    note,
    sourceStorageBucket,
    counts,
    tables: exported as unknown as Record<BackupTableName, Array<Record<string, unknown>>>,
    portableSecrets: {
      systemSettings: systemSecrets,
      userWebdavPasswords,
    },
  };
}

function buildBackupArchiveBuffer(payload: BackupPayloadV1, encryptionPassphrase: string): { buffer: Buffer; encrypted: boolean } {
  const innerJson = JSON.stringify(payload);
  const payloadSha256 = sha256Hex(innerJson);
  const compressedInner = gzipSync(Buffer.from(innerJson, "utf8"));
  const passphrase = encryptionPassphrase.trim();

  let envelope: BackupEnvelopeV1;
  if (passphrase) {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = scryptSync(passphrase, salt, 32);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(compressedInner), cipher.final()]);
    const tag = cipher.getAuthTag();
    envelope = {
      magic: "infinite-canvas-backup",
      version: 1,
      payloadSha256,
      encrypted: true,
      kdf: "scrypt",
      cipher: "aes-256-gcm",
      saltBase64: salt.toString("base64"),
      ivBase64: iv.toString("base64"),
      tagBase64: tag.toString("base64"),
      ciphertextBase64: ciphertext.toString("base64"),
    };
  } else {
    envelope = {
      magic: "infinite-canvas-backup",
      version: 1,
      payloadSha256,
      encrypted: false,
      payloadGzipBase64: compressedInner.toString("base64"),
    };
  }

  return {
    buffer: gzipSync(Buffer.from(JSON.stringify(envelope), "utf8")),
    encrypted: Boolean(passphrase),
  };
}

async function pruneOldScheduledBackups(config: PlatformBackupConfig): Promise<string | null> {
  const all = await listAllBackupS3Objects(config, config.prefix);
  const scheduled = all.filter((item) => item.kind === "scheduled");
  const expired = scheduled.slice(config.keepCount);
  if (expired.length === 0) return null;

  const errors: string[] = [];
  for (const item of expired) {
    try {
      await deleteBackupS3Object(config, item.key);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (errors.length > 0) {
    return `已保留最新 ${config.keepCount} 份定时备份，但清理 ${errors.length} 份过期定时备份失败：${errors[0]}`;
  }
  return null;
}

async function createAndUploadSnapshot(params: {
  config: PlatformBackupConfig;
  kind: BackupRunKind;
  note: string;
}): Promise<{
  item: BackupHistoryItem;
  counts: Record<BackupTableName, number>;
  totalRows: number;
  cleanupWarning: string | null;
}> {
  const { config, kind, note } = params;
  const now = new Date();
  const prefix = normalizeBackupPrefix(config.prefix);
  const payload = await exportConsistentDatabasePayload(kind, note);
  const { buffer, encrypted } = buildBackupArchiveBuffer(payload, config.encryptionPassphrase);
  const filename = `backup-${formatBeijingFilenameStamp(now)}-${kind}-${encrypted ? "enc" : "plain"}-${nanoid(8)}.json.gz`;
  const key = `${prefix}/${filename}`;

  await putBackupS3Object(config, key, buffer);

  let cleanupWarning: string | null = null;
  if (kind === "scheduled" || kind === "manual") {
    try {
      cleanupWarning = await pruneOldScheduledBackups(config);
    } catch (err) {
      cleanupWarning = `清理过期定时备份失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const totalRows = BACKUP_TABLE_NAMES.reduce((sum, name) => sum + payload.counts[name], 0);
  const item: BackupHistoryItem = {
    key,
    filename,
    kind,
    encrypted,
    bytes: buffer.byteLength,
    createdAt: payload.createdAt,
  };

  return { item, counts: payload.counts, totalRows, cleanupWarning };
}

/** 立即创建一份全库一致性快照并上传至异地备份 S3 桶。 */
export async function runBackupToS3(params: {
  kind: "manual" | "scheduled";
  note?: string;
  skipIfLocked?: boolean;
}): Promise<{
  ok: true;
  item: BackupHistoryItem;
  counts: Record<BackupTableName, number>;
  totalRows: number;
  cleanupWarning: string | null;
} | null> {
  const config = await getPlatformBackupConfig();
  if (!isBackupS3Ready(config)) {
    throw new BackupClientError("请先完善并保存异地备份 S3 配置", 400);
  }

  return withBackupTaskLock("backup", { skipIfLocked: params.skipIfLocked }, async () => {
    const runIso = new Date().toISOString();
    try {
      const result = await createAndUploadSnapshot({
        config,
        kind: params.kind,
        note: (params.note ?? "").trim().slice(0, 200),
      });
      await savePlatformBackupState({
        lastBackupAt: result.item.createdAt,
        lastBackupKind: params.kind,
        lastBackupKey: result.item.key,
        lastBackupBytes: result.item.bytes,
        ...(params.kind === "scheduled" ? { lastScheduledRunAt: runIso } : {}),
        lastStatus: "success",
        lastError: null,
        lastCleanupWarning: result.cleanupWarning,
      });
      return { ok: true as const, ...result };
    } catch (err) {
      const message = err instanceof Error ? err.message : "备份执行失败";
      await savePlatformBackupState({
        ...(params.kind === "scheduled" ? { lastScheduledRunAt: runIso } : {}),
        lastStatus: "failed",
        lastError: message,
      }).catch(() => undefined);
      throw err;
    }
  });
}

/** 下载指定的云端备份文件字节流。 */
export async function downloadBackupFromS3(key: string): Promise<{ filename: string; buffer: Buffer }> {
  const config = await getPlatformBackupConfig();
  if (!isBackupS3Ready(config)) {
    throw new BackupClientError("请先配置异地备份 S3 存储", 400);
  }
  if (!isValidBackupKey(key, config.prefix)) {
    throw new BackupClientError("非法的备份文件路径", 400);
  }
  const buffer = await getBackupS3Bytes(config, key);
  const filename = key.slice(key.lastIndexOf("/") + 1);
  return { filename, buffer };
}

/** 删除指定的云端备份文件（受全局并发锁保护）。 */
export async function deleteBackupFromS3(key: string): Promise<void> {
  const config = await getPlatformBackupConfig();
  if (!isBackupS3Ready(config)) {
    throw new BackupClientError("请先配置异地备份 S3 存储", 400);
  }
  if (!isValidBackupKey(key, config.prefix)) {
    throw new BackupClientError("非法的备份文件路径", 400);
  }
  await withBackupTaskLock("delete", {}, async () => {
    await deleteBackupS3Object(config, key);
  });
}

function parseRequiredDate(value: unknown, context: string): Date {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  throw new BackupClientError(`备份数据时间字段无效（${context}）`, 400);
}

function parseNullableDate(value: unknown, context: string): Date | null {
  if (value === null || value === undefined || value === "") return null;
  return parseRequiredDate(value, context);
}

function parseSafeInt(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return fallback;
}

function parseSafeFloat(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function parseNullableInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

function parseNullableFloat(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseRequiredString(value: unknown, context: string): string {
  if (typeof value === "string" && value.length > 0) return value;
  throw new BackupClientError(`备份数据缺少必填字段（${context}）`, 400);
}

function parseNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseJsonObject<T extends Record<string, unknown>>(value: unknown, fallback: T): T {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as T;
  return fallback;
}

function parseJsonArray<T = unknown>(value: unknown, fallback: T[] = []): T[] {
  return Array.isArray(value) ? (value as T[]) : fallback;
}

function parseAndValidateBackupArchive(
  fileBuffer: Buffer,
  decryptionPassphrase?: string,
  fallbackPassphrase?: string,
): BackupPayloadV1 {
  let outerJsonBuf: Buffer;
  try {
    outerJsonBuf = gunzipSync(fileBuffer, { maxOutputLength: MAX_GUNZIP_BYTES });
  } catch {
    throw new BackupClientError("备份文件格式无效或已损坏（无法解压外层归档）", 400);
  }

  let envelope: BackupEnvelopeV1;
  try {
    envelope = JSON.parse(outerJsonBuf.toString("utf8")) as BackupEnvelopeV1;
  } catch {
    throw new BackupClientError("备份文件头部 JSON 解析失败", 400);
  }

  if (!envelope || typeof envelope !== "object" || envelope.magic !== "infinite-canvas-backup" || envelope.version !== 1) {
    throw new BackupClientError("不支持的备份文件格式或版本号", 400);
  }
  if (typeof envelope.payloadSha256 !== "string" || !envelope.payloadSha256) {
    throw new BackupClientError("备份文件缺少完整性校验摘要", 400);
  }

  let compressedInner: Buffer;
  if (envelope.encrypted) {
    const passphrase = (decryptionPassphrase ?? "").trim() || (fallbackPassphrase ?? "").trim();
    if (!passphrase) {
      throw new BackupClientError("该备份文件已加密，请填写解密口令后再恢复", 400);
    }
    if (
      envelope.kdf !== "scrypt" ||
      envelope.cipher !== "aes-256-gcm" ||
      typeof envelope.saltBase64 !== "string" ||
      typeof envelope.ivBase64 !== "string" ||
      typeof envelope.tagBase64 !== "string" ||
      typeof envelope.ciphertextBase64 !== "string"
    ) {
      throw new BackupClientError("加密备份元数据格式无效", 400);
    }
    try {
      const salt = Buffer.from(envelope.saltBase64, "base64");
      const iv = Buffer.from(envelope.ivBase64, "base64");
      const tag = Buffer.from(envelope.tagBase64, "base64");
      const ciphertext = Buffer.from(envelope.ciphertextBase64, "base64");
      const key = scryptSync(passphrase, salt, 32);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      compressedInner = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new BackupClientError("备份解密失败，请确认解密口令是否正确", 400);
    }
  } else {
    if (typeof envelope.payloadGzipBase64 !== "string" || !envelope.payloadGzipBase64) {
      throw new BackupClientError("备份文件缺少内层数据负载", 400);
    }
    compressedInner = Buffer.from(envelope.payloadGzipBase64, "base64");
  }

  let innerJson: string;
  try {
    innerJson = gunzipSync(compressedInner, { maxOutputLength: MAX_GUNZIP_BYTES }).toString("utf8");
  } catch {
    throw new BackupClientError("备份内层数据解压失败，文件可能已损坏", 400);
  }

  if (sha256Hex(innerJson) !== envelope.payloadSha256) {
    throw new BackupClientError("备份数据 SHA-256 校验失败，文件可能已损坏或被篡改", 400);
  }

  let payload: BackupPayloadV1;
  try {
    payload = JSON.parse(innerJson) as BackupPayloadV1;
  } catch {
    throw new BackupClientError("备份内层 JSON 解析失败", 400);
  }

  if (
    !payload ||
    typeof payload !== "object" ||
    payload.format !== "infinite-canvas-db-backup" ||
    payload.schemaVersion !== 1 ||
    !payload.tables ||
    typeof payload.tables !== "object" ||
    !payload.counts ||
    typeof payload.counts !== "object"
  ) {
    throw new BackupClientError("备份数据结构无效或 schemaVersion 不受支持", 400);
  }

  for (const tableName of BACKUP_TABLE_NAMES) {
    const rows = payload.tables[tableName];
    if (!Array.isArray(rows)) {
      throw new BackupClientError(`备份文件缺少数据表 ${tableName}`, 400);
    }
    if (typeof payload.counts[tableName] !== "number" || payload.counts[tableName] !== rows.length) {
      throw new BackupClientError(`备份文件数据表 ${tableName} 行数校验不匹配`, 400);
    }
  }

  return payload;
}

function assertFkExists(set: Set<string>, value: unknown, context: string): string {
  const id = parseRequiredString(value, context);
  if (!set.has(id)) {
    throw new BackupClientError(`备份数据外键引用缺失（${context}: ${id}）`, 400);
  }
  return id;
}

function sanitizeNullableFk(set: Set<string>, value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  return set.has(value) ? value : null;
}

function buildNormalizedRestoreRows(payload: BackupPayloadV1) {
  const portableSystemSecrets =
    payload.portableSecrets?.systemSettings && typeof payload.portableSecrets.systemSettings === "object"
      ? payload.portableSecrets.systemSettings
      : {};
  const portableUserWebdavPasswords =
    payload.portableSecrets?.userWebdavPasswords && typeof payload.portableSecrets.userWebdavPasswords === "object"
      ? payload.portableSecrets.userWebdavPasswords
      : {};

  const planRows: Array<typeof plans.$inferInsert> = payload.tables.plans.map((r, idx) => ({
    id: parseRequiredString(r.id, `plans[${idx}].id`),
    code: parseRequiredString(r.code, `plans[${idx}].code`),
    name: parseRequiredString(r.name, `plans[${idx}].name`),
    description: typeof r.description === "string" ? r.description : "",
    priceCents: parseSafeInt(r.priceCents, 0),
    durationDays: parseNullableInt(r.durationDays),
    storageQuotaBytes: parseSafeInt(r.storageQuotaBytes, 0),
    monthlyCredits: parseSafeInt(r.monthlyCredits, 0),
    features: parseJsonObject<Record<string, unknown>>(r.features, {}),
    isDefault: Boolean(r.isDefault),
    isActive: r.isActive === undefined ? true : Boolean(r.isActive),
    sortOrder: parseSafeInt(r.sortOrder, 0),
    createdAt: parseRequiredDate(r.createdAt, `plans[${idx}].createdAt`),
    updatedAt: parseRequiredDate(r.updatedAt, `plans[${idx}].updatedAt`),
  }));
  const restoredPlanIds = new Set(planRows.map((r) => r.id));

  const userRowsRaw: Array<typeof users.$inferInsert> = payload.tables.users.map((r, idx) => {
    const id = parseRequiredString(r.id, `users[${idx}].id`);
    let webdavConfig: UserWebdavConfig | null = null;
    if (r.webdavConfig && typeof r.webdavConfig === "object" && !Array.isArray(r.webdavConfig)) {
      const cloned = { ...(r.webdavConfig as UserWebdavConfig) };
      const portablePwd = portableUserWebdavPasswords[id];
      if (typeof portablePwd === "string" && portablePwd.length > 0) {
        cloned.password = encryptSecretValue(portablePwd);
      } else if (typeof cloned.password === "string" && cloned.password && !cloned.password.startsWith("enc:v1:")) {
        cloned.password = encryptSecretValue(cloned.password);
      }
      webdavConfig = cloned;
    }

    return {
      id,
      username: parseRequiredString(r.username, `users[${idx}].username`),
      email: parseNullableString(r.email),
      emailVerifiedAt: parseNullableDate(r.emailVerifiedAt, `users[${idx}].emailVerifiedAt`),
      passwordHash: parseRequiredString(r.passwordHash, `users[${idx}].passwordHash`),
      displayName: typeof r.displayName === "string" ? r.displayName : "",
      avatarUrl: typeof r.avatarUrl === "string" ? r.avatarUrl : "",
      role: (r.role === "admin" ? "admin" : "user") as UserRole,
      status: (r.status === "disabled" ? "disabled" : "active") as UserStatus,
      storageUsedBytes: parseSafeInt(r.storageUsedBytes, 0),
      storageQuotaBytes: parseSafeInt(r.storageQuotaBytes, 0),
      storageQuotaExpiresAt: parseNullableDate(r.storageQuotaExpiresAt, `users[${idx}].storageQuotaExpiresAt`),
      storagePreExpiryWarnedFor: parseNullableDate(r.storagePreExpiryWarnedFor, `users[${idx}].storagePreExpiryWarnedFor`),
      storageExpiredWarnedFor: parseNullableDate(r.storageExpiredWarnedFor, `users[${idx}].storageExpiredWarnedFor`),
      storageCleanedAt: parseNullableDate(r.storageCleanedAt, `users[${idx}].storageCleanedAt`),
      webdavConfig,
      lowBalanceAlertEnabled:
        r.lowBalanceAlertEnabled === null || r.lowBalanceAlertEnabled === undefined
          ? null
          : Boolean(r.lowBalanceAlertEnabled),
      lowBalanceThreshold: parseNullableFloat(r.lowBalanceThreshold),
      lowBalanceAlertedAt: parseNullableDate(r.lowBalanceAlertedAt, `users[${idx}].lowBalanceAlertedAt`),
      inviteCode: parseNullableString(r.inviteCode),
      invitedByUserId: parseNullableString(r.invitedByUserId),
      lastLoginAt: parseNullableDate(r.lastLoginAt, `users[${idx}].lastLoginAt`),
      createdAt: parseRequiredDate(r.createdAt, `users[${idx}].createdAt`),
      updatedAt: parseRequiredDate(r.updatedAt, `users[${idx}].updatedAt`),
    };
  });
  const restoredUserIds = new Set(userRowsRaw.map((r) => r.id));
  const userRows = userRowsRaw.map((r) => ({
    ...r,
    invitedByUserId: sanitizeNullableFk(restoredUserIds, r.invitedByUserId),
  }));

  const systemSettingsRows: Array<typeof systemSettings.$inferInsert> = [];
  for (let idx = 0; idx < payload.tables.systemSettings.length; idx += 1) {
    const r = payload.tables.systemSettings[idx]!;
    const key = parseRequiredString(r.key, `systemSettings[${idx}].key`);
    if (key === BACKUP_CONFIG_KEY || key === BACKUP_STATE_KEY) continue;
    const hasPortableSecret = Object.prototype.hasOwnProperty.call(portableSystemSecrets, key);
    const encryptedSecret = hasPortableSecret
      ? encryptJson(portableSystemSecrets[key])
      : parseNullableString(r.encryptedSecret);
    systemSettingsRows.push({
      key,
      value: parseJsonObject<Record<string, unknown>>(r.value, {}),
      encryptedSecret,
      updatedBy: sanitizeNullableFk(restoredUserIds, r.updatedBy),
      updatedAt: parseRequiredDate(r.updatedAt, `systemSettings[${idx}].updatedAt`),
    });
  }

  const userSessionsRows: Array<typeof userSessions.$inferInsert> = payload.tables.userSessions.map((r, idx) => ({
    id: parseRequiredString(r.id, `userSessions[${idx}].id`),
    userId: assertFkExists(restoredUserIds, r.userId, `userSessions[${idx}].userId`),
    refreshTokenHash: parseRequiredString(r.refreshTokenHash, `userSessions[${idx}].refreshTokenHash`),
    userAgent: typeof r.userAgent === "string" ? r.userAgent : "",
    ip: typeof r.ip === "string" ? r.ip : "",
    expiresAt: parseRequiredDate(r.expiresAt, `userSessions[${idx}].expiresAt`),
    revokedAt: parseNullableDate(r.revokedAt, `userSessions[${idx}].revokedAt`),
    createdAt: parseRequiredDate(r.createdAt, `userSessions[${idx}].createdAt`),
  }));

  const userSubscriptionsRows: Array<typeof userSubscriptions.$inferInsert> = payload.tables.userSubscriptions.map(
    (r, idx) => ({
      id: parseRequiredString(r.id, `userSubscriptions[${idx}].id`),
      userId: assertFkExists(restoredUserIds, r.userId, `userSubscriptions[${idx}].userId`),
      planId: assertFkExists(restoredPlanIds, r.planId, `userSubscriptions[${idx}].planId`),
      status: typeof r.status === "string" && r.status ? r.status : "active",
      startedAt: parseRequiredDate(r.startedAt, `userSubscriptions[${idx}].startedAt`),
      expiresAt: parseNullableDate(r.expiresAt, `userSubscriptions[${idx}].expiresAt`),
      createdAt: parseRequiredDate(r.createdAt, `userSubscriptions[${idx}].createdAt`),
    }),
  );

  const creditWalletsRows: Array<typeof creditWallets.$inferInsert> = payload.tables.creditWallets.map((r, idx) => ({
    userId: assertFkExists(restoredUserIds, r.userId, `creditWallets[${idx}].userId`),
    balance: parseSafeFloat(r.balance, 0),
    updatedAt: parseRequiredDate(r.updatedAt, `creditWallets[${idx}].updatedAt`),
  }));

  const creditLedgerRows: Array<typeof creditLedger.$inferInsert> = payload.tables.creditLedger.map((r, idx) => ({
    id: parseRequiredString(r.id, `creditLedger[${idx}].id`),
    userId: assertFkExists(restoredUserIds, r.userId, `creditLedger[${idx}].userId`),
    delta: parseSafeFloat(r.delta, 0),
    balanceAfter: parseSafeFloat(r.balanceAfter, 0),
    reservedCredits: parseSafeFloat(r.reservedCredits, 0),
    reservationExpiresAt: parseNullableDate(r.reservationExpiresAt, `creditLedger[${idx}].reservationExpiresAt`),
    reason: typeof r.reason === "string" ? r.reason : "",
    refId: parseNullableString(r.refId),
    meta: parseJsonObject<Record<string, unknown>>(r.meta, {}),
    createdAt: parseRequiredDate(r.createdAt, `creditLedger[${idx}].createdAt`),
  }));

  const aiBillingTasksRows: Array<typeof aiBillingTasks.$inferInsert> = payload.tables.aiBillingTasks.map((r, idx) => ({
    id: parseRequiredString(r.id, `aiBillingTasks[${idx}].id`),
    userId: assertFkExists(restoredUserIds, r.userId, `aiBillingTasks[${idx}].userId`),
    channelId: typeof r.channelId === "string" ? r.channelId : "",
    model: typeof r.model === "string" ? r.model : "",
    taskId: parseRequiredString(r.taskId, `aiBillingTasks[${idx}].taskId`),
    chargedCredits: parseSafeFloat(r.chargedCredits, 0),
    status: (r.status === "completed" || r.status === "refunded" ? r.status : "pending") as
      | "pending"
      | "completed"
      | "refunded",
    createdAt: parseRequiredDate(r.createdAt, `aiBillingTasks[${idx}].createdAt`),
    updatedAt: parseRequiredDate(r.updatedAt, `aiBillingTasks[${idx}].updatedAt`),
  }));

  const mediaObjectsRows: Array<typeof mediaObjects.$inferInsert> = payload.tables.mediaObjects.map((r, idx) => ({
    id: parseRequiredString(r.id, `mediaObjects[${idx}].id`),
    userId: assertFkExists(restoredUserIds, r.userId, `mediaObjects[${idx}].userId`),
    bucket: typeof r.bucket === "string" ? r.bucket : "",
    objectKey: parseRequiredString(r.objectKey, `mediaObjects[${idx}].objectKey`),
    kind: (r.kind === "image" || r.kind === "video" || r.kind === "audio" ? r.kind : "file") as MediaKind,
    mimeType: typeof r.mimeType === "string" && r.mimeType ? r.mimeType : "application/octet-stream",
    bytes: parseSafeInt(r.bytes, 0),
    width: parseNullableInt(r.width),
    height: parseNullableInt(r.height),
    durationMs: parseNullableInt(r.durationMs),
    sourceType: typeof r.sourceType === "string" && r.sourceType ? r.sourceType : "upload",
    status: (r.status === "active" || r.status === "deleted" ? r.status : "pending") as MediaStatus,
    meta: parseJsonObject<Record<string, unknown>>(r.meta, {}),
    createdAt: parseRequiredDate(r.createdAt, `mediaObjects[${idx}].createdAt`),
  }));
  const restoredMediaIds = new Set(mediaObjectsRows.map((r) => r.id));

  const canvasProjectsRows: Array<typeof canvasProjects.$inferInsert> = payload.tables.canvasProjects.map((r, idx) => ({
    id: parseRequiredString(r.id, `canvasProjects[${idx}].id`),
    userId: assertFkExists(restoredUserIds, r.userId, `canvasProjects[${idx}].userId`),
    title: typeof r.title === "string" ? r.title : "",
    nodes: parseJsonArray(r.nodes, []),
    connections: parseJsonArray(r.connections, []),
    chatSessions: parseJsonArray(r.chatSessions, []),
    activeChatId: parseNullableString(r.activeChatId),
    backgroundMode: typeof r.backgroundMode === "string" && r.backgroundMode ? r.backgroundMode : "lines",
    showImageInfo: Boolean(r.showImageInfo),
    viewport: parseJsonObject<{ x: number; y: number; k: number }>(r.viewport, { x: 0, y: 0, k: 1 }),
    version: parseSafeInt(r.version, 1),
    deletedAt: parseNullableDate(r.deletedAt, `canvasProjects[${idx}].deletedAt`),
    createdAt: parseRequiredDate(r.createdAt, `canvasProjects[${idx}].createdAt`),
    updatedAt: parseRequiredDate(r.updatedAt, `canvasProjects[${idx}].updatedAt`),
  }));

  const workbenchLogsRows: Array<typeof workbenchLogs.$inferInsert> = payload.tables.workbenchLogs.map((r, idx) => ({
    id: parseRequiredString(r.id, `workbenchLogs[${idx}].id`),
    userId: assertFkExists(restoredUserIds, r.userId, `workbenchLogs[${idx}].userId`),
    kind: (r.kind === "video" ? "video" : "image") as WorkbenchKind,
    title: typeof r.title === "string" ? r.title : "",
    prompt: typeof r.prompt === "string" ? r.prompt : "",
    model: typeof r.model === "string" ? r.model : "",
    status: typeof r.status === "string" && r.status ? r.status : "success",
    durationMs: parseSafeInt(r.durationMs, 0),
    payload: parseJsonObject<Record<string, unknown>>(r.payload, {}),
    deletedAt: parseNullableDate(r.deletedAt, `workbenchLogs[${idx}].deletedAt`),
    createdAt: parseRequiredDate(r.createdAt, `workbenchLogs[${idx}].createdAt`),
    updatedAt: parseRequiredDate(r.updatedAt, `workbenchLogs[${idx}].updatedAt`),
  }));

  const redeemCodesRows: Array<typeof redeemCodes.$inferInsert> = payload.tables.redeemCodes.map((r, idx) => ({
    id: parseRequiredString(r.id, `redeemCodes[${idx}].id`),
    code: parseRequiredString(r.code, `redeemCodes[${idx}].code`),
    name: typeof r.name === "string" ? r.name : "",
    kind: (r.kind === "storage" ? "storage" : "credits") as RedeemCodeKind,
    credits: parseSafeFloat(r.credits, 0),
    storageQuotaBytes: parseSafeInt(r.storageQuotaBytes, 0),
    storageDurationDays: parseNullableInt(r.storageDurationDays),
    maxUses: parseSafeInt(r.maxUses, 1),
    usedCount: parseSafeInt(r.usedCount, 0),
    note: typeof r.note === "string" ? r.note : "",
    status: (r.status === "disabled" ? "disabled" : "active") as "active" | "disabled",
    expiresAt: parseNullableDate(r.expiresAt, `redeemCodes[${idx}].expiresAt`),
    createdBy: sanitizeNullableFk(restoredUserIds, r.createdBy),
    createdAt: parseRequiredDate(r.createdAt, `redeemCodes[${idx}].createdAt`),
  }));
  const restoredRedeemCodeIds = new Set(redeemCodesRows.map((r) => r.id));

  const announcementsRows: Array<typeof announcements.$inferInsert> = payload.tables.announcements.map((r, idx) => ({
    id: parseRequiredString(r.id, `announcements[${idx}].id`),
    title: typeof r.title === "string" ? r.title : "",
    content: typeof r.content === "string" ? r.content : "",
    level: (r.level === "ongoing" || r.level === "success" || r.level === "warning" || r.level === "error"
      ? r.level
      : "default") as "default" | "ongoing" | "success" | "warning" | "error",
    isPinned: Boolean(r.isPinned),
    isPublished: r.isPublished === undefined ? true : Boolean(r.isPublished),
    createdBy: sanitizeNullableFk(restoredUserIds, r.createdBy),
    createdAt: parseRequiredDate(r.createdAt, `announcements[${idx}].createdAt`),
    updatedAt: parseRequiredDate(r.updatedAt, `announcements[${idx}].updatedAt`),
  }));

  const emailVerificationCodesRows: Array<typeof emailVerificationCodes.$inferInsert> =
    payload.tables.emailVerificationCodes.map((r, idx) => ({
      id: parseRequiredString(r.id, `emailVerificationCodes[${idx}].id`),
      email: parseRequiredString(r.email, `emailVerificationCodes[${idx}].email`),
      purpose: (r.purpose === "bind_email" || r.purpose === "reset_password" || r.purpose === "change_password"
        ? r.purpose
        : "register") as EmailCodePurpose,
      userId: sanitizeNullableFk(restoredUserIds, r.userId),
      codeHash: parseRequiredString(r.codeHash, `emailVerificationCodes[${idx}].codeHash`),
      attempts: parseSafeInt(r.attempts, 0),
      expiresAt: parseRequiredDate(r.expiresAt, `emailVerificationCodes[${idx}].expiresAt`),
      consumedAt: parseNullableDate(r.consumedAt, `emailVerificationCodes[${idx}].consumedAt`),
      createdAt: parseRequiredDate(r.createdAt, `emailVerificationCodes[${idx}].createdAt`),
    }));

  const inviteRebateRecordsRows: Array<typeof inviteRebateRecords.$inferInsert> = payload.tables.inviteRebateRecords.map(
    (r, idx) => ({
      id: parseRequiredString(r.id, `inviteRebateRecords[${idx}].id`),
      inviterUserId: assertFkExists(restoredUserIds, r.inviterUserId, `inviteRebateRecords[${idx}].inviterUserId`),
      inviteeUserId: assertFkExists(restoredUserIds, r.inviteeUserId, `inviteRebateRecords[${idx}].inviteeUserId`),
      sourceLedgerId: parseRequiredString(r.sourceLedgerId, `inviteRebateRecords[${idx}].sourceLedgerId`),
      sourceReason: typeof r.sourceReason === "string" ? r.sourceReason : "",
      sourceAmount: parseSafeFloat(r.sourceAmount, 0),
      rebatePercent: parseSafeFloat(r.rebatePercent, 0),
      rebateCredits: parseSafeFloat(r.rebateCredits, 0),
      reclaimedSourceAmount: parseSafeFloat(r.reclaimedSourceAmount, 0),
      reclaimedCredits: parseSafeFloat(r.reclaimedCredits, 0),
      inviterLedgerId: parseNullableString(r.inviterLedgerId),
      createdAt: parseRequiredDate(r.createdAt, `inviteRebateRecords[${idx}].createdAt`),
      updatedAt: parseRequiredDate(r.updatedAt, `inviteRebateRecords[${idx}].updatedAt`),
    }),
  );

  const userAssetsRows: Array<typeof userAssets.$inferInsert> = payload.tables.userAssets.map((r, idx) => ({
    id: parseRequiredString(r.id, `userAssets[${idx}].id`),
    userId: assertFkExists(restoredUserIds, r.userId, `userAssets[${idx}].userId`),
    kind: typeof r.kind === "string" ? r.kind : "",
    title: typeof r.title === "string" ? r.title : "",
    mediaId: sanitizeNullableFk(restoredMediaIds, r.mediaId),
    coverUrl: typeof r.coverUrl === "string" ? r.coverUrl : "",
    tags: parseJsonArray<string>(r.tags, []),
    note: parseNullableString(r.note),
    source: parseNullableString(r.source),
    data: parseJsonObject<Record<string, unknown>>(r.data, {}),
    deletedAt: parseNullableDate(r.deletedAt, `userAssets[${idx}].deletedAt`),
    createdAt: parseRequiredDate(r.createdAt, `userAssets[${idx}].createdAt`),
    updatedAt: parseRequiredDate(r.updatedAt, `userAssets[${idx}].updatedAt`),
  }));

  const userStorageGrantsRows: Array<typeof userStorageGrants.$inferInsert> = payload.tables.userStorageGrants.map(
    (r, idx) => ({
      id: parseRequiredString(r.id, `userStorageGrants[${idx}].id`),
      userId: assertFkExists(restoredUserIds, r.userId, `userStorageGrants[${idx}].userId`),
      quotaBytes: parseSafeInt(r.quotaBytes, 0),
      durationDays: parseNullableInt(r.durationDays),
      expiresAt: parseNullableDate(r.expiresAt, `userStorageGrants[${idx}].expiresAt`),
      source: (r.source === "admin_grant" || r.source === "plan_grant" ? r.source : "redeem_code") as StorageGrantSource,
      refId: parseNullableString(r.refId),
      codeId: sanitizeNullableFk(restoredRedeemCodeIds, r.codeId),
      note: typeof r.note === "string" ? r.note : "",
      status: (r.status === "revoked" ? "revoked" : "active") as StorageGrantStatus,
      createdAt: parseRequiredDate(r.createdAt, `userStorageGrants[${idx}].createdAt`),
    }),
  );

  const redeemRecordsRows: Array<typeof redeemRecords.$inferInsert> = payload.tables.redeemRecords.map((r, idx) => ({
    id: parseRequiredString(r.id, `redeemRecords[${idx}].id`),
    codeId: assertFkExists(restoredRedeemCodeIds, r.codeId, `redeemRecords[${idx}].codeId`),
    userId: assertFkExists(restoredUserIds, r.userId, `redeemRecords[${idx}].userId`),
    kind: (r.kind === "storage" ? "storage" : "credits") as RedeemCodeKind,
    credits: parseSafeFloat(r.credits, 0),
    storageQuotaBytes: parseSafeInt(r.storageQuotaBytes, 0),
    storageDurationDays: parseNullableInt(r.storageDurationDays),
    storageExpiresAtAfter: parseNullableDate(r.storageExpiresAtAfter, `redeemRecords[${idx}].storageExpiresAtAfter`),
    createdAt: parseRequiredDate(r.createdAt, `redeemRecords[${idx}].createdAt`),
  }));

  return {
    restoredUserIds,
    tables: {
      plans: planRows,
      users: userRows,
      systemSettings: systemSettingsRows,
      userSessions: userSessionsRows,
      userSubscriptions: userSubscriptionsRows,
      creditWallets: creditWalletsRows,
      creditLedger: creditLedgerRows,
      aiBillingTasks: aiBillingTasksRows,
      mediaObjects: mediaObjectsRows,
      canvasProjects: canvasProjectsRows,
      workbenchLogs: workbenchLogsRows,
      redeemCodes: redeemCodesRows,
      announcements: announcementsRows,
      emailVerificationCodes: emailVerificationCodesRows,
      inviteRebateRecords: inviteRebateRecordsRows,
      userAssets: userAssetsRows,
      userStorageGrants: userStorageGrantsRows,
      redeemRecords: redeemRecordsRows,
    },
  };
}

async function insertBatches<T>(rows: T[], inserter: (batch: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
    const batch = rows.slice(i, i + INSERT_BATCH_SIZE);
    if (batch.length > 0) {
      await inserter(batch);
    }
  }
}

async function restoreDatabaseFromBuffer(params: {
  sourceLabel: string;
  fileBuffer: Buffer;
  decryptionPassphrase?: string;
  skipPreRestoreSnapshot: boolean;
  currentAdminUserId: string;
}): Promise<RestoreResult> {
  const currentConfig = await getPlatformBackupConfig();
  const currentState = await getPlatformBackupState();
  const payload = parseAndValidateBackupArchive(
    params.fileBuffer,
    params.decryptionPassphrase,
    currentConfig.encryptionPassphrase,
  );
  const normalized = buildNormalizedRestoreRows(payload);
  const restoredOrphanCandidateLedgerIds = normalized.tables.creditLedger
    .filter((row) => {
      const taskStatus =
        row.meta && typeof row.meta === "object" ? (row.meta as Record<string, unknown>).taskStatus : undefined;
      return (row.reservedCredits ?? 0) > 0 || taskStatus === "processing" || taskStatus === "not_started";
    })
    .map((row) => row.id);

  let preRestoreSnapshotItem: BackupHistoryItem | null = null;
  if (isBackupS3Ready(currentConfig)) {
    try {
      const snapshot = await createAndUploadSnapshot({
        config: currentConfig,
        kind: "pre_restore",
        note: `Auto pre-restore before ${params.sourceLabel}`,
      });
      preRestoreSnapshotItem = snapshot.item;
    } catch (err) {
      if (!params.skipPreRestoreSnapshot) {
        const message = err instanceof Error ? err.message : String(err);
        throw new BackupClientError(
          `恢复前安全快照创建失败：${message}。请先解决异地存储问题，或勾选「跳过恢复前安全快照」后再继续`,
          400,
        );
      }
      console.warn("[backup] pre-restore snapshot skipped after failure:", err);
    }
  } else if (!params.skipPreRestoreSnapshot) {
    throw new BackupClientError(
      "当前未配置异地备份 S3 存储，无法生成恢复前安全快照。请先配置异地备份存储，或勾选「跳过恢复前安全快照」后再继续",
      400,
    );
  }

  const restoredAtIso = new Date().toISOString();
  const nextBackupState: PlatformBackupState = {
    ...currentState,
    ...(preRestoreSnapshotItem
      ? {
          lastBackupAt: preRestoreSnapshotItem.createdAt,
          lastBackupKind: "pre_restore" as const,
          lastBackupKey: preRestoreSnapshotItem.key,
          lastBackupBytes: preRestoreSnapshotItem.bytes,
          lastStatus: "success" as const,
          lastError: null,
        }
      : {}),
    lastRestoreAt: restoredAtIso,
    lastRestoreSource: params.sourceLabel,
  };

  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '30s'`);
    await tx.execute(
      sql`LOCK TABLE plans, users, system_settings, user_sessions, user_subscriptions, credit_wallets, credit_ledger, ai_billing_tasks, media_objects, canvas_projects, workbench_logs, redeem_codes, announcements, email_verification_codes, invite_rebate_records, user_assets, user_storage_grants, redeem_records IN EXCLUSIVE MODE`,
    );

    const existingBackupConfigRow = await tx.query.systemSettings.findFirst({
      where: eq(systemSettings.key, BACKUP_CONFIG_KEY),
    });

    // 逆外键顺序全量清空
    await tx.delete(redeemRecords);
    await tx.delete(userStorageGrants);
    await tx.delete(userAssets);
    await tx.delete(inviteRebateRecords);
    await tx.delete(emailVerificationCodes);
    await tx.delete(announcements);
    await tx.delete(redeemCodes);
    await tx.delete(workbenchLogs);
    await tx.delete(canvasProjects);
    await tx.delete(mediaObjects);
    await tx.delete(aiBillingTasks);
    await tx.delete(creditLedger);
    await tx.delete(creditWallets);
    await tx.delete(userSubscriptions);
    await tx.delete(userSessions);
    await tx.delete(systemSettings);
    await tx.delete(users);
    await tx.delete(plans);

    // 正外键顺序分批回填（500 行/批）
    await insertBatches(normalized.tables.plans, (batch) => tx.insert(plans).values(batch));

    const inviterPairs = normalized.tables.users
      .filter((u) => u.invitedByUserId !== null)
      .map((u) => ({ id: u.id, invitedByUserId: u.invitedByUserId! }));
    await insertBatches(
      normalized.tables.users.map((u) => ({ ...u, invitedByUserId: null })),
      (batch) => tx.insert(users).values(batch),
    );
    for (const pair of inviterPairs) {
      await tx.update(users).set({ invitedByUserId: pair.invitedByUserId }).where(eq(users.id, pair.id));
    }

    await insertBatches(normalized.tables.systemSettings, (batch) => tx.insert(systemSettings).values(batch));
    if (existingBackupConfigRow) {
      await tx.insert(systemSettings).values({
        key: existingBackupConfigRow.key,
        value: existingBackupConfigRow.value,
        encryptedSecret: existingBackupConfigRow.encryptedSecret,
        updatedBy: sanitizeNullableFk(normalized.restoredUserIds, existingBackupConfigRow.updatedBy),
        updatedAt: existingBackupConfigRow.updatedAt,
      });
    }
    await tx.insert(systemSettings).values({
      key: BACKUP_STATE_KEY,
      value: nextBackupState,
      encryptedSecret: null,
      updatedBy: null,
      updatedAt: new Date(restoredAtIso),
    });

    await insertBatches(normalized.tables.userSessions, (batch) => tx.insert(userSessions).values(batch));
    await insertBatches(normalized.tables.userSubscriptions, (batch) => tx.insert(userSubscriptions).values(batch));
    await insertBatches(normalized.tables.creditWallets, (batch) => tx.insert(creditWallets).values(batch));
    await insertBatches(normalized.tables.creditLedger, (batch) => tx.insert(creditLedger).values(batch));
    await insertBatches(normalized.tables.aiBillingTasks, (batch) => tx.insert(aiBillingTasks).values(batch));
    await insertBatches(normalized.tables.mediaObjects, (batch) => tx.insert(mediaObjects).values(batch));
    await insertBatches(normalized.tables.canvasProjects, (batch) => tx.insert(canvasProjects).values(batch));
    await insertBatches(normalized.tables.workbenchLogs, (batch) => tx.insert(workbenchLogs).values(batch));
    await insertBatches(normalized.tables.redeemCodes, (batch) => tx.insert(redeemCodes).values(batch));
    await insertBatches(normalized.tables.announcements, (batch) => tx.insert(announcements).values(batch));
    await insertBatches(normalized.tables.emailVerificationCodes, (batch) =>
      tx.insert(emailVerificationCodes).values(batch),
    );
    await insertBatches(normalized.tables.inviteRebateRecords, (batch) => tx.insert(inviteRebateRecords).values(batch));
    await insertBatches(normalized.tables.userAssets, (batch) => tx.insert(userAssets).values(batch));
    await insertBatches(normalized.tables.userStorageGrants, (batch) => tx.insert(userStorageGrants).values(batch));
    await insertBatches(normalized.tables.redeemRecords, (batch) => tx.insert(redeemRecords).values(batch));

    const [{ value: actualUsersCount }] = await tx.select({ value: count() }).from(users);
    const [{ value: actualWalletsCount }] = await tx.select({ value: count() }).from(creditWallets);
    const [{ value: actualMediaCount }] = await tx.select({ value: count() }).from(mediaObjects);
    const [{ value: actualCanvasCount }] = await tx.select({ value: count() }).from(canvasProjects);
    const [{ value: actualAssetsCount }] = await tx.select({ value: count() }).from(userAssets);

    if (
      actualUsersCount !== normalized.tables.users.length ||
      actualWalletsCount !== normalized.tables.creditWallets.length ||
      actualMediaCount !== normalized.tables.mediaObjects.length ||
      actualCanvasCount !== normalized.tables.canvasProjects.length ||
      actualAssetsCount !== normalized.tables.userAssets.length
    ) {
      throw new Error("恢复后关键数据表行数校验失败，已自动回滚事务");
    }
  });

  invalidateAllSettingsCache();
  invalidateAnalyticsCache();
  await cleanupOrphanedProcessingTasks({ onlyLedgerIds: restoredOrphanCandidateLedgerIds }).catch((error) => {
    console.warn("[backup] post-restore orphan task cleanup failed:", error);
  });

  const currentStorageBucket = (await getS3StorageConfig())?.bucket || "";
  const sourceStorageBucket = payload.sourceStorageBucket || "";
  let bucketMismatchWarning: string | null = null;
  if (sourceStorageBucket && currentStorageBucket && sourceStorageBucket !== currentStorageBucket) {
    bucketMismatchWarning = `该备份来自对象存储桶「${sourceStorageBucket}」，但当前平台主对象存储桶为「${currentStorageBucket}」。若两桶媒体文件未同步，已恢复的画布与素材图片可能无法加载`;
  } else if (sourceStorageBucket && !currentStorageBucket) {
    bucketMismatchWarning = `该备份来自对象存储桶「${sourceStorageBucket}」，但当前平台尚未配置主对象存储桶，请及时核对对象存储配置`;
  }

  const totalRows = BACKUP_TABLE_NAMES.reduce((sum, name) => sum + payload.counts[name], 0);
  const restoredAdmin = normalized.tables.users.find((u) => u.id === params.currentAdminUserId);
  const nowMs = Date.now();
  const hasActiveSession = normalized.tables.userSessions.some(
    (s) => s.userId === params.currentAdminUserId && !s.revokedAt && s.expiresAt.getTime() > nowMs,
  );
  const reloginRequired = !(
    restoredAdmin &&
    restoredAdmin.role === "admin" &&
    restoredAdmin.status === "active" &&
    hasActiveSession
  );

  return {
    ok: true,
    source: params.sourceLabel,
    restoredAt: restoredAtIso,
    preRestoreSnapshotKey: preRestoreSnapshotItem?.key ?? null,
    counts: payload.counts,
    totalRows,
    sourceStorageBucket,
    currentStorageBucket,
    bucketMismatchWarning,
    reloginRequired,
  };
}

/** 从异地备份 S3 桶加载指定归档并执行全库原子恢复。 */
export async function restoreFromS3Backup(params: {
  key: string;
  decryptionPassphrase?: string;
  skipPreRestoreSnapshot?: boolean;
  currentAdminUserId: string;
}): Promise<RestoreResult> {
  const result = await withBackupTaskLock("restore", {}, async () => {
    const config = await getPlatformBackupConfig();
    if (!isBackupS3Ready(config)) {
      throw new BackupClientError("请先配置异地备份 S3 存储", 400);
    }
    if (!isValidBackupKey(params.key, config.prefix)) {
      throw new BackupClientError("非法的备份文件路径", 400);
    }
    const fileBuffer = await getBackupS3Bytes(config, params.key);
    return restoreDatabaseFromBuffer({
      sourceLabel: params.key,
      fileBuffer,
      decryptionPassphrase: params.decryptionPassphrase,
      skipPreRestoreSnapshot: Boolean(params.skipPreRestoreSnapshot),
      currentAdminUserId: params.currentAdminUserId,
    });
  });
  return result!;
}

/** 从本地上传的 `.json.gz` 归档执行全库原子恢复。 */
export async function restoreFromUploadedBackup(params: {
  fileBuffer: Buffer;
  filename: string;
  decryptionPassphrase?: string;
  skipPreRestoreSnapshot?: boolean;
  currentAdminUserId: string;
}): Promise<RestoreResult> {
  const result = await withBackupTaskLock("restore", {}, async () =>
    restoreDatabaseFromBuffer({
      sourceLabel: `upload:${params.filename || "local-backup.json.gz"}`,
      fileBuffer: params.fileBuffer,
      decryptionPassphrase: params.decryptionPassphrase,
      skipPreRestoreSnapshot: Boolean(params.skipPreRestoreSnapshot),
      currentAdminUserId: params.currentAdminUserId,
    }),
  );
  return result!;
}

const SCHEDULER_INITIAL_DELAY_MS = 20_000;
const SCHEDULER_POLL_INTERVAL_MS = 60_000;

/** 启动定时异地全库备份调度器（仅在启用且到达周期时执行，并发冲突时静默跳过）。 */
export function startBackupScheduler() {
  if (schedulerTimer || schedulerInitTimer) return;

  const tick = async () => {
    try {
      const config = await getPlatformBackupConfig();
      if (!config.scheduleEnabled || !isBackupS3Ready(config)) return;
      const state = await getPlatformBackupState();
      const anchorIso = state.lastScheduledRunAt || config.scheduleUpdatedAt;
      if (anchorIso) {
        const anchorMs = new Date(anchorIso).getTime();
        if (Number.isFinite(anchorMs) && Date.now() - anchorMs < config.intervalHours * 3600_000) {
          return;
        }
      }
      await runBackupToS3({
        kind: "scheduled",
        note: "Scheduled automatic backup",
        skipIfLocked: true,
      });
    } catch (err) {
      console.error("[backup] scheduled backup run failed:", err);
    }
  };

  schedulerInitTimer = setTimeout(() => {
    schedulerInitTimer = null;
    void tick();
    schedulerTimer = setInterval(() => void tick(), SCHEDULER_POLL_INTERVAL_MS);
  }, SCHEDULER_INITIAL_DELAY_MS);
}
