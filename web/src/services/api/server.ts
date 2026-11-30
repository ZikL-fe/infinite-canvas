/** 后端服务 REST API 客户端：按业务域封装鉴权、个人中心、账本日志、对象存储直传、WebDAV 归档及后台管理接口。 */
import { saveAs } from "file-saver";

import i18n from "@/i18n";
import { detectImageMimeFromBlob, imageExtensionFromMime, replaceImageFilenameExtension } from "@/lib/image-utils";
import { useUserStore, type BootstrapStatus, type LocalUser, type UserRole, type UserStatus } from "@/stores/use-user-store";
import { fetchServer, requestServer } from "./server-http";
import type {
    AccountInvitesResponse,
    AccountOverviewResponse,
    AccountProfileResponse,
    AccountSessionItem,
    AdminAuthPolicy,
    AdminAuthRateLimitPolicy,
    AdminAuthSettings,
    AdminBackupConfigForm,
    AdminBackupListResponse,
    AdminBackupRestoreResponse,
    AdminBackupRunResponse,
    AdminBackupSettingsResponse,
    AdminBackupTestForm,
    AdminChannelItem,
    AdminChannelModel,
    AdminMailSettings,
    AdminMailSettingsForm,
    AdminOverview,
    AdminStorageExpiryPolicy,
    AdminStorageExpiryPolicyForm,
    AdminUserDetailResponse,
    AdminUserItem,
    AdminWebdavSettings,
    AnalyticsDashboardResponse,
    AnnouncementItem,
    AnnouncementLevel,
    CreditLedgerItem,
    CreditLedgerSummary,
    DashboardRange,
    MediaItem,
    MediaSourceModule,
    PlatformAnalyticsPolicy,
    PlatformGlobalNotice,
    PlatformInvitePolicy,
    RedeemCodeItem,
    RedeemCodeKind,
    RuntimeConfigResponse,
    RuntimeNotificationsResponse,
    S3StorageConfigForm,
    S3StorageSettingsResponse,
    StorageExpirySweepResult,
    StorageGrantItem,
    UserWebdavView,
    WorkspaceDataItem,
} from "./server-types";

export * from "./server-http";
export * from "./server-types";

export const accountApi = {
    getOverview: (days = 7) => requestServer<AccountOverviewResponse>(`/account/overview?days=${days}`),
    getDashboard: (range: DashboardRange = "24h", force = false) =>
        requestServer<AnalyticsDashboardResponse>(`/account/dashboard?range=${range}&force=${force ? 1 : 0}`),
    getInvites: (page = 1, pageSize = 20) =>
        requestServer<AccountInvitesResponse>(`/account/invites?page=${page}&pageSize=${pageSize}`),
    getProfile: () => requestServer<AccountProfileResponse>("/account/profile"),
    sendEmailBindCode: (email: string) =>
        requestServer<{ ok: boolean; cooldownSeconds: number; expiresInMinutes: number }>("/account/email/send-code", {
            method: "POST",
            body: JSON.stringify({ email }),
        }),
    updateProfile: (payload: {
        displayName?: string;
        email?: string;
        emailCode?: string;
        avatarUrl?: string;
        lowBalanceAlertEnabled?: boolean | null;
        lowBalanceThreshold?: number | null;
    }) => requestServer<{ user: LocalUser }>("/account/profile", { method: "PATCH", body: JSON.stringify(payload) }),
    sendChangePasswordCode: () =>
        requestServer<{ ok: boolean; cooldownSeconds: number; expiresInMinutes: number }>("/account/change-password/send-code", {
            method: "POST",
        }),
    changePassword: (payload: {
        mode?: "password" | "email";
        currentPassword?: string;
        emailCode?: string;
        newPassword: string;
        revokeOtherSessions?: boolean;
    }) =>
        requestServer<{ ok: boolean }>("/account/change-password", {
            method: "POST",
            body: JSON.stringify({ ...payload, currentRefreshToken: useUserStore.getState().refreshToken }),
        }),
    listSessions: () =>
        requestServer<{ items: AccountSessionItem[] }>("/account/sessions", {
            headers: useUserStore.getState().refreshToken ? { "X-Refresh-Token": useUserStore.getState().refreshToken } : {},
        }),
    revokeSession: (id: string) => requestServer<{ ok: boolean }>(`/account/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
    revokeOtherSessions: () =>
        requestServer<{ ok: boolean }>("/account/sessions/revoke-others", {
            method: "POST",
            body: JSON.stringify({ currentRefreshToken: useUserStore.getState().refreshToken }),
        }),
};

export const authApi = {
    getBootstrapStatus: () => requestServer<BootstrapStatus>("/auth/bootstrap-status", {}, false),
    sendRegisterCode: (email: string) =>
        requestServer<{ ok: boolean; cooldownSeconds: number; expiresInMinutes: number }>(
            "/auth/send-register-code",
            { method: "POST", body: JSON.stringify({ email }) },
            false,
        ),
    register: (payload: { username: string; password: string; email?: string; emailCode?: string; displayName?: string; inviteCode?: string }) =>
        requestServer<{ user: LocalUser; accessToken: string; refreshToken: string }>("/auth/register", { method: "POST", body: JSON.stringify(payload) }, false),
    login: (payload: { account: string; password: string }) =>
        requestServer<{ user: LocalUser; accessToken: string; refreshToken: string }>("/auth/login", { method: "POST", body: JSON.stringify(payload) }, false),
    sendForgotPasswordCode: (email: string) =>
        requestServer<{ ok: boolean; cooldownSeconds: number; expiresInMinutes: number }>(
            "/auth/forgot-password/send-code",
            { method: "POST", body: JSON.stringify({ email }) },
            false,
        ),
    resetPasswordByEmail: (payload: { email: string; code: string; newPassword: string }) =>
        requestServer<{ ok: boolean }>("/auth/forgot-password/reset", { method: "POST", body: JSON.stringify(payload) }, false),
    logout: async () => {
        const { refreshToken } = useUserStore.getState();
        if (!refreshToken) return;
        await requestServer<{ ok: boolean }>("/auth/logout", { method: "POST", body: JSON.stringify({ refreshToken }) }, false).catch(() => undefined);
    },
    me: () => requestServer<{ user: LocalUser }>("/auth/me"),
};

/** 根据云端媒体记录推导下载文件名。 */
export function mediaDownloadFilename(record: Pick<MediaItem, "id" | "objectKey" | "mimeType" | "kind">) {
    const ext =
        record.kind === "video"
            ? record.mimeType?.split("/")[1]?.split("+")[0] || "mp4"
            : record.kind === "audio"
              ? record.mimeType?.split("/")[1]?.split("+")[0] || "mp3"
              : imageExtensionFromMime(record.mimeType);
    return record.objectKey.split("/").pop() || `media-${record.id.replace(/:/g, "_")}.${ext}`;
}

export const storageApi = {
    presignUpload: (payload: { mediaId?: string; filename?: string; kind: "image" | "video" | "audio" | "file"; mimeType: string; bytes?: number; width?: number; height?: number; durationMs?: number; sourceType?: "upload" | "ai_generated" | "canvas_import" }) =>
        requestServer<{ alreadyExists?: boolean; mediaId: string; objectKey: string; uploadUrl: string; expiresIn: number; headers: Record<string, string> }>("/storage/presign-upload", { method: "POST", body: JSON.stringify(payload) }),
    confirmUpload: (payload: { mediaId: string; width?: number; height?: number; durationMs?: number }) =>
        requestServer<{ media: MediaItem; url: string; storageUsedBytes?: number; storageQuotaBytes?: number }>("/storage/confirm", { method: "POST", body: JSON.stringify(payload) }),
    checkExists: (mediaIds: string[]) =>
        requestServer<{ existingIds: string[] }>("/storage/check-exists", { method: "POST", body: JSON.stringify({ mediaIds }) }),
    list: (params?: { q?: string; kind?: string; sourceType?: string; module?: string; page?: number; pageSize?: number; includeStats?: boolean }) => {
        const query = new URLSearchParams();
        if (params?.q) query.set("q", params.q);
        if (params?.kind) query.set("kind", params.kind);
        if (params?.sourceType) query.set("sourceType", params.sourceType);
        if (params?.module) query.set("module", params.module);
        if (params?.page) query.set("page", String(params.page));
        if (params?.pageSize) query.set("pageSize", String(params.pageSize));
        if (params?.includeStats) query.set("includeStats", "1");
        const suffix = query.size ? `?${query.toString()}` : "";
        return requestServer<{
            items: MediaItem[];
            total?: number;
            page?: number;
            pageSize?: number;
            workspaceStats?: { canvasProjects: number; imageLogs: number; videoLogs: number; assets: number };
        }>(`/storage/list${suffix}`);
    },
    getByTasks: async (taskIds: string[]) => {
        const clean = Array.from(new Set(taskIds.map((id) => id.trim()).filter(Boolean)));
        const empty = {
            itemsByTask: {} as Record<string, MediaItem[]>,
            processingTaskIds: [] as string[],
            textByTask: {} as Record<string, string>,
            videoTaskByClientTask: {} as Record<string, { taskId: string; provider?: string; model?: string; status?: string }>,
            errorByTask: {} as Record<string, string>,
            durationByTask: {} as Record<string, number>,
        };
        if (!clean.length) return empty;
        type TasksResponse = typeof empty;
        const chunks: string[][] = [];
        for (let i = 0; i < clean.length; i += 50) {
            chunks.push(clean.slice(i, i + 50));
        }
        const results = await Promise.all(
            chunks.map((chunk) => requestServer<TasksResponse>(`/storage/by-tasks?taskIds=${encodeURIComponent(chunk.join(","))}`)),
        );
        if (results.length === 1) return results[0];
        const merged: TasksResponse = { itemsByTask: {}, processingTaskIds: [], textByTask: {}, videoTaskByClientTask: {}, errorByTask: {}, durationByTask: {} };
        const procSet = new Set<string>();
        for (const res of results) {
            Object.assign(merged.itemsByTask, res.itemsByTask);
            Object.assign(merged.textByTask, res.textByTask);
            Object.assign(merged.videoTaskByClientTask, res.videoTaskByClientTask);
            Object.assign(merged.errorByTask, res.errorByTask);
            Object.assign(merged.durationByTask, res.durationByTask || {});
            res.processingTaskIds.forEach((id) => procSet.add(id));
        }
        merged.processingTaskIds = [...procSet];
        return merged;
    },
    getUrl: (mediaId: string) => requestServer<{ mediaId: string; url: string; expiresIn: number }>(`/storage/url/${encodeURIComponent(mediaId)}`),
    downloadBlob: async (mediaId: string) => {
        const response = await fetchServer(`/storage/download/${encodeURIComponent(mediaId)}`);
        return response.blob();
    },
    getLedgerMedia: (ledgerId: string) => requestServer<{ items: MediaItem[] }>(`/storage/ledger-media/${encodeURIComponent(ledgerId)}`),
    getThumbnailUrl: (mediaId: string) => requestServer<{ mediaId: string; thumbnailUrl: string }>(`/storage/thumbnail/${encodeURIComponent(mediaId)}`),
    uploadThumbnail: async (mediaId: string, blob: Blob) => {
        const form = new FormData();
        form.append("file", blob, "thumb.webp");
        const res = await requestServer<{ ok: boolean; userId?: string; thumbnailUrl: string; thumbBytes?: number; storageUsedBytes?: number }>(
            `/storage/thumbnail/${encodeURIComponent(mediaId)}`,
            {
                method: "POST",
                body: form,
            },
        );
        const currentUser = useUserStore.getState().user;
        if (currentUser && typeof res.storageUsedBytes === "number" && (!res.userId || res.userId === currentUser.id)) {
            useUserStore.getState().setUser({
                ...currentUser,
                storageUsedBytes: res.storageUsedBytes,
            });
        }
        return res;
    },
    getUrls: (mediaIds: string[]) =>
        requestServer<{ urls: Record<string, string>; thumbnailUrls?: Record<string, string>; expiresIn?: number }>("/storage/urls", {
            method: "POST",
            body: JSON.stringify({ mediaIds }),
        }),
    remove: (mediaId: string) => requestServer<{ ok: boolean }>(`/storage/${encodeURIComponent(mediaId)}`, { method: "DELETE" }),
    batchRemove: (mediaIds: string[]) =>
        requestServer<{ ok: boolean; deletedCount: number; freedBytes: number; failedCount?: number; firstError?: string }>("/storage/batch-delete", {
            method: "POST",
            body: JSON.stringify({ mediaIds }),
        }),
    getGrants: () =>
        requestServer<{
            storageUsedBytes: number;
            storageQuotaBytes: number;
            storageQuotaExpiresAt: string | null;
            storageWarningDays?: number;
            storageExpiringAt?: string | null;
            storageExpiringBytes?: number;
            storageRemainingAfterExpiryBytes?: number | null;
            storageExpiringWillExceed?: boolean;
            storagePermanentBytes?: number;
            storageTimedBytes?: number;
            storageTimedExpiresAt?: string | null;
            storageGracePeriodDays?: number;
            storageGraceEndsAt?: string | null;
            storageExpiryEnabled?: boolean;
            baseQuotaBytes: number;
            baseExpiresAt: string | null;
            grantsQuotaBytes: number;
            grants: StorageGrantItem[];
        }>("/storage/grants"),
    redeem: (code: string) =>
        requestServer<{
            ok: boolean;
            kind: "storage";
            storageBytesAdded: number;
            storageDurationDays: number | null;
            expiresAt: string | null;
            storageQuotaBytes: number;
            storageQuotaExpiresAt: string | null;
            storageWarningDays?: number;
            storageExpiringAt?: string | null;
            storageExpiringBytes?: number;
            storageRemainingAfterExpiryBytes?: number | null;
            storageExpiringWillExceed?: boolean;
            storagePermanentBytes?: number;
            storageTimedBytes?: number;
            storageTimedExpiresAt?: string | null;
            storageGracePeriodDays?: number;
            storageGraceEndsAt?: string | null;
            storageExpiryEnabled?: boolean;
            baseQuotaBytes: number;
            baseExpiresAt: string | null;
            grantsQuotaBytes: number;
            grants: StorageGrantItem[];
        }>("/storage/redeem", { method: "POST", body: JSON.stringify({ code }) }),
    /** 通过鉴权下载接口拉取文件 Blob 并触发本地保存，避免直接打开跨域 S3 预签名链接。 */
    async downloadFile(record: Pick<MediaItem, "id" | "objectKey" | "mimeType" | "kind">, filename?: string) {
        const blob = await storageApi.downloadBlob(record.id);
        let resolvedName = filename || mediaDownloadFilename(record);
        if (!filename && record.kind === "image") {
            const realMime = await detectImageMimeFromBlob(blob, record.mimeType);
            resolvedName = replaceImageFilenameExtension(resolvedName, realMime);
        }
        saveAs(blob, resolvedName);
    },
    async uploadBlobWithKey(
        mediaId: string,
        blob: Blob,
        kind: "image" | "video" | "audio" | "file",
        meta?: { width?: number; height?: number; durationMs?: number; filename?: string; sourceType?: "upload" | "ai_generated" | "canvas_import" },
    ) {
        const mimeType = blob.type || "application/octet-stream";
        const presign = await storageApi.presignUpload({
            mediaId,
            filename: meta?.filename,
            kind,
            mimeType,
            bytes: blob.size,
            width: meta?.width,
            height: meta?.height,
            durationMs: meta?.durationMs,
            sourceType: meta?.sourceType,
        });
        if (presign.alreadyExists) {
            return { mediaId, url: "" };
        }
        const uploadRes = await fetch(presign.uploadUrl, {
            method: "PUT",
            headers: presign.headers,
            body: blob,
        });
        if (!uploadRes.ok) {
            throw new Error(i18n.t("apiErrors.s3UploadFailed", { status: uploadRes.status }));
        }
        const confirmed = await storageApi.confirmUpload({
            mediaId: presign.mediaId,
            width: meta?.width,
            height: meta?.height,
            durationMs: meta?.durationMs,
        });
        const currentUser = useUserStore.getState().user;
        if (currentUser && typeof confirmed.storageUsedBytes === "number") {
            useUserStore.getState().setUser({
                ...currentUser,
                storageUsedBytes: confirmed.storageUsedBytes,
                ...(typeof confirmed.storageQuotaBytes === "number" ? { storageQuotaBytes: confirmed.storageQuotaBytes } : {}),
            });
        }
        return { mediaId: confirmed.media.id, url: confirmed.url };
    },
    async uploadFile(file: File, kind?: "image" | "video" | "audio" | "file") {
        const detectedKind = kind || (file.type.startsWith("image/") ? "image" : file.type.startsWith("video/") ? "video" : file.type.startsWith("audio/") ? "audio" : "file");
        const mimeType = file.type || "application/octet-stream";
        const presign = await storageApi.presignUpload({ filename: file.name, kind: detectedKind, mimeType, bytes: file.size });
        const uploadRes = await fetch(presign.uploadUrl, {
            method: "PUT",
            headers: presign.headers,
            body: file,
        });
        if (!uploadRes.ok) {
            throw new Error(i18n.t("apiErrors.s3UploadFailed", { status: uploadRes.status }));
        }
        return storageApi.confirmUpload({ mediaId: presign.mediaId });
    },
    uploadToWebdav: (storageKey: string, blob: Blob, kind: "image" | "video" | "audio" | "file", filename?: string) => {
        const form = new FormData();
        form.append("file", blob, filename || `${storageKey.replace(/:/g, "_")}`);
        form.append("kind", kind);
        form.append("storageKey", storageKey);
        if (filename) form.append("filename", filename);
        return requestServer<{ ok: boolean; path: string; bytes: number; usedBytes: number; quotaBytes: number | null }>("/storage/webdav/upload", {
            method: "POST",
            body: form,
        });
    },
};

export const canvasApi = {
    listProjects: (withStats = false, updatedSince?: string) => {
        const query = new URLSearchParams();
        if (withStats) query.set("withStats", "1");
        if (updatedSince) query.set("updatedSince", updatedSince);
        const suffix = query.size ? `?${query.toString()}` : "";
        return requestServer<{
            projects: Record<string, unknown>[];
            deletedProjects: { id: string; deletedAt: string }[];
            incremental?: boolean;
            syncedAt?: string;
        }>(`/canvas/projects${suffix}`);
    },
    saveProject: (id: string, payload: Record<string, unknown>, options?: { keepalive?: boolean }) =>
        requestServer<{ project: Record<string, unknown> | null; skippedDeleted?: boolean; deletedMediaCount?: number }>(
            `/canvas/projects/${encodeURIComponent(id)}`,
            { method: "PUT", body: JSON.stringify(payload), ...(options?.keepalive ? { keepalive: true } : {}) },
        ),
    deleteProjects: (ids: string[]) =>
        requestServer<{ ok: boolean; deletedMediaCount?: number }>("/canvas/projects/batch-delete", { method: "POST", body: JSON.stringify({ ids }) }),
};

export const workbenchApi = {
    listLogs: (kind: "image" | "video", withStats = false, updatedSince?: string) => {
        const query = new URLSearchParams({ kind });
        if (withStats) query.set("withStats", "1");
        if (updatedSince) query.set("updatedSince", updatedSince);
        return requestServer<{
            logs: Record<string, unknown>[];
            deletedIds: { id: string; deletedAt: string }[];
            incremental?: boolean;
            syncedAt?: string;
        }>(`/workbench/logs?${query.toString()}`);
    },
    saveLog: (id: string, payload: Record<string, unknown>) =>
        requestServer<{ ok: boolean; skippedDeleted?: boolean; deletedMediaCount?: number }>(
            `/workbench/logs/${encodeURIComponent(id)}`,
            { method: "PUT", body: JSON.stringify(payload) },
        ),
    deleteLogs: (ids: string[], kind?: "image" | "video") =>
        requestServer<{ ok: boolean; deletedMediaCount?: number }>("/workbench/logs/batch-delete", {
            method: "POST",
            body: JSON.stringify({ ids, ...(kind ? { kind } : {}) }),
        }),
};

export const assetsApi = {
    list: () => requestServer<{ assets: Record<string, unknown>[]; deletedIds: { id: string; deletedAt: string }[] }>("/assets"),
    save: (id: string, payload: Record<string, unknown>) =>
        requestServer<{ ok: boolean; skippedDeleted?: boolean; deletedMediaCount?: number }>(`/assets/${encodeURIComponent(id)}`, {
            method: "PUT",
            body: JSON.stringify(payload),
        }),
    remove: (id: string) => requestServer<{ ok: boolean; deletedMediaCount?: number }>(`/assets/${encodeURIComponent(id)}`, { method: "DELETE" }),
    batchRemove: (ids: string[]) =>
        requestServer<{ ok: boolean; deletedCount: number; deletedMediaCount?: number }>("/assets/batch-delete", {
            method: "POST",
            body: JSON.stringify({ ids }),
        }),
};

export const runtimeApi = {
    getConfig: () => requestServer<RuntimeConfigResponse>("/runtime/config"),
    getNotifications: () => requestServer<RuntimeNotificationsResponse>("/runtime/notifications", {}, false),
};

export const billingApi = {
    getLedger: (params?: { logId?: string; taskStatus?: string; category?: "usage" | "recharge"; reason?: string; model?: string; group?: string; startDate?: string; endDate?: string; page?: number; pageSize?: number }) => {
        const query = new URLSearchParams();
        if (params?.logId) query.set("logId", params.logId);
        if (params?.taskStatus) query.set("taskStatus", params.taskStatus);
        if (params?.category) query.set("category", params.category);
        if (params?.reason) query.set("reason", params.reason);
        if (params?.model) query.set("model", params.model);
        if (params?.group) query.set("group", params.group);
        if (params?.startDate) query.set("startDate", params.startDate);
        if (params?.endDate) query.set("endDate", params.endDate);
        if (params?.page) query.set("page", String(params.page));
        if (params?.pageSize) query.set("pageSize", String(params.pageSize));
        const suffix = query.size ? `?${query.toString()}` : "";
        return requestServer<{
            balance: number;
            items: CreditLedgerItem[];
            total: number;
            page: number;
            pageSize: number;
            summary: CreditLedgerSummary;
        }>(`/billing/ledger${suffix}`);
    },
    redeem: (code: string) =>
        requestServer<{ ok: boolean; creditsAdded: number; balance: number }>("/billing/redeem", {
            method: "POST",
            body: JSON.stringify({ code }),
        }),
};

let balanceRefreshTimer: ReturnType<typeof setTimeout> | null = null;
export function scheduleRefreshUserBalance() {
    if (!useUserStore.getState().accessToken) return;
    if (balanceRefreshTimer) clearTimeout(balanceRefreshTimer);
    balanceRefreshTimer = setTimeout(() => {
        balanceRefreshTimer = null;
        void authApi
            .me()
            .then((res) => useUserStore.getState().setUser(res.user))
            .catch(() => undefined);
    }, 350);
}

export const adminApi = {
    getOverview: (days = 7) => requestServer<AdminOverview>(`/admin/overview?days=${days}`),
    getDashboard: (range: DashboardRange = "24h", force = false) =>
        requestServer<AnalyticsDashboardResponse>(`/admin/dashboard?range=${range}&force=${force ? 1 : 0}`),
    listAnnouncements: () => requestServer<{ items: AnnouncementItem[]; notice: PlatformGlobalNotice }>("/admin/announcements"),
    saveGlobalNotice: (payload: { enabled: boolean; title?: string; content?: string }) =>
        requestServer<{ notice: PlatformGlobalNotice }>("/admin/announcements/notice", { method: "PUT", body: JSON.stringify(payload) }),
    createAnnouncement: (payload: { title: string; content: string; level: AnnouncementLevel; isPinned: boolean; isPublished: boolean; createdAt?: string }) =>
        requestServer<{ item: AnnouncementItem }>("/admin/announcements", { method: "POST", body: JSON.stringify(payload) }),
    updateAnnouncement: (id: string, payload: Partial<{ title: string; content: string; level: AnnouncementLevel; isPinned: boolean; isPublished: boolean; createdAt?: string }>) =>
        requestServer<{ item: AnnouncementItem }>(`/admin/announcements/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(payload) }),
    deleteAnnouncement: (id: string) => requestServer<{ ok: boolean }>(`/admin/announcements/${encodeURIComponent(id)}`, { method: "DELETE" }),
    listUsers: (params?: { q?: string; role?: string; status?: string; sort?: string; page?: number; pageSize?: number }) => {
        const query = new URLSearchParams();
        if (params?.q) query.set("q", params.q);
        if (params?.role) query.set("role", params.role);
        if (params?.status) query.set("status", params.status);
        if (params?.sort) query.set("sort", params.sort);
        if (params?.page) query.set("page", String(params.page));
        if (params?.pageSize) query.set("pageSize", String(params.pageSize));
        const suffix = query.size ? `?${query.toString()}` : "";
        return requestServer<{ items: AdminUserItem[]; total: number; page: number; pageSize: number }>(`/admin/users${suffix}`);
    },
    getUserDetail: (id: string, days = 7) =>
        requestServer<AdminUserDetailResponse>(`/admin/users/${encodeURIComponent(id)}/detail?days=${days}`),
    updateUser: (id: string, payload: { role?: UserRole; status?: UserStatus }) =>
        requestServer<{ user: AdminUserItem }>(`/admin/users/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(payload) }),
    resetUserPassword: (id: string, payload: { newPassword: string; revokeSessions?: boolean }) =>
        requestServer<{ ok: boolean }>(`/admin/users/${encodeURIComponent(id)}/password`, { method: "POST", body: JSON.stringify(payload) }),
    adjustUserCredits: (id: string, payload: { delta?: number; clear?: boolean; note?: string }) =>
        requestServer<{ ok: boolean; balance: number }>(`/admin/users/${encodeURIComponent(id)}/credits`, { method: "POST", body: JSON.stringify(payload) }),
    updateUserStorageQuota: (id: string, payload: { storageQuotaBytes: number; storageQuotaExpiresAt?: string | null; recalculateUsedBytes?: boolean }) =>
        requestServer<{
            ok: boolean;
            storageQuotaBytes: number;
            storageQuotaExpiresAt: string | null;
            baseStorageQuotaBytes: number;
            baseStorageQuotaExpiresAt: string | null;
            storageGrantsQuotaBytes: number;
            storageUsedBytes: number;
        }>(`/admin/users/${encodeURIComponent(id)}/storage-quota`, { method: "PUT", body: JSON.stringify(payload) }),
    getUserStorageGrants: (id: string) =>
        requestServer<{
            storageUsedBytes: number;
            storageQuotaBytes: number;
            storageQuotaExpiresAt: string | null;
            baseStorageQuotaBytes: number;
            baseStorageQuotaExpiresAt: string | null;
            storageGrantsQuotaBytes: number;
            grants: StorageGrantItem[];
        }>(`/admin/users/${encodeURIComponent(id)}/storage-grants`),
    updateStorageGrantStatus: (grantId: string, status: "active" | "revoked") =>
        requestServer<{ ok: boolean; grant: StorageGrantItem }>(`/admin/storage-grants/${encodeURIComponent(grantId)}`, {
            method: "PATCH",
            body: JSON.stringify({ status }),
        }),
    getStorageSettings: () => requestServer<S3StorageSettingsResponse>("/admin/settings/storage"),
    saveStorageSettings: (payload: S3StorageConfigForm) =>
        requestServer<{ ok: boolean; secretAccessKeyPreview: string }>("/admin/settings/storage", { method: "PUT", body: JSON.stringify(payload) }),
    testStorageSettings: (payload: S3StorageConfigForm) =>
        requestServer<{ ok: boolean; message: string }>("/admin/settings/storage/test", { method: "POST", body: JSON.stringify(payload) }),
    getBackupSettings: () => requestServer<AdminBackupSettingsResponse>("/admin/backups/settings"),
    saveBackupSettings: (payload: AdminBackupConfigForm) =>
        requestServer<AdminBackupSettingsResponse>("/admin/backups/settings", { method: "PUT", body: JSON.stringify(payload) }),
    testBackupSettings: (payload: AdminBackupTestForm) =>
        requestServer<{ ok: boolean; message: string }>("/admin/backups/test", { method: "POST", body: JSON.stringify(payload) }),
    listBackups: () => requestServer<AdminBackupListResponse>("/admin/backups"),
    runBackupNow: (payload?: { note?: string }) =>
        requestServer<AdminBackupRunResponse>("/admin/backups/run", { method: "POST", body: JSON.stringify(payload || {}) }),
    downloadBackup: async (key: string, filename?: string) => {
        const response = await fetchServer(`/admin/backups/download?key=${encodeURIComponent(key)}`);
        const blob = await response.blob();
        const fallbackName = key.split("/").pop() || "backup.json.gz";
        saveAs(blob, filename || fallbackName);
    },
    deleteBackup: (key: string) => requestServer<{ ok: boolean }>(`/admin/backups?key=${encodeURIComponent(key)}`, { method: "DELETE" }),
    restoreBackupFromS3: (payload: { key: string; decryptionPassphrase?: string; skipPreRestoreSnapshot?: boolean }) =>
        requestServer<AdminBackupRestoreResponse>("/admin/backups/restore-s3", { method: "POST", body: JSON.stringify(payload) }),
    restoreBackupFromUpload: (payload: { file: File; decryptionPassphrase?: string; skipPreRestoreSnapshot?: boolean }) => {
        const form = new FormData();
        form.append("file", payload.file, payload.file.name);
        if (payload.decryptionPassphrase) form.append("decryptionPassphrase", payload.decryptionPassphrase);
        if (payload.skipPreRestoreSnapshot) form.append("skipPreRestoreSnapshot", "true");
        return requestServer<AdminBackupRestoreResponse>("/admin/backups/restore-upload", {
            method: "POST",
            body: form,
        });
    },
    getAuthSettings: () => requestServer<AdminAuthSettings>("/admin/settings/auth"),
    saveAuthSettings: (payload: { allowRegister: boolean; requireEmailOnRegister?: boolean; rateLimit?: AdminAuthRateLimitPolicy }) =>
        requestServer<AdminAuthPolicy>("/admin/settings/auth", { method: "PUT", body: JSON.stringify(payload) }),
    getInviteSettings: () => requestServer<PlatformInvitePolicy>("/admin/settings/invite"),
    saveInviteSettings: (payload: PlatformInvitePolicy) =>
        requestServer<{ ok: boolean } & PlatformInvitePolicy>("/admin/settings/invite", { method: "PUT", body: JSON.stringify(payload) }),
    getMailSettings: () => requestServer<AdminMailSettings>("/admin/settings/mail"),
    saveMailSettings: (payload: AdminMailSettingsForm) =>
        requestServer<{ ok: boolean; ready: boolean; passwordPreview: string }>("/admin/settings/mail", { method: "PUT", body: JSON.stringify(payload) }),
    testMailSettings: (payload: AdminMailSettingsForm & { testTo: string }) =>
        requestServer<{ ok: boolean; message: string }>("/admin/settings/mail/test", { method: "POST", body: JSON.stringify(payload) }),
    getStorageExpirySettings: () => requestServer<AdminStorageExpiryPolicy>("/admin/settings/storage-expiry"),
    saveStorageExpirySettings: (payload: AdminStorageExpiryPolicyForm) =>
        requestServer<{ ok: boolean } & AdminStorageExpiryPolicy>("/admin/settings/storage-expiry", { method: "PUT", body: JSON.stringify(payload) }),
    runStorageExpirySweep: (payload?: { dryRun?: boolean; userId?: string }) =>
        requestServer<StorageExpirySweepResult>("/admin/settings/storage-expiry/run", {
            method: "POST",
            body: JSON.stringify({
                dryRun: Boolean(payload?.dryRun),
                ...(payload?.userId ? { userId: payload.userId } : {}),
            }),
        }),
    getAnalyticsSettings: () => requestServer<PlatformAnalyticsPolicy>("/admin/settings/analytics"),
    saveAnalyticsSettings: (payload: PlatformAnalyticsPolicy) =>
        requestServer<{ ok: boolean } & PlatformAnalyticsPolicy>("/admin/settings/analytics", {
            method: "PUT",
            body: JSON.stringify(payload),
        }),
    cleanupUsageLogs: (retentionDays?: number) =>
        requestServer<{ ok: boolean; retentionDays: number; deletedCount: number }>("/admin/settings/analytics/cleanup-logs", {
            method: "POST",
            body: JSON.stringify(retentionDays ? { retentionDays } : {}),
        }),
    getChannelSettings: () => requestServer<{ channels: AdminChannelItem[] }>("/admin/settings/channels"),
    saveChannelSettings: (channels: AdminChannelItem[]) =>
        requestServer<{ ok: boolean }>("/admin/settings/channels", { method: "PUT", body: JSON.stringify({ channels }) }),
    fetchChannelModels: (payload: { id?: string; baseUrl: string; apiKey?: string; apiFormat: "openai" | "gemini" }) =>
        requestServer<{ models: string[] }>("/admin/settings/channels/fetch-models", { method: "POST", body: JSON.stringify(payload) }),
    getWebdavSettings: () => requestServer<AdminWebdavSettings>("/admin/settings/webdav"),
    saveWebdavSettings: (payload: { enabled: boolean; url: string; username: string; password?: string; baseDirectory: string; autoAssignNewUsers: boolean }) =>
        requestServer<{ ok: boolean }>("/admin/settings/webdav", { method: "PUT", body: JSON.stringify(payload) }),
    testWebdavSettings: (payload: { enabled: boolean; url: string; username: string; password?: string; baseDirectory: string; autoAssignNewUsers: boolean }) =>
        requestServer<{ ok: boolean; message: string }>("/admin/settings/webdav/test", { method: "POST", body: JSON.stringify(payload) }),
    assignUserWebdav: (
        userId: string,
        payload: {
            enabled: boolean;
            url?: string;
            username?: string;
            password?: string;
            directory?: string;
            quotaBytes?: number | null;
            expiresAt?: string | null;
            resetUsedBytes?: boolean;
        },
    ) => requestServer<{ ok: boolean; webdavConfig: UserWebdavView }>(`/admin/users/${encodeURIComponent(userId)}/webdav`, { method: "PUT", body: JSON.stringify(payload) }),
    listMedia: (params?: { q?: string; kind?: string; module?: string; page?: number; pageSize?: number }) => {
        const query = new URLSearchParams();
        if (params?.q) query.set("q", params.q);
        if (params?.kind) query.set("kind", params.kind);
        if (params?.module) query.set("module", params.module);
        if (params?.page) query.set("page", String(params.page));
        if (params?.pageSize) query.set("pageSize", String(params.pageSize));
        const suffix = query.size ? `?${query.toString()}` : "";
        return requestServer<{
            items: MediaItem[];
            total: number;
            filteredBytes?: number;
            page: number;
            pageSize: number;
            workspaceStats?: { canvasProjects: number; imageLogs: number; videoLogs: number };
        }>(`/admin/media${suffix}`);
    },
    deleteMedia: (mediaId: string) => requestServer<{ ok: boolean }>(`/admin/media/${encodeURIComponent(mediaId)}`, { method: "DELETE" }),
    listWorkspaceData: (params: { kind: "canvas" | "image_workbench" | "video_workbench"; q?: string; page?: number; pageSize?: number }) => {
        const query = new URLSearchParams({ kind: params.kind });
        if (params.q) query.set("q", params.q);
        if (params.page) query.set("page", String(params.page));
        if (params.pageSize) query.set("pageSize", String(params.pageSize));
        return requestServer<{ items: WorkspaceDataItem[]; total: number; page: number; pageSize: number }>(`/admin/workspace-data?${query.toString()}`);
    },
    deleteWorkspaceData: (kind: "canvas" | "image_workbench" | "video_workbench", id: string) =>
        requestServer<{ ok: boolean; deletedMediaCount?: number }>(`/admin/workspace-data/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`, { method: "DELETE" }),
    listRedeemCodes: (params?: { q?: string; status?: string; used?: string; kind?: RedeemCodeKind | ""; page?: number; pageSize?: number }) => {
        const query = new URLSearchParams();
        if (params?.q) query.set("q", params.q);
        if (params?.status) query.set("status", params.status);
        if (params?.used) query.set("used", params.used);
        if (params?.kind) query.set("kind", params.kind);
        if (params?.page) query.set("page", String(params.page));
        if (params?.pageSize) query.set("pageSize", String(params.pageSize));
        const suffix = query.size ? `?${query.toString()}` : "";
        return requestServer<{ items: RedeemCodeItem[]; total: number; page: number; pageSize: number }>(`/admin/redeem-codes${suffix}`);
    },
    createRedeemCodes: (payload: {
        name: string;
        kind: RedeemCodeKind;
        count: number;
        credits?: number;
        storageQuotaBytes?: number;
        storageDurationDays?: number | null;
        maxUses?: number;
        prefix?: string;
        customCode?: string;
        expiresAt?: string | null;
        note?: string;
    }) =>
        requestServer<{ items: RedeemCodeItem[] }>("/admin/redeem-codes", { method: "POST", body: JSON.stringify(payload) }),
    updateRedeemCode: (id: string, payload: { status: "active" | "disabled" }) =>
        requestServer<{ item: RedeemCodeItem }>(`/admin/redeem-codes/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(payload) }),
    deleteRedeemCode: (id: string) => requestServer<{ ok: boolean }>(`/admin/redeem-codes/${encodeURIComponent(id)}`, { method: "DELETE" }),
    batchDeleteRedeemCodes: (ids: string[]) =>
        requestServer<{ ok: boolean; deletedCount: number }>("/admin/redeem-codes/batch-delete", {
            method: "POST",
            body: JSON.stringify({ ids }),
        }),
    listLogs: (params?: { scope?: "all" | "self"; q?: string; logId?: string; taskStatus?: string; category?: "usage" | "recharge"; reason?: string; model?: string; group?: string; startDate?: string; endDate?: string; page?: number; pageSize?: number }) => {
        const query = new URLSearchParams();
        if (params?.scope) query.set("scope", params.scope);
        if (params?.q) query.set("q", params.q);
        if (params?.logId) query.set("logId", params.logId);
        if (params?.taskStatus) query.set("taskStatus", params.taskStatus);
        if (params?.category) query.set("category", params.category);
        if (params?.reason) query.set("reason", params.reason);
        if (params?.model) query.set("model", params.model);
        if (params?.group) query.set("group", params.group);
        if (params?.startDate) query.set("startDate", params.startDate);
        if (params?.endDate) query.set("endDate", params.endDate);
        if (params?.page) query.set("page", String(params.page));
        if (params?.pageSize) query.set("pageSize", String(params.pageSize));
        const suffix = query.size ? `?${query.toString()}` : "";
        return requestServer<{
            scope: "all" | "self";
            items: CreditLedgerItem[];
            total: number;
            page: number;
            pageSize: number;
            summary: CreditLedgerSummary;
        }>(`/admin/logs${suffix}`);
    },
};
