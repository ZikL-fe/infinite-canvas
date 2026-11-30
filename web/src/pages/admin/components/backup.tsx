/** 管理后台异地 S3 备份与灾备恢复面板：支持独立 S3 备份配置、自动调度、手动备份、历史管理与高安全全量恢复。 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, App, Button, Card, Checkbox, Col, Form, Input, InputNumber, Modal, Row, Select, Space, Spin, Switch, Table, Tag, Typography, Upload, theme as antdTheme } from "antd";
import type { UploadProps } from "antd";
import dayjs from "dayjs";
import { ArchiveRestore, Copy, HardDriveDownload, RefreshCw, Save, UploadCloud, Wifi } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";

import { useCopyText } from "@/hooks/use-copy-text";
import { formatBytes } from "@/pages/admin/admin-utils";
import { ADMIN_TABLE_CLASS, ADMIN_TABLE_SCROLL, TableRowActions } from "@/pages/admin/components/table-row-actions";
import {
    adminApi,
    authApi,
    type AdminBackupConfigForm,
    type AdminBackupRestoreResponse,
    type AdminBackupSettingsResponse,
    type BackupHistoryItem,
    type BackupHistoryKind,
} from "@/services/api/server";
import { resetLocalSyncStateOnRelogin, syncCloudWorkspace } from "@/services/cloud-sync";
import { useUserStore } from "@/stores/use-user-store";

const MAX_UPLOAD_BACKUP_BYTES = 200 * 1024 * 1024;

type RestoreTarget =
    | { mode: "s3"; item: BackupHistoryItem }
    | { mode: "upload"; file: File };

function formatDateTime(value: string | null | undefined, locale?: string): string {
    if (!value) return "—";
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return "—";
    return parsed.toLocaleString(locale);
}

export function AdminBackupPanel() {
    const { t, i18n } = useTranslation();
    const locale = i18n.resolvedLanguage || undefined;
    const { message } = App.useApp();
    const { token } = antdTheme.useToken();
    const navigate = useNavigate();
    const copyText = useCopyText();

    const [form] = Form.useForm<AdminBackupConfigForm>();
    const clearPassphraseWatch = Form.useWatch("clearEncryptionPassphrase", form);
    const mountedRef = useRef(true);

    const [settings, setSettings] = useState<AdminBackupSettingsResponse | null>(null);
    const [items, setItems] = useState<BackupHistoryItem[]>([]);
    const [truncated, setTruncated] = useState(false);

    const [loadingSettings, setLoadingSettings] = useState(true);
    const [loadingList, setLoadingList] = useState(false);
    const [saving, setSaving] = useState(false);
    const [testing, setTesting] = useState(false);
    const [fillingPrimary, setFillingPrimary] = useState(false);
    const [usePrimarySecret, setUsePrimarySecret] = useState(false);
    const [runningBackup, setRunningBackup] = useState(false);
    const [backupModalOpen, setBackupModalOpen] = useState(false);
    const [backupNote, setBackupNote] = useState("");
    const [downloadingKey, setDownloadingKey] = useState<string | null>(null);
    const [deletingKey, setDeletingKey] = useState<string | null>(null);

    const [restoreTarget, setRestoreTarget] = useState<RestoreTarget | null>(null);
    const [decryptionPassphrase, setDecryptionPassphrase] = useState("");
    const [skipPreRestoreSnapshot, setSkipPreRestoreSnapshot] = useState(false);
    const [restoreConfirmText, setRestoreConfirmText] = useState("");
    const [restoring, setRestoring] = useState(false);
    const [restoreResult, setRestoreResult] = useState<AdminBackupRestoreResponse | null>(null);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const applySettingsResponse = useCallback(
        (res: AdminBackupSettingsResponse) => {
            setSettings(res);
            setUsePrimarySecret(false);
            form.setFieldsValue({
                provider: res.config.provider,
                endpoint: res.config.endpoint,
                region: res.config.region,
                bucket: res.config.bucket,
                accessKeyId: res.config.accessKeyId,
                secretAccessKey: "",
                forcePathStyle: res.config.forcePathStyle,
                prefix: res.config.prefix || "backups",
                encryptionPassphrase: "",
                clearEncryptionPassphrase: false,
                scheduleEnabled: res.config.scheduleEnabled,
                intervalHours: res.config.intervalHours || 24,
                keepCount: res.config.keepCount || 7,
            });
        },
        [form],
    );

    const loadAll = useCallback(
        async (manual = false) => {
            if (manual) setLoadingList(true);
            else {
                setLoadingSettings(true);
                setLoadingList(true);
            }
            try {
                const [settingsResult, listResult] = await Promise.allSettled([
                    adminApi.getBackupSettings(),
                    adminApi.listBackups(),
                ]);
                if (!mountedRef.current) return;

                if (settingsResult.status === "fulfilled") {
                    applySettingsResponse(settingsResult.value);
                }
                if (listResult.status === "fulfilled") {
                    setItems(listResult.value.items);
                    setTruncated(listResult.value.truncated);
                } else {
                    setItems([]);
                    setTruncated(false);
                }

                const firstErr =
                    settingsResult.status === "rejected"
                        ? settingsResult.reason
                        : listResult.status === "rejected"
                          ? listResult.reason
                          : null;
                if (firstErr) {
                    message.error(firstErr instanceof Error ? firstErr.message : t("admin.backupTab.loadFailed"));
                } else if (manual) {
                    message.success(t("common.refreshed"));
                }
            } catch (error) {
                if (mountedRef.current) {
                    message.error(error instanceof Error ? error.message : t("admin.backupTab.loadFailed"));
                }
            } finally {
                if (mountedRef.current) {
                    setLoadingSettings(false);
                    setLoadingList(false);
                }
            }
        },
        [applySettingsResponse, message, t],
    );

    const refreshBackupListOnly = useCallback(async () => {
        setLoadingList(true);
        try {
            const list = await adminApi.listBackups();
            if (!mountedRef.current) return;
            setItems(list.items);
            setTruncated(list.truncated);
        } catch (error) {
            if (!mountedRef.current) return;
            setItems([]);
            setTruncated(false);
            message.error(error instanceof Error ? error.message : t("admin.backupTab.loadFailed"));
        } finally {
            if (mountedRef.current) {
                setLoadingList(false);
            }
        }
    }, [message, t]);

    useEffect(() => {
        void loadAll(false);
    }, [loadAll]);

    const configured = Boolean(settings?.configured);
    const hasSecretKey = Boolean(settings?.config.hasSecretKey);
    const hasEncryptionPassphrase = Boolean(settings?.config.hasEncryptionPassphrase);
    const remoteRunningTask = settings?.runningTask ?? null;
    const isTaskBusy = Boolean(remoteRunningTask || runningBackup || restoring || deletingKey);

    const nextScheduledAt = useMemo(() => {
        if (!settings?.config.scheduleEnabled) return null;
        const base = settings.state.lastScheduledRunAt || settings.config.scheduleUpdatedAt;
        if (!base) return null;
        const parsed = dayjs(base);
        if (!parsed.isValid()) return null;
        const hours = Number(settings.config.intervalHours) || 24;
        return parsed.add(hours, "hour").toISOString();
    }, [settings]);

    const getKindMeta = useCallback(
        (kind: BackupHistoryKind) => {
            if (kind === "manual") return { label: t("admin.backupTab.kindManual"), color: "blue" };
            if (kind === "scheduled") return { label: t("admin.backupTab.kindScheduled"), color: "cyan" };
            if (kind === "pre_restore") return { label: t("admin.backupTab.kindPreRestore"), color: "orange" };
            return { label: t("admin.backupTab.kindUnknown"), color: "default" };
        },
        [t],
    );

    const handleFillFromPrimaryStorage = async () => {
        if (fillingPrimary) return;
        setFillingPrimary(true);
        try {
            const res = await adminApi.getStorageSettings();
            if (!res.configured) {
                message.warning(t("admin.backupTab.fillPrimaryNotConfigured"));
                return;
            }
            form.setFieldsValue({
                provider: res.config.provider,
                endpoint: res.config.endpoint,
                region: res.config.region,
                bucket: res.config.bucket,
                accessKeyId: res.config.accessKeyId,
                forcePathStyle: res.config.forcePathStyle,
            });
            if (res.config.hasSecretKey) {
                setUsePrimarySecret(true);
                form.setFieldValue("secretAccessKey", "");
            } else {
                setUsePrimarySecret(false);
            }
            message.success(t("admin.backupTab.fillPrimaryDone"));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("admin.messages.loadStorageFailed"));
        } finally {
            setFillingPrimary(false);
        }
    };

    const handleTestConnection = async () => {
        if (testing) return;
        try {
            const values = await form.validateFields([
                "provider",
                "endpoint",
                "region",
                "bucket",
                "accessKeyId",
                "secretAccessKey",
                "forcePathStyle",
                "prefix",
            ]);
            setTesting(true);
            const secretAccessKey = values.secretAccessKey?.trim() || undefined;
            const res = await adminApi.testBackupSettings({
                provider: values.provider,
                endpoint: (values.endpoint || "").trim(),
                region: values.region.trim(),
                bucket: values.bucket.trim(),
                accessKeyId: values.accessKeyId.trim(),
                secretAccessKey,
                usePrimarySecret: !secretAccessKey && usePrimarySecret ? true : undefined,
                forcePathStyle: Boolean(values.forcePathStyle),
                prefix: (values.prefix || "backups").trim() || "backups",
            });
            if (res.ok) {
                message.success(res.message);
            } else {
                message.error(res.message || t("admin.backupTab.testFailed"));
            }
        } catch (error) {
            if (error instanceof Error) {
                message.error(error.message);
            }
        } finally {
            setTesting(false);
        }
    };

    const handleSaveConfig = async (values: AdminBackupConfigForm) => {
        if (saving) return;
        setSaving(true);
        try {
            const clearPass = Boolean(values.clearEncryptionPassphrase);
            const secretAccessKey = values.secretAccessKey?.trim() || undefined;
            const res = await adminApi.saveBackupSettings({
                provider: values.provider,
                endpoint: (values.endpoint || "").trim(),
                region: values.region.trim(),
                bucket: values.bucket.trim(),
                accessKeyId: values.accessKeyId.trim(),
                secretAccessKey,
                usePrimarySecret: !secretAccessKey && usePrimarySecret ? true : undefined,
                forcePathStyle: Boolean(values.forcePathStyle),
                prefix: (values.prefix || "backups").trim() || "backups",
                encryptionPassphrase: clearPass ? undefined : values.encryptionPassphrase?.trim() || undefined,
                clearEncryptionPassphrase: clearPass || undefined,
                scheduleEnabled: Boolean(values.scheduleEnabled),
                intervalHours: Number(values.intervalHours || 24),
                keepCount: Number(values.keepCount || 7),
            });
            setUsePrimarySecret(false);
            applySettingsResponse(res);
            message.success(t("admin.backupTab.saveSuccess"));
            void refreshBackupListOnly();
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("admin.backupTab.saveFailed"));
        } finally {
            setSaving(false);
        }
    };

    const handleConfirmRunBackup = async () => {
        if (runningBackup || isTaskBusy) return;
        setRunningBackup(true);
        try {
            const res = await adminApi.runBackupNow({ note: backupNote.trim() || undefined });
            setBackupModalOpen(false);
            setBackupNote("");
            message.success(t("admin.backupTab.runSuccess", { count: res.totalRows }));
            if (res.cleanupWarning) {
                message.warning(res.cleanupWarning);
            }
            await loadAll(false);
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("admin.backupTab.runFailed"));
        } finally {
            setRunningBackup(false);
        }
    };

    const handleDownload = async (record: BackupHistoryItem) => {
        if (downloadingKey) return;
        setDownloadingKey(record.key);
        try {
            await adminApi.downloadBackup(record.key, record.filename);
            message.success(t("common.downloaded"));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("admin.backupTab.downloadFailed"));
        } finally {
            setDownloadingKey(null);
        }
    };

    const handleDelete = async (record: BackupHistoryItem) => {
        if (deletingKey || isTaskBusy) return;
        setDeletingKey(record.key);
        try {
            await adminApi.deleteBackup(record.key);
            message.success(t("common.deleted"));
            await loadAll(false);
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("common.deleteFailed"));
        } finally {
            setDeletingKey(null);
        }
    };

    const openRestoreFromS3 = (item: BackupHistoryItem) => {
        setDecryptionPassphrase("");
        setSkipPreRestoreSnapshot(false);
        setRestoreConfirmText("");
        setRestoreTarget({ mode: "s3", item });
    };

    const handleBeforeUploadRestore: UploadProps["beforeUpload"] = (file) => {
        if (!file.name.toLowerCase().endsWith(".gz")) {
            message.error(t("admin.backupTab.uploadInvalidExt"));
            return Upload.LIST_IGNORE;
        }
        if (file.size <= 0 || file.size > MAX_UPLOAD_BACKUP_BYTES) {
            message.error(t("admin.backupTab.uploadTooLarge"));
            return Upload.LIST_IGNORE;
        }
        setDecryptionPassphrase("");
        setSkipPreRestoreSnapshot(false);
        setRestoreConfirmText("");
        setRestoreTarget({ mode: "upload", file });
        return false;
    };

    const handleConfirmRestore = async () => {
        if (!restoreTarget || restoring || restoreConfirmText.trim() !== "RESTORE") return;
        setRestoring(true);
        try {
            const passphrase = decryptionPassphrase.trim() || undefined;
            const res =
                restoreTarget.mode === "s3"
                    ? await adminApi.restoreBackupFromS3({
                          key: restoreTarget.item.key,
                          decryptionPassphrase: passphrase,
                          skipPreRestoreSnapshot,
                      })
                    : await adminApi.restoreBackupFromUpload({
                          file: restoreTarget.file,
                          decryptionPassphrase: passphrase,
                          skipPreRestoreSnapshot,
                      });
            setRestoreTarget(null);
            setDecryptionPassphrase("");
            setSkipPreRestoreSnapshot(false);
            setRestoreConfirmText("");
            setRestoreResult(res);
            message.success(t("admin.backupTab.restoreSuccess", { count: res.totalRows }));

            if (!res.reloginRequired) {
                try {
                    const me = await authApi.me();
                    if (me.user.role !== "admin" || me.user.status !== "active") {
                        setRestoreResult({ ...res, reloginRequired: true });
                        return;
                    }
                    useUserStore.getState().setUser(me.user);
                } catch {
                    setRestoreResult({ ...res, reloginRequired: true });
                    return;
                }
                void syncCloudWorkspace();
                void loadAll(false);
            }
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("admin.backupTab.restoreFailed"));
        } finally {
            setRestoring(false);
        }
    };

    const handleCloseRestoreResult = () => {
        const needsRelogin = Boolean(restoreResult?.reloginRequired);
        setRestoreResult(null);
        if (needsRelogin) {
            resetLocalSyncStateOnRelogin();
            useUserStore.getState().clearSession();
            navigate("/auth", { replace: true });
        }
    };

    const lastStatusTag = useMemo(() => {
        const status = settings?.state.lastStatus;
        if (status === "success") return <Tag color="green">{t("admin.backupTab.statusSuccess")}</Tag>;
        if (status === "failed") return <Tag color="red">{t("admin.backupTab.statusFailed")}</Tag>;
        return <Tag>{t("admin.backupTab.statusNone")}</Tag>;
    }, [settings?.state.lastStatus, t]);

    const showPassphraseInput = Boolean(
        restoreTarget && ((restoreTarget.mode === "s3" && restoreTarget.item.encrypted) || restoreTarget.mode === "upload"),
    );

    const runningTaskLabel = useMemo(() => {
        if (!remoteRunningTask) return "";
        if (remoteRunningTask.kind === "backup") return t("admin.backupTab.taskBackup");
        if (remoteRunningTask.kind === "restore") return t("admin.backupTab.taskRestore");
        return t("admin.backupTab.taskDelete");
    }, [remoteRunningTask, t]);

    return (
        <div className="flex flex-col gap-5">
            {remoteRunningTask ? (
                <Alert
                    type="info"
                    showIcon
                    title={t("admin.backupTab.runningTaskTitle", {
                        task: runningTaskLabel,
                        time: formatDateTime(remoteRunningTask.startedAt, locale),
                    })}
                    description={t("admin.backupTab.runningTaskDesc")}
                />
            ) : null}

            {settings?.state.lastError ? (
                <Alert
                    type="error"
                    showIcon
                    title={t("admin.backupTab.lastErrorTitle")}
                    description={settings.state.lastError}
                />
            ) : null}

            {settings?.state.lastCleanupWarning ? (
                <Alert
                    type="warning"
                    showIcon
                    title={t("admin.backupTab.lastCleanupWarningTitle")}
                    description={settings.state.lastCleanupWarning}
                />
            ) : null}

            <Spin spinning={loadingSettings}>
                <Card size="small" title={t("admin.backupTab.summaryTitle")} extra={lastStatusTag}>
                    <Row gutter={[16, 12]}>
                        <Col xs={24} sm={12} xl={6}>
                            <div className="flex flex-col gap-1">
                                <Typography.Text type="secondary" className="text-xs">
                                    {t("admin.backupTab.summaryLastBackup")}
                                </Typography.Text>
                                <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                                    <span>{formatDateTime(settings?.state.lastBackupAt, locale)}</span>
                                    {settings?.state.lastBackupKind ? (
                                        <Tag color={getKindMeta(settings.state.lastBackupKind).color} style={{ marginInlineEnd: 0 }}>
                                            {getKindMeta(settings.state.lastBackupKind).label}
                                        </Tag>
                                    ) : null}
                                </div>
                                {typeof settings?.state.lastBackupBytes === "number" ? (
                                    <Typography.Text type="secondary" className="text-xs">
                                        {formatBytes(settings.state.lastBackupBytes)}
                                    </Typography.Text>
                                ) : null}
                            </div>
                        </Col>
                        <Col xs={24} sm={12} xl={6}>
                            <div className="flex flex-col gap-1">
                                <Typography.Text type="secondary" className="text-xs">
                                    {t("admin.backupTab.summaryNextScheduled")}
                                </Typography.Text>
                                <div className="text-sm font-medium">
                                    {settings?.config.scheduleEnabled
                                        ? nextScheduledAt
                                            ? formatDateTime(nextScheduledAt, locale)
                                            : t("admin.backupTab.schedulePending")
                                        : t("admin.backupTab.scheduleOff")}
                                </div>
                                {settings?.config.scheduleEnabled ? (
                                    <Typography.Text type="secondary" className="text-xs">
                                        {t("admin.backupTab.summaryScheduleRule", {
                                            hours: settings.config.intervalHours,
                                            keep: settings.config.keepCount,
                                        })}
                                    </Typography.Text>
                                ) : null}
                            </div>
                        </Col>
                        <Col xs={24} sm={12} xl={6}>
                            <div className="flex flex-col gap-1">
                                <Typography.Text type="secondary" className="text-xs">
                                    {t("admin.backupTab.summaryLastRestore")}
                                </Typography.Text>
                                <div className="text-sm font-medium">{formatDateTime(settings?.state.lastRestoreAt, locale)}</div>
                                <Typography.Text type="secondary" ellipsis={{ tooltip: settings?.state.lastRestoreSource || undefined }} className="text-xs">
                                    {settings?.state.lastRestoreSource || t("admin.backupTab.noRestoreRecord")}
                                </Typography.Text>
                            </div>
                        </Col>
                        <Col xs={24} sm={12} xl={6}>
                            <div className="flex flex-col gap-1">
                                <Typography.Text type="secondary" className="text-xs">
                                    {t("admin.backupTab.summaryTargetBucket")}
                                </Typography.Text>
                                <div className="text-sm font-medium">
                                    {configured ? `${settings?.config.provider.toUpperCase()} / ${settings?.config.bucket}` : t("admin.storageTab.pending")}
                                </div>
                                <Typography.Text type="secondary" className="text-xs">
                                    {t("admin.backupTab.summaryPrefix", { prefix: settings?.config.prefix || "backups" })}
                                </Typography.Text>
                            </div>
                        </Col>
                    </Row>
                </Card>
            </Spin>

            <Spin spinning={loadingSettings}>
                <Card
                    title={t("admin.backupTab.configCardTitle")}
                    extra={
                        <Space wrap size={6}>
                            {configured ? (
                                <Tag color="green" style={{ marginInlineEnd: 0 }}>
                                    {t("admin.storageTab.configured")}
                                </Tag>
                            ) : (
                                <Tag color="orange" style={{ marginInlineEnd: 0 }}>
                                    {t("admin.storageTab.pending")}
                                </Tag>
                            )}
                            {hasEncryptionPassphrase ? (
                                <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                                    {t("admin.backupTab.encryptedTag")}
                                </Tag>
                            ) : (
                                <Tag style={{ marginInlineEnd: 0 }}>{t("admin.backupTab.unencryptedTag")}</Tag>
                            )}
                            {settings?.config.scheduleEnabled ? (
                                <Tag color="cyan" style={{ marginInlineEnd: 0 }}>
                                    {t("admin.backupTab.scheduleOnTag")}
                                </Tag>
                            ) : (
                                <Tag style={{ marginInlineEnd: 0 }}>{t("admin.backupTab.scheduleOffTag")}</Tag>
                            )}
                            <Button
                                size="small"
                                icon={<HardDriveDownload className="size-3.5" />}
                                onClick={() => void handleFillFromPrimaryStorage()}
                                loading={fillingPrimary}
                            >
                                {t("admin.backupTab.fillPrimaryBtn")}
                            </Button>
                        </Space>
                    }
                >
                    <Alert
                        type="info"
                        showIcon
                        className="mb-4"
                        title={t("admin.backupTab.configAlertTitle")}
                        description={t("admin.backupTab.configAlertDesc")}
                    />
                    <Form
                        form={form}
                        layout="vertical"
                        initialValues={{
                            provider: "s3",
                            region: "auto",
                            prefix: "backups",
                            forcePathStyle: false,
                            scheduleEnabled: false,
                            intervalHours: 24,
                            keepCount: 7,
                            clearEncryptionPassphrase: false,
                        }}
                        onValuesChange={(changedValues) => {
                            if (
                                "endpoint" in changedValues ||
                                "accessKeyId" in changedValues ||
                                "secretAccessKey" in changedValues
                            ) {
                                setUsePrimarySecret(false);
                            }
                        }}
                        onFinish={handleSaveConfig}
                    >
                        <Row gutter={16}>
                            <Col xs={24} md={12}>
                                <Form.Item name="provider" label={t("admin.storageTab.providerLabel")} rules={[{ required: true }]}>
                                    <Select
                                        options={[
                                            { value: "r2", label: t("admin.storageTab.providerR2") },
                                            { value: "oss", label: t("admin.storageTab.providerOss") },
                                            { value: "cos", label: t("admin.storageTab.providerCos") },
                                            { value: "s3", label: t("admin.storageTab.providerS3") },
                                        ]}
                                    />
                                </Form.Item>
                            </Col>
                            <Col xs={24} md={12}>
                                <Form.Item
                                    name="bucket"
                                    label={t("admin.storageTab.bucketLabel")}
                                    rules={[{ required: true, whitespace: true, message: t("admin.storageTab.bucketReq") }]}
                                >
                                    <Input placeholder="my-offsite-backup-bucket" />
                                </Form.Item>
                            </Col>
                            <Col xs={24} md={12}>
                                <Form.Item
                                    name="region"
                                    label={t("admin.storageTab.regionLabel")}
                                    rules={[{ required: true, whitespace: true, message: t("admin.storageTab.regionReq") }]}
                                >
                                    <Input placeholder="auto / us-east-1 / cn-hangzhou" />
                                </Form.Item>
                            </Col>
                            <Col xs={24} md={12}>
                                <Form.Item name="endpoint" label={t("admin.storageTab.endpointLabel")}>
                                    <Input placeholder={t("admin.storageTab.endpointPlaceholder")} />
                                </Form.Item>
                            </Col>
                            <Col xs={24} md={12}>
                                <Form.Item
                                    name="accessKeyId"
                                    label={t("admin.storageTab.accessKeyLabel")}
                                    rules={[{ required: true, whitespace: true, message: t("admin.storageTab.accessKeyReq") }]}
                                >
                                    <Input placeholder="AccessKey ID" />
                                </Form.Item>
                            </Col>
                            <Col xs={24} md={12}>
                                <Form.Item
                                    name="secretAccessKey"
                                    label={`SecretAccessKey${
                                        settings?.config.secretAccessKeyPreview
                                            ? t("admin.storageTab.secretSavedSuffix", { preview: settings.config.secretAccessKeyPreview })
                                            : ""
                                    }`}
                                    extra={usePrimarySecret ? t("admin.backupTab.secretReusePrimaryHint") : undefined}
                                    rules={hasSecretKey || usePrimarySecret ? [] : [{ required: true, message: t("admin.storageTab.secretReq") }]}
                                >
                                    <Input.Password
                                        placeholder={
                                            usePrimarySecret
                                                ? t("admin.backupTab.secretReusePrimaryPlaceholder")
                                                : hasSecretKey
                                                  ? t("admin.storageTab.secretKeepPlaceholder")
                                                  : t("admin.storageTab.secretInputPlaceholder")
                                        }
                                    />
                                </Form.Item>
                            </Col>
                            <Col xs={24} md={12}>
                                <Form.Item
                                    name="prefix"
                                    label={t("admin.backupTab.prefixLabel")}
                                    rules={[{ required: true, whitespace: true, message: t("admin.backupTab.prefixReq") }]}
                                >
                                    <Input placeholder="backups" maxLength={120} />
                                </Form.Item>
                            </Col>
                            <Col xs={24} md={12}>
                                <Form.Item
                                    name="encryptionPassphrase"
                                    label={t("admin.backupTab.passphraseLabel")}
                                    extra={
                                        hasEncryptionPassphrase
                                            ? t("admin.backupTab.passphraseSavedHint")
                                            : t("admin.backupTab.passphraseOptionalHint")
                                    }
                                >
                                    <Input.Password
                                        disabled={Boolean(clearPassphraseWatch)}
                                        placeholder={
                                            hasEncryptionPassphrase
                                                ? t("admin.backupTab.passphraseKeepPlaceholder")
                                                : t("admin.backupTab.passphraseInputPlaceholder")
                                        }
                                    />
                                </Form.Item>
                                {hasEncryptionPassphrase ? (
                                    <Form.Item name="clearEncryptionPassphrase" valuePropName="checked" className="-mt-2 mb-3">
                                        <Checkbox
                                            onChange={(e) => {
                                                if (e.target.checked) {
                                                    form.setFieldValue("encryptionPassphrase", "");
                                                }
                                            }}
                                        >
                                            {t("admin.backupTab.clearPassphraseLabel")}
                                        </Checkbox>
                                    </Form.Item>
                                ) : null}
                            </Col>
                            <Col xs={24} md={12}>
                                <Form.Item
                                    name="intervalHours"
                                    label={t("admin.backupTab.intervalHoursLabel")}
                                    rules={[{ required: true, message: t("admin.backupTab.intervalHoursReq") }]}
                                >
                                    <InputNumber className="w-full" min={1} max={720} precision={0} />
                                </Form.Item>
                            </Col>
                            <Col xs={24} md={12}>
                                <Form.Item
                                    name="keepCount"
                                    label={t("admin.backupTab.keepCountLabel")}
                                    extra={t("admin.backupTab.keepCountHelp")}
                                    rules={[{ required: true, message: t("admin.backupTab.keepCountReq") }]}
                                >
                                    <InputNumber className="w-full" min={1} max={100} precision={0} />
                                </Form.Item>
                            </Col>
                            <Col xs={24} md={12}>
                                <Form.Item name="forcePathStyle" label={t("admin.storageTab.forcePathStyleLabel")} valuePropName="checked">
                                    <Switch />
                                </Form.Item>
                            </Col>
                            <Col xs={24} md={12}>
                                <Form.Item name="scheduleEnabled" label={t("admin.backupTab.scheduleEnabledLabel")} valuePropName="checked">
                                    <Switch />
                                </Form.Item>
                            </Col>
                        </Row>
                        <Space wrap>
                            <Button icon={<Wifi className="size-4" />} onClick={() => void handleTestConnection()} loading={testing}>
                                {t("admin.storageTab.testProbeBtn")}
                            </Button>
                            <Button type="primary" htmlType="submit" icon={<Save className="size-4" />} loading={saving}>
                                {t("admin.storageTab.saveConfigBtn")}
                            </Button>
                        </Space>
                    </Form>
                </Card>
            </Spin>

            <Card
                title={t("admin.backupTab.historyCardTitle")}
                extra={
                    <Space wrap>
                        <Button
                            type="primary"
                            icon={<ArchiveRestore className="size-4" />}
                            disabled={!configured || isTaskBusy}
                            loading={runningBackup}
                            onClick={() => {
                                setBackupNote("");
                                setBackupModalOpen(true);
                            }}
                        >
                            {t("admin.backupTab.backupNowBtn")}
                        </Button>
                        <Upload
                            showUploadList={false}
                            accept=".gz,.json.gz"
                            beforeUpload={handleBeforeUploadRestore}
                            disabled={isTaskBusy}
                        >
                            <Button icon={<UploadCloud className="size-4" />} disabled={isTaskBusy}>
                                {t("admin.backupTab.uploadRestoreBtn")}
                            </Button>
                        </Upload>
                        <Button icon={<RefreshCw className="size-4" />} loading={loadingList} onClick={() => void loadAll(true)}>
                            {t("admin.backupTab.refreshBtn")}
                        </Button>
                    </Space>
                }
            >
                {truncated ? (
                    <Alert
                        type="warning"
                        showIcon
                        className="mb-4"
                        title={t("admin.backupTab.truncatedTitle")}
                        description={t("admin.backupTab.truncatedDesc")}
                    />
                ) : null}

                <Table<BackupHistoryItem>
                    rowKey="key"
                    size="small"
                    className={ADMIN_TABLE_CLASS}
                    scroll={ADMIN_TABLE_SCROLL}
                    loading={loadingList}
                    dataSource={items}
                    locale={{
                        emptyText: configured ? t("admin.backupTab.emptyConfigured") : t("admin.backupTab.emptyUnconfigured"),
                    }}
                    pagination={{
                        defaultPageSize: 20,
                        showSizeChanger: true,
                        pageSizeOptions: [10, 20, 30, 50, 100],
                        showTotal: (count) => t("common.totalItems", { count }),
                    }}
                    columns={[
                        {
                            title: t("admin.backupTab.colFilename"),
                            dataIndex: "filename",
                            width: 280,
                            render: (filename: string) => (
                                <Typography.Text code ellipsis={{ tooltip: filename }} className="block max-w-[260px]">
                                    {filename}
                                </Typography.Text>
                            ),
                        },
                        {
                            title: t("admin.backupTab.colKind"),
                            dataIndex: "kind",
                            width: 110,
                            render: (kind: BackupHistoryKind) => {
                                const meta = getKindMeta(kind);
                                return (
                                    <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>
                                        {meta.label}
                                    </Tag>
                                );
                            },
                        },
                        {
                            title: t("admin.backupTab.colEncrypted"),
                            dataIndex: "encrypted",
                            width: 100,
                            render: (encrypted: boolean) => (
                                <Tag color={encrypted ? "blue" : "default"} style={{ marginInlineEnd: 0 }}>
                                    {encrypted ? t("admin.backupTab.encryptedTag") : t("admin.backupTab.unencryptedTag")}
                                </Tag>
                            ),
                        },
                        {
                            title: t("admin.backupTab.colSize"),
                            dataIndex: "bytes",
                            width: 100,
                            render: (bytes: number) => formatBytes(bytes),
                        },
                        {
                            title: t("admin.backupTab.colCreatedAt"),
                            dataIndex: "createdAt",
                            width: 180,
                            render: (value: string) => formatDateTime(value, locale),
                        },
                        {
                            title: t("common.actions"),
                            key: "actions",
                            fixed: "right",
                            width: 170,
                            render: (_, record) => (
                                <TableRowActions
                                    items={[
                                        {
                                            key: "download",
                                            label: t("common.download"),
                                            loading: downloadingKey === record.key,
                                            disabled: Boolean(downloadingKey && downloadingKey !== record.key) || isTaskBusy,
                                            onClick: () => void handleDownload(record),
                                        },
                                        {
                                            key: "restore",
                                            label: t("admin.backupTab.actionRestore"),
                                            danger: true,
                                            disabled: isTaskBusy,
                                            onClick: () => openRestoreFromS3(record),
                                        },
                                        {
                                            key: "delete",
                                            label: t("common.delete"),
                                            danger: true,
                                            loading: deletingKey === record.key,
                                            disabled: isTaskBusy,
                                            confirm: t("admin.backupTab.confirmDelete", { filename: record.filename }),
                                            onClick: () => void handleDelete(record),
                                        },
                                    ]}
                                />
                            ),
                        },
                    ]}
                />
            </Card>

            <Modal
                open={backupModalOpen}
                centered
                destroyOnHidden
                closable={!runningBackup}
                mask={{ closable: !runningBackup }}
                keyboard={!runningBackup}
                styles={{ body: { maxHeight: "calc(100vh - 180px)", overflowY: "auto" } }}
                title={t("admin.backupTab.backupModalTitle")}
                okText={t("admin.backupTab.backupModalConfirm")}
                confirmLoading={runningBackup}
                onCancel={() => {
                    if (!runningBackup) setBackupModalOpen(false);
                }}
                onOk={() => void handleConfirmRunBackup()}
            >
                <div className="flex flex-col gap-3">
                    <Typography.Text type="secondary">{t("admin.backupTab.backupModalDesc")}</Typography.Text>
                    <div>
                        <div className="mb-1.5 text-sm font-medium">{t("admin.backupTab.backupNoteLabel")}</div>
                        <Input
                            value={backupNote}
                            onChange={(e) => setBackupNote(e.target.value)}
                            maxLength={100}
                            placeholder={t("admin.backupTab.backupNotePlaceholder")}
                            disabled={runningBackup}
                        />
                    </div>
                </div>
            </Modal>

            <Modal
                open={Boolean(restoreTarget)}
                centered
                destroyOnHidden
                width={600}
                closable={!restoring}
                mask={{ closable: !restoring }}
                keyboard={!restoring}
                styles={{ body: { maxHeight: "calc(100vh - 180px)", overflowY: "auto" } }}
                title={t("admin.backupTab.restoreModalTitle")}
                okText={t("admin.backupTab.restoreConfirmBtn")}
                okButtonProps={{
                    danger: true,
                    disabled: restoreConfirmText.trim() !== "RESTORE",
                }}
                confirmLoading={restoring}
                onCancel={() => {
                    if (!restoring) setRestoreTarget(null);
                }}
                onOk={() => void handleConfirmRestore()}
            >
                {restoreTarget ? (
                    <div className="flex flex-col gap-4">
                        <div
                            className="rounded-lg border p-3"
                            style={{ borderColor: token.colorBorderSecondary, backgroundColor: token.colorFillAlter }}
                        >
                            <div className="mb-2 text-xs font-medium">{t("admin.backupTab.restoreTargetTitle")}</div>
                            <Row gutter={[12, 8]}>
                                <Col xs={24} sm={12}>
                                    <Typography.Text type="secondary" className="block text-xs">
                                        {t("admin.backupTab.colFilename")}
                                    </Typography.Text>
                                    <Typography.Text code ellipsis={{ tooltip: restoreTarget.mode === "s3" ? restoreTarget.item.filename : restoreTarget.file.name }}>
                                        {restoreTarget.mode === "s3" ? restoreTarget.item.filename : restoreTarget.file.name}
                                    </Typography.Text>
                                </Col>
                                <Col xs={12} sm={6}>
                                    <Typography.Text type="secondary" className="block text-xs">
                                        {t("admin.backupTab.colSize")}
                                    </Typography.Text>
                                    <span className="text-sm font-medium">
                                        {formatBytes(restoreTarget.mode === "s3" ? restoreTarget.item.bytes : restoreTarget.file.size)}
                                    </span>
                                </Col>
                                <Col xs={12} sm={6}>
                                    <Typography.Text type="secondary" className="block text-xs">
                                        {t("admin.backupTab.colKind")}
                                    </Typography.Text>
                                    {restoreTarget.mode === "s3" ? (
                                        <Tag color={getKindMeta(restoreTarget.item.kind).color} style={{ marginInlineEnd: 0 }}>
                                            {getKindMeta(restoreTarget.item.kind).label}
                                        </Tag>
                                    ) : (
                                        <Tag color="purple" style={{ marginInlineEnd: 0 }}>
                                            {t("admin.backupTab.kindLocalUpload")}
                                        </Tag>
                                    )}
                                </Col>
                                {restoreTarget.mode === "s3" ? (
                                    <Col xs={24}>
                                        <Typography.Text type="secondary" className="block text-xs">
                                            {t("admin.backupTab.colCreatedAt")}
                                        </Typography.Text>
                                        <span className="text-sm">{formatDateTime(restoreTarget.item.createdAt, locale)}</span>
                                    </Col>
                                ) : null}
                            </Row>
                        </div>

                        <Alert
                            type="error"
                            showIcon
                            title={t("admin.backupTab.restoreWarningTitle")}
                            description={t("admin.backupTab.restoreWarningDesc")}
                        />

                        {showPassphraseInput ? (
                            <div>
                                <div className="mb-1.5 text-sm font-medium">{t("admin.backupTab.decryptionPassphraseLabel")}</div>
                                <Input.Password
                                    value={decryptionPassphrase}
                                    onChange={(e) => setDecryptionPassphrase(e.target.value)}
                                    placeholder={
                                        restoreTarget.mode === "upload"
                                            ? t("admin.backupTab.decryptionPassphraseUploadPlaceholder")
                                            : t("admin.backupTab.decryptionPassphraseS3Placeholder")
                                    }
                                    disabled={restoring}
                                />
                            </div>
                        ) : null}

                        <div>
                            <Checkbox
                                checked={skipPreRestoreSnapshot}
                                onChange={(e) => setSkipPreRestoreSnapshot(e.target.checked)}
                                disabled={restoring}
                            >
                                {t("admin.backupTab.skipSnapshotLabel")}
                            </Checkbox>
                            <Typography.Text type="secondary" className="mt-1 block pl-6 text-xs">
                                {t("admin.backupTab.skipSnapshotDesc")}
                            </Typography.Text>
                        </div>

                        <div>
                            <div className="mb-1.5 text-sm font-medium">{t("admin.backupTab.restoreTypePrompt")}</div>
                            <Input
                                value={restoreConfirmText}
                                onChange={(e) => setRestoreConfirmText(e.target.value)}
                                placeholder="RESTORE"
                                disabled={restoring}
                            />
                        </div>
                    </div>
                ) : null}
            </Modal>

            <Modal
                open={Boolean(restoreResult)}
                centered
                destroyOnHidden
                width={560}
                closable={!restoreResult?.reloginRequired}
                mask={{ closable: false }}
                keyboard={!restoreResult?.reloginRequired}
                styles={{ body: { maxHeight: "calc(100vh - 180px)", overflowY: "auto" } }}
                title={t("admin.backupTab.resultModalTitle")}
                footer={[
                    <Button key="ok" type="primary" onClick={handleCloseRestoreResult}>
                        {restoreResult?.reloginRequired ? t("admin.backupTab.resultGoLoginBtn") : t("common.confirm")}
                    </Button>,
                ]}
                onCancel={handleCloseRestoreResult}
            >
                {restoreResult ? (
                    <div className="flex flex-col gap-3">
                        <Alert
                            type="success"
                            showIcon
                            title={t("admin.backupTab.resultSuccessTitle", { count: restoreResult.totalRows })}
                            description={t("admin.backupTab.resultSuccessDesc", {
                                time: formatDateTime(restoreResult.restoredAt, locale),
                                source: restoreResult.source,
                            })}
                        />

                        {restoreResult.preRestoreSnapshotKey ? (
                            <div
                                className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
                                style={{ borderColor: token.colorBorderSecondary, backgroundColor: token.colorFillAlter }}
                            >
                                <div className="min-w-0 flex-1">
                                    <Typography.Text type="secondary" className="block text-xs">
                                        {t("admin.backupTab.resultSnapshotLabel")}
                                    </Typography.Text>
                                    <Typography.Text code ellipsis={{ tooltip: restoreResult.preRestoreSnapshotKey }} className="block">
                                        {restoreResult.preRestoreSnapshotKey}
                                    </Typography.Text>
                                </div>
                                <Button
                                    size="small"
                                    icon={<Copy className="size-3.5" />}
                                    onClick={() => copyText(restoreResult.preRestoreSnapshotKey || "")}
                                >
                                    {t("common.copy")}
                                </Button>
                            </div>
                        ) : null}

                        {restoreResult.bucketMismatchWarning ? (
                            <Alert
                                type="warning"
                                showIcon
                                title={t("admin.backupTab.resultBucketMismatchTitle")}
                                description={
                                    <div className="flex flex-col gap-1">
                                        <span>{restoreResult.bucketMismatchWarning}</span>
                                        <Typography.Text type="secondary" className="text-xs">
                                            {t("admin.backupTab.resultBucketCompare", {
                                                source: restoreResult.sourceStorageBucket || "—",
                                                current: restoreResult.currentStorageBucket || "—",
                                            })}
                                        </Typography.Text>
                                    </div>
                                }
                            />
                        ) : null}

                        {restoreResult.reloginRequired ? (
                            <Alert
                                type="info"
                                showIcon
                                title={t("admin.backupTab.resultReloginTitle")}
                                description={t("admin.backupTab.resultReloginDesc")}
                            />
                        ) : null}
                    </div>
                ) : null}
            </Modal>
        </div>
    );
}
