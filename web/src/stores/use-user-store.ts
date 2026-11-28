/** 全局用户会话与引导状态 Store：持久化登录令牌与当前登录用户信息。 */
import { create } from "zustand";
import { persist } from "zustand/middleware";

export type UserRole = "admin" | "user";
export type UserStatus = "active" | "disabled";

export type LocalUser = {
    id: string;
    username: string;
    email?: string | null;
    emailVerifiedAt?: string | null;
    displayName: string;
    avatarUrl: string;
    role: UserRole;
    status: UserStatus;
    storageUsedBytes: number;
    storageQuotaBytes?: number;
    storageQuotaExpiresAt?: string | null;
    lowBalanceThreshold?: number | null;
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
    creditBalance?: number;
    createdAt?: string;
};

export type BootstrapStatus = {
    initialized: boolean;
    allowRegister: boolean;
    requireEmailOnRegister?: boolean;
    emailEnabled?: boolean;
    inviteEnabled?: boolean;
};

type UserStore = {
    user: LocalUser | null;
    accessToken: string;
    refreshToken: string;
    bootstrapStatus: BootstrapStatus | null;
    userLoading: boolean;
    userLoaded: boolean;
    setSession: (payload: { user: LocalUser; accessToken: string; refreshToken: string }) => void;
    setTokens: (payload: { accessToken: string; refreshToken: string }) => void;
    setUser: (user: LocalUser | null) => void;
    setUserLoading: (loading: boolean) => void;
    setBootstrapStatus: (status: BootstrapStatus) => void;
    clearSession: () => void;
};

export const useUserStore = create<UserStore>()(
    persist(
        (set) => ({
            user: null,
            accessToken: "",
            refreshToken: "",
            bootstrapStatus: null,
            userLoading: false,
            userLoaded: false,
            setSession: ({ user, accessToken, refreshToken }) =>
                set({ user, accessToken, refreshToken, userLoading: false, userLoaded: true }),
            setTokens: ({ accessToken, refreshToken }) => set({ accessToken, refreshToken }),
            setUser: (user) => set({ user, userLoading: false, userLoaded: Boolean(user) }),
            setUserLoading: (userLoading) => set({ userLoading }),
            setBootstrapStatus: (bootstrapStatus) => set({ bootstrapStatus }),
            clearSession: () => set({ user: null, accessToken: "", refreshToken: "", userLoading: false, userLoaded: false }),
        }),
        {
            name: "infinite-canvas:user_session",
            partialize: (state) => ({
                user: state.user,
                accessToken: state.accessToken,
                refreshToken: state.refreshToken,
            }),
        },
    ),
);
