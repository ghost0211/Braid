import type {
  SaveCustomSkinInput,
  SkinBackgroundMotion,
  SkinComposerEffect,
  SkinComposerStyle,
  SkinDetail,
  SkinDockStyle,
  SkinFolderStyle,
  SkinIconSlot,
  SkinProjectRunningEffect,
  SkinRunningEffect,
  SkinSettings,
  SkinSummary,
} from "@braid/protocol-ts";
import { create } from "zustand";
import { getBuiltinSkinDetails } from "../features/skins/presets";
import { clearSkinPreviewCache } from "../features/skins/preview-cache";
import {
  type AppliedSkinRuntimeState,
  applySkinRuntime,
  bindSkinThemeSync,
  type ResolvedSceneBackdrop,
  type ResolvedSkinIcon,
  type ResolvedVideoBackdrop,
  teardownSkinRuntime,
} from "../features/skins/runtime";
import type { ResolvedSceneSandbox } from "../features/skins/scene-sandbox";
import { api } from "../lib/ipc";
import { pruneDeletedSkinOverride } from "./skin-overrides";

const DEFAULT_SKIN_SETTINGS: SkinSettings = {
  activeSkinId: "default",
  allowCustomCss: false,
  registryUrls: [],
  safeMode: false,
};

interface SkinsState {
  skins: SkinSummary[];
  settings: SkinSettings;
  activeDetail: SkinDetail | null;
  iconAssets: Partial<Record<SkinIconSlot, ResolvedSkinIcon>>;
  iconStrokeWidth: number | null;
  activeCodeTheme: string | null;
  skinRev: number;
  effectiveTheme: "dark" | "light";
  lockedPolarity: "dark" | "light" | null;
  runningEffect: SkinRunningEffect;
  dockStyle: SkinDockStyle;
  folderStyle: SkinFolderStyle;
  projectRunningEffect: SkinProjectRunningEffect;
  composerStyle: SkinComposerStyle;
  composerEffect: SkinComposerEffect;
  backgroundMotion: SkinBackgroundMotion | null;
  sceneBackdrop: ResolvedSceneBackdrop | null;
  sceneSandbox: ResolvedSceneSandbox | null;
  videoBackdrop: ResolvedVideoBackdrop | null;
  loading: boolean;
  ready: boolean;
  load: () => Promise<void>;
  selectSkin: (skinId: string) => Promise<void>;
  setAllowCustomCss: (allow: boolean) => Promise<void>;
  restoreDefault: () => Promise<void>;
  installFromPath: (path: string) => Promise<SkinSummary>;
  installFromJson: (json: string) => Promise<SkinSummary>;
  saveCustom: (input: SaveCustomSkinInput) => Promise<SkinSummary>;
  exportSkin: (skinId: string, destPath: string) => Promise<string>;
  deleteSkin: (skinId: string) => Promise<void>;
  openThemesDir: () => Promise<void>;
  syncAppliedState: (applied: AppliedSkinRuntimeState) => void;
  reset: () => void;
}

function initialBuiltinSummaries(): SkinSummary[] {
  return getBuiltinSkinDetails().map((detail) => detail.summary);
}

/** Zustand store coordinating installed skins, persisted skin preferences, and active runtime state. */
export const useSkinsStore = create<SkinsState>((set, get) => {
  async function applyBySettings(settings: SkinSettings) {
    const targetId = settings.safeMode ? "default" : settings.activeSkinId;
    let detail: SkinDetail | null = null;
    try {
      detail = await api.skinGet(targetId);
    } catch {
      if (targetId !== "default") {
        detail = await api.skinGet("default").catch(() => null);
      }
    }
    const applied = await applySkinRuntime(detail, {
      allowCustomCss: settings.allowCustomCss,
      safeMode: settings.safeMode,
    });
    if (!applied) return;
    set({
      activeDetail: detail,
      iconAssets: applied.iconAssets,
      iconStrokeWidth: applied.iconStrokeWidth,
      activeCodeTheme: applied.codeTheme,
      skinRev: applied.styleRevision,
      effectiveTheme: applied.effectiveTheme,
      lockedPolarity: applied.lockedPolarity,
      runningEffect: applied.runningEffect,
      dockStyle: applied.dockStyle,
      folderStyle: applied.folderStyle,
      projectRunningEffect: applied.projectRunningEffect,
      composerStyle: applied.composerStyle,
      composerEffect: applied.composerEffect,
      backgroundMotion: applied.backgroundMotion,
      sceneBackdrop: applied.sceneBackdrop,
      sceneSandbox: applied.sceneSandbox,
      videoBackdrop: applied.videoBackdrop,
    });
  }

  return {
    skins: initialBuiltinSummaries(),
    settings: { ...DEFAULT_SKIN_SETTINGS },
    activeDetail: null,
    iconAssets: {},
    iconStrokeWidth: null,
    activeCodeTheme: null,
    skinRev: 0,
    effectiveTheme: "dark",
    lockedPolarity: null,
    runningEffect: "spinner",
    dockStyle: "default",
    folderStyle: "default",
    projectRunningEffect: "pulse",
    composerStyle: "default",
    composerEffect: "none",
    backgroundMotion: null,
    sceneBackdrop: null,
    sceneSandbox: null,
    videoBackdrop: null,
    loading: false,
    ready: false,

    load: async () => {
      set({ loading: true });
      try {
        const [settings, skins] = await Promise.all([
          api.skinSettingsGet(),
          api.skinList(),
        ]);
        set({ settings, skins, ready: true });
        await applyBySettings(settings);
      } finally {
        set({ loading: false });
      }
    },

    selectSkin: async (skinId) => {
      const current = get().settings;
      const saved = await api.skinSettingsSet({
        ...current,
        activeSkinId: skinId,
      });
      // Keep BRAID_SAFE_SKIN=1 enforced for the current process whenever backend reports safeMode=true (I17).
      const effective: SkinSettings = {
        ...saved,
        safeMode: Boolean(saved.safeMode || current.safeMode),
      };
      set({ settings: effective });
      await applyBySettings(effective);
    },

    setAllowCustomCss: async (allow) => {
      const current = get().settings;
      const saved = await api.skinSettingsSet({
        ...current,
        allowCustomCss: allow,
      });
      set({ settings: saved });
      await applyBySettings(saved);
    },

    restoreDefault: async () => {
      const current = get().settings;
      const saved = await api.skinSettingsSet({
        ...current,
        activeSkinId: "default",
        allowCustomCss: false,
      });
      set({ settings: saved });
      await applyBySettings(saved);
    },

    installFromPath: async (path) => {
      const summary = await api.skinInstallFromPath(path);
      const skins = await api.skinList();
      set({ skins });
      if (get().settings.activeSkinId === summary.id) {
        await applyBySettings(get().settings);
      }
      return summary;
    },

    installFromJson: async (json) => {
      const summary = await api.skinInstallFromJson(json);
      const skins = await api.skinList();
      set({ skins });
      if (get().settings.activeSkinId === summary.id) {
        await applyBySettings(get().settings);
      }
      return summary;
    },

    saveCustom: async (input) => {
      const summary = await api.skinSaveCustom(input);
      const skins = await api.skinList();
      set({ skins });
      if (get().settings.activeSkinId === summary.id) {
        await applyBySettings(get().settings);
      }
      return summary;
    },

    exportSkin: (skinId, destPath) => api.skinExport(skinId, destPath),

    deleteSkin: async (skinId) => {
      await api.skinDelete(skinId);
      pruneDeletedSkinOverride(skinId);
      const [settings, skins] = await Promise.all([
        api.skinSettingsGet(),
        api.skinList(),
      ]);
      set({ settings, skins });
      await applyBySettings(settings);
    },

    openThemesDir: () => api.skinOpenDir(),

    syncAppliedState: (applied) =>
      set({
        iconAssets: applied.iconAssets,
        iconStrokeWidth: applied.iconStrokeWidth,
        activeCodeTheme: applied.codeTheme,
        skinRev: applied.styleRevision,
        effectiveTheme: applied.effectiveTheme,
        lockedPolarity: applied.lockedPolarity,
        runningEffect: applied.runningEffect,
        dockStyle: applied.dockStyle,
        folderStyle: applied.folderStyle,
        projectRunningEffect: applied.projectRunningEffect,
        composerStyle: applied.composerStyle,
        composerEffect: applied.composerEffect,
        backgroundMotion: applied.backgroundMotion,
        sceneBackdrop: applied.sceneBackdrop,
        sceneSandbox: applied.sceneSandbox,
        videoBackdrop: applied.videoBackdrop,
      }),

    reset: () => {
      teardownSkinRuntime();
      clearSkinPreviewCache();
      set({
        skins: initialBuiltinSummaries(),
        settings: { ...DEFAULT_SKIN_SETTINGS },
        activeDetail: null,
        iconAssets: {},
        iconStrokeWidth: null,
        activeCodeTheme: null,
        effectiveTheme: "dark",
        lockedPolarity: null,
        runningEffect: "spinner",
        dockStyle: "default",
        folderStyle: "default",
        projectRunningEffect: "pulse",
        composerStyle: "default",
        composerEffect: "none",
        backgroundMotion: null,
        sceneBackdrop: null,
        sceneSandbox: null,
        videoBackdrop: null,
        loading: false,
        ready: false,
      });
    },
  };
});

/** Loads active skin preferences and binds live dark/light theme synchronization. */
export function bindSkins(): () => void {
  const unbindThemeSync = bindSkinThemeSync((applied) => {
    useSkinsStore.getState().syncAppliedState(applied);
  });
  void useSkinsStore
    .getState()
    .load()
    .catch(() => undefined);
  return () => {
    unbindThemeSync();
  };
}
