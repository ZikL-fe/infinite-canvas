/** 管理后台：异地 S3 全库备份、历史归档管理与灾备恢复路由。 */
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";

import {
  BackupClientError,
  deleteBackupFromS3,
  downloadBackupFromS3,
  getRunningBackupTask,
  listBackupS3Objects,
  restoreFromS3Backup,
  restoreFromUploadedBackup,
  runBackupToS3,
  testBackupS3Connection,
} from "../../lib/backup.ts";
import { maskSecret } from "../../lib/crypto.ts";
import {
  getPlatformBackupConfig,
  getPlatformBackupState,
  getS3StorageConfig,
  isBackupS3Ready,
  normalizeBackupPrefix,
  savePlatformBackupConfig,
  type PlatformBackupConfig,
  type PlatformBackupState,
} from "../../lib/settings.ts";
import type { AppEnv } from "../../middleware/auth.ts";

const MAX_BACKUP_UPLOAD_BYTES = 200 * 1024 * 1024;

const backupSettingsSchema = z.object({
  provider: z.enum(["s3", "r2", "oss", "cos"]),
  endpoint: z.string().trim().default(""),
  region: z.string().trim().default("auto"),
  bucket: z.string().trim().min(1, "请填写 Bucket 名称"),
  accessKeyId: z.string().trim().min(1, "请填写 AccessKey ID"),
  secretAccessKey: z.string().optional().default(""),
  usePrimarySecret: z.boolean().optional().default(false),
  forcePathStyle: z.boolean().default(false),
  prefix: z.string().trim().default("backups"),
  encryptionPassphrase: z.string().optional().default(""),
  clearEncryptionPassphrase: z.boolean().optional().default(false),
  scheduleEnabled: z.boolean().default(false),
  intervalHours: z.number().int().min(1, "备份间隔不能小于 1 小时").max(720, "备份间隔不能超过 720 小时").default(24),
  keepCount: z.number().int().min(1, "保留份数不能少于 1 份").max(100, "保留份数不能超过 100 份").default(7),
});

const testBackupSchema = z.object({
  provider: z.enum(["s3", "r2", "oss", "cos"]),
  endpoint: z.string().trim().default(""),
  region: z.string().trim().default("auto"),
  bucket: z.string().trim().min(1, "请填写 Bucket 名称"),
  accessKeyId: z.string().trim().min(1, "请填写 AccessKey ID"),
  secretAccessKey: z.string().optional().default(""),
  usePrimarySecret: z.boolean().optional().default(false),
  forcePathStyle: z.boolean().default(false),
  prefix: z.string().trim().default("backups"),
});

const runBackupSchema = z.object({
  note: z.string().trim().max(200, "备份备注最多 200 字").optional(),
});

const restoreS3Schema = z.object({
  key: z.string().trim().min(1, "请提供云端备份文件路径"),
  decryptionPassphrase: z.string().optional(),
  skipPreRestoreSnapshot: z.boolean().optional().default(false),
});

function serializeBackupSettings(config: PlatformBackupConfig, state: PlatformBackupState) {
  return {
    configured: isBackupS3Ready(config),
    config: {
      provider: config.provider,
      endpoint: config.endpoint,
      region: config.region,
      bucket: config.bucket,
      accessKeyId: config.accessKeyId,
      forcePathStyle: config.forcePathStyle,
      prefix: config.prefix,
      hasSecretKey: Boolean(config.secretAccessKey),
      secretAccessKeyPreview: maskSecret(config.secretAccessKey),
      hasEncryptionPassphrase: Boolean(config.encryptionPassphrase),
      scheduleEnabled: config.scheduleEnabled,
      intervalHours: config.intervalHours,
      keepCount: config.keepCount,
      scheduleUpdatedAt: config.scheduleUpdatedAt,
    },
    state,
    runningTask: getRunningBackupTask(),
  };
}

async function resolveBackupSecretKey(params: {
  inputSecret: string;
  existingSecret: string;
  endpoint: string;
  accessKeyId: string;
  usePrimarySecret: boolean;
}): Promise<string> {
  const trimmed = params.inputSecret.trim();
  if (trimmed) return trimmed;
  if (params.usePrimarySecret) {
    const primary = await getS3StorageConfig();
    if (primary && primary.endpoint === params.endpoint && primary.accessKeyId === params.accessKeyId) {
      return primary.secretAccessKey;
    }
  }
  return params.existingSecret || "";
}

export const adminBackupRoutes = new Hono<AppEnv>();

adminBackupRoutes.get("/backups/settings", async (c) => {
  const [config, state] = await Promise.all([getPlatformBackupConfig(), getPlatformBackupState()]);
  return c.json(serializeBackupSettings(config, state));
});

adminBackupRoutes.put("/backups/settings", zValidator("json", backupSettingsSchema), async (c) => {
  const body = c.req.valid("json");
  if (body.prefix.includes("..")) {
    return c.json({ error: "备份路径前缀不能包含 .." }, 400);
  }
  const existing = await getPlatformBackupConfig();
  const secretAccessKey = await resolveBackupSecretKey({
    inputSecret: body.secretAccessKey,
    existingSecret: existing.secretAccessKey,
    endpoint: body.endpoint,
    accessKeyId: body.accessKeyId,
    usePrimarySecret: body.usePrimarySecret,
  });
  if (!secretAccessKey) {
    return c.json({ error: "请填写 SecretAccessKey" }, 400);
  }
  const encryptionPassphrase = body.clearEncryptionPassphrase
    ? ""
    : body.encryptionPassphrase.trim() || existing.encryptionPassphrase || "";

  const saved = await savePlatformBackupConfig(
    {
      provider: body.provider,
      endpoint: body.endpoint,
      region: body.region || "auto",
      bucket: body.bucket,
      accessKeyId: body.accessKeyId,
      secretAccessKey,
      forcePathStyle: body.forcePathStyle,
      prefix: normalizeBackupPrefix(body.prefix),
      encryptionPassphrase,
      scheduleEnabled: body.scheduleEnabled,
      intervalHours: body.intervalHours,
      keepCount: body.keepCount,
    },
    c.get("user").id,
  );
  const state = await getPlatformBackupState();
  return c.json(serializeBackupSettings(saved, state));
});

adminBackupRoutes.post("/backups/test", zValidator("json", testBackupSchema), async (c) => {
  const body = c.req.valid("json");
  if (body.prefix.includes("..")) {
    return c.json({ error: "备份路径前缀不能包含 .." }, 400);
  }
  const existing = await getPlatformBackupConfig();
  const secretAccessKey = await resolveBackupSecretKey({
    inputSecret: body.secretAccessKey,
    existingSecret: existing.secretAccessKey,
    endpoint: body.endpoint,
    accessKeyId: body.accessKeyId,
    usePrimarySecret: body.usePrimarySecret,
  });
  if (!secretAccessKey) {
    return c.json({ error: "请先填写 SecretAccessKey" }, 400);
  }
  try {
    await testBackupS3Connection(
      {
        provider: body.provider,
        endpoint: body.endpoint,
        region: body.region || "auto",
        bucket: body.bucket,
        accessKeyId: body.accessKeyId,
        secretAccessKey,
        forcePathStyle: body.forcePathStyle,
      },
      normalizeBackupPrefix(body.prefix),
    );
    return c.json({ ok: true, message: "连接成功，异地备份桶写入、读取、列表与删除均正常" });
  } catch (error) {
    const message = error instanceof Error ? error.message : "异地备份连接测试失败";
    return c.json({ error: message }, 400);
  }
});

adminBackupRoutes.get("/backups", async (c) => {
  const config = await getPlatformBackupConfig();
  if (!isBackupS3Ready(config)) {
    return c.json({ configured: false, items: [], truncated: false });
  }
  try {
    const result = await listBackupS3Objects(config, config.prefix);
    return c.json({ configured: true, items: result.items, truncated: result.truncated });
  } catch (error) {
    const message = error instanceof Error ? error.message : "读取云端备份列表失败";
    return c.json({ error: message }, 400);
  }
});

adminBackupRoutes.post("/backups/run", async (c) => {
  const rawBody = await c.req.json().catch(() => ({}));
  const parsed = runBackupSchema.safeParse(rawBody && typeof rawBody === "object" ? rawBody : {});
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "请求参数无效" }, 400);
  }
  try {
    const result = await runBackupToS3({
      kind: "manual",
      note: parsed.data.note,
    });
    if (!result) {
      return c.json({ error: "当前已有备份或恢复任务正在进行，请稍候再试" }, 409);
    }
    return c.json(result);
  } catch (error) {
    if (error instanceof BackupClientError) {
      return c.json({ error: error.message }, error.status);
    }
    const message = error instanceof Error ? error.message : "执行备份失败";
    return c.json({ error: message }, 500);
  }
});

adminBackupRoutes.get("/backups/download", async (c) => {
  const key = c.req.query("key")?.trim() || "";
  if (!key) {
    return c.json({ error: "缺少备份文件路径参数 key" }, 400);
  }
  try {
    const { filename, buffer } = await downloadBackupFromS3(key);
    const safeFilename = filename.replace(/["\r\n]/g, "_");
    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/gzip",
        "Content-Disposition": `attachment; filename="${safeFilename}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    if (error instanceof BackupClientError) {
      return c.json({ error: error.message }, error.status);
    }
    const message = error instanceof Error ? error.message : "下载备份文件失败";
    return c.json({ error: message }, 500);
  }
});

adminBackupRoutes.delete("/backups", async (c) => {
  const key = c.req.query("key")?.trim() || "";
  if (!key) {
    return c.json({ error: "缺少备份文件路径参数 key" }, 400);
  }
  try {
    await deleteBackupFromS3(key);
    return c.json({ ok: true });
  } catch (error) {
    if (error instanceof BackupClientError) {
      return c.json({ error: error.message }, error.status);
    }
    const message = error instanceof Error ? error.message : "删除备份文件失败";
    return c.json({ error: message }, 500);
  }
});

adminBackupRoutes.post("/backups/restore-s3", zValidator("json", restoreS3Schema), async (c) => {
  const body = c.req.valid("json");
  try {
    const result = await restoreFromS3Backup({
      key: body.key,
      decryptionPassphrase: body.decryptionPassphrase,
      skipPreRestoreSnapshot: body.skipPreRestoreSnapshot,
      currentAdminUserId: c.get("user").id,
    });
    return c.json(result);
  } catch (error) {
    if (error instanceof BackupClientError) {
      return c.json({ error: error.message }, error.status);
    }
    const message = error instanceof Error ? error.message : "从云端备份恢复失败";
    return c.json({ error: message }, 500);
  }
});

adminBackupRoutes.post("/backups/restore-upload", async (c) => {
  const formData = await c.req.formData().catch(() => null);
  if (!formData) {
    return c.json({ error: "请使用 multipart/form-data 上传备份文件" }, 400);
  }
  const file = formData.get("file");
  if (!(file instanceof File)) {
    return c.json({ error: "请上传有效的备份文件" }, 400);
  }
  const fileSize = Number(file.size);
  if (!Number.isFinite(fileSize) || fileSize <= 0) {
    return c.json({ error: "上传的备份文件不能为空" }, 400);
  }
  if (fileSize > MAX_BACKUP_UPLOAD_BYTES) {
    return c.json({ error: "上传的备份文件大小不能超过 200MB" }, 400);
  }

  const passphraseRaw = formData.get("decryptionPassphrase");
  const decryptionPassphrase = typeof passphraseRaw === "string" ? passphraseRaw : undefined;
  const skipRaw = formData.get("skipPreRestoreSnapshot");
  const skipPreRestoreSnapshot = skipRaw === "true" || skipRaw === "1";
  const filename = "name" in file && typeof file.name === "string" && file.name ? file.name : "uploaded-backup.json.gz";

  try {
    const fileBuffer = Buffer.from(await file.arrayBuffer());
    const result = await restoreFromUploadedBackup({
      fileBuffer,
      filename,
      decryptionPassphrase,
      skipPreRestoreSnapshot,
      currentAdminUserId: c.get("user").id,
    });
    return c.json(result);
  } catch (error) {
    if (error instanceof BackupClientError) {
      return c.json({ error: error.message }, error.status);
    }
    const message = error instanceof Error ? error.message : "从本地上传文件恢复失败";
    return c.json({ error: message }, 500);
  }
});
