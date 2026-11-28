import { afterAll, describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";

import zhCN from "../src/i18n/locales/zh-CN";

// image-utils -> i18n reads localStorage during module initialization.
const storageValues = new Map<string, string>();
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
if (!originalStorage) {
    Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
            getItem: (key: string) => storageValues.get(key) ?? null,
            setItem: (key: string, value: string) => storageValues.set(key, value),
            removeItem: (key: string) => storageValues.delete(key),
        },
    });
}
afterAll(() => {
    if (!originalStorage) Reflect.deleteProperty(globalThis, "localStorage");
});

const { formatStorageAlertCopy, resolveStorageAlert } = await import("../src/lib/quota-alerts");

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-06-01T00:00:00.000Z");

/** Simple i18next-compatible translator backed by zh-CN locale for unit tests. */
const t = ((key: string, params?: Record<string, unknown>) => {
    const parts = key.split(".");
    let cur: unknown = zhCN;
    for (const part of parts) {
        if (cur && typeof cur === "object" && part in cur) {
            cur = (cur as Record<string, unknown>)[part];
        } else {
            return key;
        }
    }
    if (typeof cur !== "string") return key;
    return cur.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(params?.[k] ?? ""));
}) as unknown as TFunction;

describe("resolveStorageAlert & formatStorageAlertCopy", () => {
    test("expiring soon (full quota) shows days left and grace period days", () => {
        const expiresAt = new Date(NOW + 2.2 * DAY_MS).toISOString();
        const state = resolveStorageAlert({
            usedBytes: 500 * 1024 * 1024,
            quotaBytes: 1024 * 1024 * 1024,
            expiresAt,
            expiringAt: expiresAt,
            warningDays: 3,
            gracePeriodDays: 7,
            graceEndsAt: null,
            expiryEnabled: true,
            nowMs: NOW,
        });

        expect(state.level).toBe("warning");
        expect(state.expired).toBe(false);
        expect(state.expiringSoon).toBe(true);
        expect(state.daysLeft).toBe(3);
        expect(state.gracePeriodDays).toBe(7);
        expect(state.graceDaysLeft).toBeNull();

        const copy = formatStorageAlertCopy(t, state, "zh-CN");
        expect(copy).not.toBeNull();
        expect(copy!.description).toContain("约剩余 3 天");
        expect(copy!.description).toContain("7 天宽限期");
        expect(copy!.short).toContain("约 3 天");
        expect(copy!.short).toContain("宽限 7 天");
    });

    test("expiring soon (partial timed pack exceeding remaining quota) shows days left and grace period days", () => {
        const expiringAt = new Date(NOW + 1.5 * DAY_MS).toISOString();
        const state = resolveStorageAlert({
            usedBytes: 800 * 1024 * 1024,
            quotaBytes: 1536 * 1024 * 1024,
            expiresAt: null,
            expiringAt,
            expiringBytes: 1024 * 1024 * 1024,
            remainingAfterExpiryBytes: 512 * 1024 * 1024,
            expiringWillExceed: true,
            warningDays: 3,
            gracePeriodDays: 7,
            graceEndsAt: null,
            expiryEnabled: true,
            nowMs: NOW,
        });

        expect(state.level).toBe("warning");
        expect(state.isPartialPackExpiry).toBe(true);
        expect(state.expiringWillExceed).toBe(true);
        expect(state.daysLeft).toBe(2);
        expect(state.gracePeriodDays).toBe(7);

        const copy = formatStorageAlertCopy(t, state, "zh-CN");
        expect(copy).not.toBeNull();
        expect(copy!.description).toContain("约剩余 2 天");
        expect(copy!.description).toContain("7 天宽限期");
        expect(copy!.short).toContain("约 2 天");
        expect(copy!.short).toContain("宽限 7 天");
    });

    test("expired within grace period shows gracePeriodDays and graceDaysLeft", () => {
        const expiresAt = new Date(NOW - 2 * DAY_MS).toISOString();
        const graceEndsAt = new Date(NOW + 4.3 * DAY_MS).toISOString();
        const state = resolveStorageAlert({
            usedBytes: 500 * 1024 * 1024,
            quotaBytes: 0,
            expiresAt,
            gracePeriodDays: 7,
            graceEndsAt,
            expiryEnabled: true,
            nowMs: NOW,
        });

        expect(state.level).toBe("error");
        expect(state.expired).toBe(true);
        expect(state.gracePeriodDays).toBe(7);
        expect(state.graceDaysLeft).toBe(5);

        const copy = formatStorageAlertCopy(t, state, "zh-CN");
        expect(copy).not.toBeNull();
        expect(copy!.description).toContain("宽限期 7 天");
        expect(copy!.description).toContain("约剩余 5 天");
        expect(copy!.short).toContain("宽限期 7 天");
        expect(copy!.short).toContain("约剩余 5 天");
    });

    test("expired after grace period ended reports graceDaysLeft = 0", () => {
        const expiresAt = new Date(NOW - 10 * DAY_MS).toISOString();
        const graceEndsAt = new Date(NOW - 3 * DAY_MS).toISOString();
        const state = resolveStorageAlert({
            usedBytes: 500 * 1024 * 1024,
            quotaBytes: 0,
            expiresAt,
            gracePeriodDays: 7,
            graceEndsAt,
            expiryEnabled: true,
            nowMs: NOW,
        });

        expect(state.level).toBe("error");
        expect(state.expired).toBe(true);
        expect(state.graceDaysLeft).toBe(0);

        const copy = formatStorageAlertCopy(t, state, "zh-CN");
        expect(copy).not.toBeNull();
        expect(copy!.description).toContain("7 天宽限期已于");
        expect(copy!.short).toContain("7 天宽限期已过");
    });

    test("mixed quota (permanent base + expired timed pack over quota) shows grace period alert instead of generic full", () => {
        const graceEndsAt = new Date(NOW + 3.1 * DAY_MS).toISOString();
        const state = resolveStorageAlert({
            usedBytes: 800 * 1024 * 1024,
            quotaBytes: 512 * 1024 * 1024,
            expiresAt: null,
            gracePeriodDays: 7,
            graceEndsAt,
            expiryEnabled: true,
            nowMs: NOW,
        });

        expect(state.level).toBe("error");
        expect(state.expired).toBe(false);
        expect(state.expiredOverQuota).toBe(true);
        expect(state.gracePeriodDays).toBe(7);
        expect(state.graceDaysLeft).toBe(4);

        const copy = formatStorageAlertCopy(t, state, "zh-CN");
        expect(copy).not.toBeNull();
        expect(copy!.title).toBe(zhCN.quotaAlerts.packExpiredOverQuotaTitle);
        expect(copy!.title).not.toBe(zhCN.quotaAlerts.storageFullTitle);
        expect(copy!.description).toContain("宽限期 7 天");
        expect(copy!.description).toContain("约剩余 4 天");
        expect(copy!.short).toContain("宽限期 7 天");
        expect(copy!.short).toContain("约剩余 4 天");
    });
});
