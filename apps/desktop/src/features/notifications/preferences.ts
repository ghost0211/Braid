import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

export const notificationLabels = {
  completed: "任务完成",
  approval: "需要审批",
  failed: "任务失败",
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
