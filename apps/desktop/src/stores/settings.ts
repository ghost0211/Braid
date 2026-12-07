import type {
  ConversationDensity,
  Density,
  Settings,
  Theme,
} from "@braid/protocol-ts";
import { create } from "zustand";
import { api, isMockApi } from "../lib/ipc";

const appearanceKey = "braid-appearance";
const defaultSettings: Settings = {
  theme: "dark",
  density: "compact",
  fontSize: 13,
  enterToSend: true,
  defaultProvider: null,
  defaultApprovalPolicy: "ask",
  maxConcurrentTasks: 1,
  idleReclaimMinutes: 30,
  externalEditor: null,
  rawLogRetentionDays: 0,
  locale: "zh-CN",
  onboarded: false,
  closeToTray: true,
  conversationDensity: "compact",
  defaultBoardView: "columns",
  defaultDiffMode: "unified",
  defaultUseWorktree: false,
  defaultMergeStrategy: "noFf",
  autoCheckUpdates: true,
};

type PersistedMockSettings = Pick<
  Settings,
  | "theme"
  | "density"
  | "fontSize"
  | "conversationDensity"
  | "defaultBoardView"
  | "defaultDiffMode"
  | "defaultUseWorktree"
  | "defaultMergeStrategy"
  | "autoCheckUpdates"
>;

function storedAppearance(): Partial<PersistedMockSettings> {
  if (!isMockApi) return {};
  try {
    const value = JSON.parse(localStorage.getItem(appearanceKey) ?? "null");
    if (!value || typeof value !== "object") return {};
    const {
      theme,
      density,
      fontSize,
      conversationDensity,
      defaultBoardView,
      defaultDiffMode,
      defaultUseWorktree,
      defaultMergeStrategy,
      autoCheckUpdates,
    } = value;
    return {
      ...((theme === "dark" || theme === "light" || theme === "system") && {
        theme,
      }),
      ...((density === "compact" || density === "comfortable") && { density }),
      ...(typeof fontSize === "number" &&
        Number.isFinite(fontSize) && { fontSize }),
      ...((conversationDensity === "compact" ||
        conversationDensity === "balanced" ||
        conversationDensity === "detailed") && { conversationDensity }),
      ...((defaultBoardView === "columns" || defaultBoardView === "table") && {
        defaultBoardView,
      }),
      ...((defaultDiffMode === "unified" || defaultDiffMode === "split") && {
        defaultDiffMode,
      }),
      ...(typeof defaultUseWorktree === "boolean" && { defaultUseWorktree }),
      ...((defaultMergeStrategy === "noFf" ||
        defaultMergeStrategy === "squash") && { defaultMergeStrategy }),
      ...(typeof autoCheckUpdates === "boolean" && { autoCheckUpdates }),
    };
  } catch {
    return {};
  }
}

interface SettingsState {
  settings: Settings;
  load: () => Promise<void>;
  save: (patch: Partial<Settings>) => Promise<Settings>;
  setTheme: (theme: Theme) => Promise<Settings>;
  setDensity: (density: Density) => Promise<Settings>;
  setConversationDensity: (
    conversationDensity: ConversationDensity,
  ) => Promise<Settings>;
}

/** Settings from IPC, with browser-only persistence for appearance in mock mode. */
export const useSettingsStore = create<SettingsState>((set, get) => {
  let pending: Promise<unknown> = Promise.resolve();
  const serialize = <T>(action: () => Promise<T>) => {
    const next = pending.catch(() => undefined).then(action);
    pending = next;
    return next;
  };
  return {
    settings: { ...defaultSettings, ...storedAppearance() },
    load: () =>
      serialize(async () => {
        const settings = await api.settingsGet();
        set({
          settings: { ...defaultSettings, ...settings, ...storedAppearance() },
        });
      }),
    save: (patch) =>
      serialize(async () => {
        const settings = await api.settingsSet({ ...get().settings, ...patch });
        set({ settings });
        if (isMockApi) {
          const {
            theme,
            density,
            fontSize,
            conversationDensity,
            defaultBoardView,
            defaultDiffMode,
            defaultUseWorktree,
            defaultMergeStrategy,
            autoCheckUpdates,
          } = settings;
          try {
            localStorage.setItem(
              appearanceKey,
              JSON.stringify({
                theme,
                density,
                fontSize,
                conversationDensity,
                defaultBoardView,
                defaultDiffMode,
                defaultUseWorktree,
                defaultMergeStrategy,
                autoCheckUpdates,
              }),
            );
          } catch {
            /* Storage may be blocked by the host. */
          }
        }
        return settings;
      }),
    setTheme: (theme) => get().save({ theme }),
    setDensity: (density) => get().save({ density }),
    setConversationDensity: (conversationDensity) =>
      get().save({ conversationDensity }),
  };
});

/** Binds application appearance to document tokens and OS theme changes. */
export function bindAppearance() {
  const media = window.matchMedia?.("(prefers-color-scheme: dark)");
  const apply = () => {
    const { theme, density, fontSize } = useSettingsStore.getState().settings;
    const root = document.documentElement;
    root.dataset.theme =
      theme === "system" ? (media && !media.matches ? "light" : "dark") : theme;
    root.dataset.density = density;
    root.style.setProperty("--font-size", `${fontSize}px`);
  };
  apply();
  const unsubscribe = useSettingsStore.subscribe(apply);
  media?.addEventListener("change", apply);
  return () => {
    unsubscribe();
    media?.removeEventListener("change", apply);
  };
}
