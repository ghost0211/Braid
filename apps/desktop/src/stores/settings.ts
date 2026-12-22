import type {
  ConversationDensity,
  Density,
  Settings,
  Theme,
} from "@braid/protocol-ts";
import { create } from "zustand";
import { type Locale, normalizeLocale } from "../i18n/types";
import { api, isMockApi } from "../lib/ipc";

const appearanceKey = "braid-appearance";
const defaultSettings: Settings = {
  theme: "system",
  density: "compact",
  fontSize: 13,
  enterToSend: true,
  defaultProvider: null,
  defaultApprovalPolicy: "ask",
  maxConcurrentTasks: 0,
  idleReclaimMinutes: 30,
  externalEditor: null,
  rawLogRetentionDays: 14,
  locale: "zh-CN",
  onboarded: false,
  closeToTray: true,
  conversationDensity: "compact",
  defaultBoardView: "columns",
  defaultDiffMode: "unified",
  defaultUseWorktree: false,
  defaultMergeStrategy: "noFf",
  autoCheckUpdates: true,
  defaultModel: null,
  defaultEffort: null,
  worktreeRoot: null,
  customShortcuts: {},
};

type PersistedMockSettings = Pick<
  Settings,
  | "theme"
  | "density"
  | "fontSize"
  | "locale"
  | "conversationDensity"
  | "defaultBoardView"
  | "defaultDiffMode"
  | "defaultUseWorktree"
  | "defaultMergeStrategy"
  | "autoCheckUpdates"
  | "defaultProvider"
  | "defaultModel"
  | "defaultEffort"
  | "worktreeRoot"
  | "customShortcuts"
>;

function storedMockSettings(): Partial<PersistedMockSettings> {
  if (!isMockApi) return {};
  try {
    const value = JSON.parse(localStorage.getItem(appearanceKey) ?? "null");
    if (!value || typeof value !== "object") return {};
    const {
      theme,
      density,
      fontSize,
      locale,
      conversationDensity,
      defaultBoardView,
      defaultDiffMode,
      defaultUseWorktree,
      defaultMergeStrategy,
      autoCheckUpdates,
      defaultProvider,
      defaultModel,
      defaultEffort,
      worktreeRoot,
      customShortcuts,
    } = value;
    const validShortcuts =
      customShortcuts &&
      typeof customShortcuts === "object" &&
      !Array.isArray(customShortcuts)
        ? Object.fromEntries(
            Object.entries(customShortcuts as Record<string, unknown>).filter(
              (entry): entry is [string, string] =>
                typeof entry[0] === "string" &&
                typeof entry[1] === "string" &&
                entry[1].trim().length > 0,
            ),
          )
        : undefined;
    return {
      ...((theme === "dark" || theme === "light" || theme === "system") && {
        theme,
      }),
      ...((density === "compact" || density === "comfortable") && { density }),
      ...(typeof fontSize === "number" &&
        Number.isFinite(fontSize) && { fontSize }),
      ...(typeof locale === "string" &&
        locale.trim().length > 0 && { locale: normalizeLocale(locale) }),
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
      ...((defaultProvider === null || typeof defaultProvider === "string") && {
        defaultProvider,
      }),
      ...((defaultModel === null || typeof defaultModel === "string") && {
        defaultModel,
      }),
      ...((defaultEffort === null ||
        defaultEffort === "low" ||
        defaultEffort === "medium" ||
        defaultEffort === "high" ||
        defaultEffort === "xHigh" ||
        defaultEffort === "max") && { defaultEffort }),
      ...((worktreeRoot === null || typeof worktreeRoot === "string") && {
        worktreeRoot,
      }),
      ...(validShortcuts !== undefined && { customShortcuts: validShortcuts }),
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
  setLocale: (locale: Locale) => Promise<Settings>;
  setConversationDensity: (
    conversationDensity: ConversationDensity,
  ) => Promise<Settings>;
}

function applyDocumentLang(locale: string | null | undefined) {
  if (typeof document !== "undefined") {
    document.documentElement.lang = normalizeLocale(locale);
  }
}

/** Settings from IPC, with browser persistence for appearance and defaults in mock mode. */
export const useSettingsStore = create<SettingsState>((set, get) => {
  let pending: Promise<unknown> = Promise.resolve();
  const serialize = <T>(action: () => Promise<T>) => {
    const next = pending.catch(() => undefined).then(action);
    pending = next;
    return next;
  };
  const initialSettings = { ...defaultSettings, ...storedMockSettings() };
  applyDocumentLang(initialSettings.locale);
  return {
    settings: initialSettings,
    load: () =>
      serialize(async () => {
        const settings = await api.settingsGet();
        const merged = {
          ...defaultSettings,
          ...settings,
          ...storedMockSettings(),
        };
        applyDocumentLang(merged.locale);
        set({ settings: merged });
      }),
    save: (patch) =>
      serialize(async () => {
        const nextPatch =
          patch.locale !== undefined
            ? { ...patch, locale: normalizeLocale(patch.locale) }
            : patch;
        const settings = await api.settingsSet({
          ...get().settings,
          ...nextPatch,
        });
        applyDocumentLang(settings.locale);
        set({ settings });
        if (isMockApi) {
          const {
            theme,
            density,
            fontSize,
            locale,
            conversationDensity,
            defaultBoardView,
            defaultDiffMode,
            defaultUseWorktree,
            defaultMergeStrategy,
            autoCheckUpdates,
            defaultProvider,
            defaultModel,
            defaultEffort,
            worktreeRoot,
            customShortcuts,
          } = settings;
          try {
            localStorage.setItem(
              appearanceKey,
              JSON.stringify({
                theme,
                density,
                fontSize,
                locale: normalizeLocale(locale),
                conversationDensity,
                defaultBoardView,
                defaultDiffMode,
                defaultUseWorktree,
                defaultMergeStrategy,
                autoCheckUpdates,
                defaultProvider,
                defaultModel,
                defaultEffort,
                worktreeRoot,
                customShortcuts,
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
    setLocale: (locale) => get().save({ locale: normalizeLocale(locale) }),
    setConversationDensity: (conversationDensity) =>
      get().save({ conversationDensity }),
  };
});

const systemThemeQuery = "(prefers-color-scheme: dark)";

/** Reads the current OS theme, with the application's dark fallback. */
export function systemTheme() {
  return window.matchMedia?.(systemThemeQuery).matches === false
    ? "light"
    : "dark";
}

/** Subscribes to OS theme changes. */
export function subscribeSystemTheme(onChange: () => void) {
  const media = window.matchMedia?.(systemThemeQuery);
  media?.addEventListener("change", onChange);
  return () => media?.removeEventListener("change", onChange);
}

/** Binds application appearance to document tokens and OS theme changes. */
export function bindAppearance() {
  const apply = () => {
    const { theme, density, fontSize, locale } =
      useSettingsStore.getState().settings;
    const root = document.documentElement;
    const locked = root.dataset.skinLockedTheme;
    root.dataset.theme =
      locked === "dark" || locked === "light"
        ? locked
        : theme === "system"
          ? systemTheme()
          : theme;
    root.dataset.density = density;
    root.lang = normalizeLocale(locale);
    root.style.setProperty("--font-size", `${fontSize}px`);
  };
  apply();
  const unsubscribeSettings = useSettingsStore.subscribe(apply);
  const unsubscribeSystem = subscribeSystemTheme(apply);
  return () => {
    unsubscribeSettings();
    unsubscribeSystem();
  };
}
