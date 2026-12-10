import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { t } from "../../i18n";

export const notificationLabels = {
  get completed() {
    return t("notifications.completed");
  },
  get approval() {
    return t("notifications.approval");
  },
  get failed() {
    return t("notifications.failed");
  },
};

export type NotificationKind = keyof typeof notificationLabels;

interface NotificationPreferences {
  enabled: Record<NotificationKind, boolean>;
  setEnabled: (kind: NotificationKind, enabled: boolean) => void;
}

/** Per-event desktop notification settings, local to the desktop UI. */
export const useNotificationPreferences = create<NotificationPreferences>()(
  persist(
    (set) => ({
      enabled: { completed: true, approval: true, failed: true },
      setEnabled: (kind, enabled) =>
        set((state) => ({
          enabled: { ...state.enabled, [kind]: enabled },
        })),
    }),
    {
      name: "braid.desktop-notifications",
      storage: createJSONStorage(() => localStorage),
      partialize: ({ enabled }) => ({ enabled }),
      merge: (saved, current) => ({
        ...current,
        enabled: {
          ...current.enabled,
          ...(saved as Partial<NotificationPreferences> | undefined)?.enabled,
        },
      }),
    },
  ),
);
