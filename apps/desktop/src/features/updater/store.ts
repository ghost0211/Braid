import type { Task } from "@braid/protocol-ts";
import { getVersion } from "@tauri-apps/api/app";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { check } from "@tauri-apps/plugin-updater";
import { create } from "zustand";
import desktopPackage from "../../../package.json";
import { t } from "../../i18n";
import { isMac } from "../../lib/platform";
import { useSettingsStore } from "../../stores/settings";

export const GITHUB_REPO_URL = "https://github.com/ghost0211/Braid";
export const GITHUB_RELEASES_URL =
  "https://github.com/ghost0211/Braid/releases";
export const STARTUP_CHECK_DELAY_MS = 5_000;

const FALLBACK_VERSION = desktopPackage.version || "0.1.0";

export type UpdaterDownloadEvent =
  | { event: "Started"; data: { contentLength?: number } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" };

export interface UpdaterReleaseHandle {
  currentVersion: string;
  version: string;
  date?: string;
  body?: string;
  downloadAndInstall: (
    onEvent?: (event: UpdaterDownloadEvent) => void,
  ) => Promise<void>;
  close?: () => Promise<void>;
}

export interface UpdaterAdapter {
  isDesktopRuntime: () => boolean;
  isDevBuild: () => boolean;
  getCurrentVersion: () => Promise<string>;
  checkUpdate: () => Promise<UpdaterReleaseHandle | null>;
  relaunchApp: () => Promise<void>;
  openExternalUrl: (url: string) => Promise<void>;
}

export type UpdaterStatus =
  | "idle"
  | "checking"
  | "available"
  | "upToDate"
  | "downloading"
  | "installing"
  | "error"
  | "unsupported";

export interface UpdateInfo {
  currentVersion: string;
  version: string;
  date?: string;
  body?: string;
}

export interface DownloadProgress {
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  phase: "started" | "downloading" | "finished";
}

function createDefaultAdapter(): UpdaterAdapter {
  return {
    isDesktopRuntime: () => isTauri() && !isMac,
    isDevBuild: () => Boolean(import.meta.env.DEV),
    getCurrentVersion: async () => {
      if (!isTauri()) return FALLBACK_VERSION;
      try {
        const version = await getVersion();
        return version.trim() || FALLBACK_VERSION;
      } catch {
        return FALLBACK_VERSION;
      }
    },
    checkUpdate: async () => {
      const update = await check();
      if (!update) return null;
      return {
        currentVersion: update.currentVersion,
        version: update.version,
        date: update.date,
        body: update.body,
        downloadAndInstall: (onEvent) => update.downloadAndInstall(onEvent),
        close: () => update.close(),
      };
    },
    relaunchApp: () => relaunch(),
    openExternalUrl: async (url: string) => {
      if (isTauri()) {
        await invoke("plugin:opener|open_url", { url });
        return;
      }
      window.open(url, "_blank", "noopener,noreferrer");
    },
  };
}

let activeAdapter: UpdaterAdapter = createDefaultAdapter();
let pendingHandle: UpdaterReleaseHandle | null = null;

/** Replaces the updater platform adapter (intended for unit tests and previews). */
export function setUpdaterAdapter(adapter: UpdaterAdapter) {
  activeAdapter = adapter;
}

/** Restores the default Tauri/browser updater adapter and clears pending handles. */
export function resetUpdaterAdapter() {
  activeAdapter = createDefaultAdapter();
  pendingHandle = null;
}

/** Opens an external HTTPS URL via Tauri's opener plugin or browser fallback. */
export function openExternalUrl(url: string): Promise<void> {
  return activeAdapter.openExternalUrl(url);
}

/** Counts non-archived tasks that are actively running or awaiting approval. */
export function countActiveTasks(tasks: readonly Task[]): number {
  return tasks.filter(
    (task) =>
      !task.archived &&
      (task.status === "starting" ||
        task.status === "running" ||
        task.status === "awaitingApproval"),
  ).length;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string" &&
    error.message.trim()
  ) {
    return error.message.trim();
  }
  const text = String(error ?? "").trim();
  return text || t("updater.fallbackError");
}

function releasePendingHandle() {
  const handle = pendingHandle;
  pendingHandle = null;
  if (handle?.close) {
    void handle.close().catch(() => undefined);
  }
}

export interface UpdaterState {
  currentVersion: string;
  status: UpdaterStatus;
  updateInfo: UpdateInfo | null;
  progress: DownloadProgress | null;
  error: string | null;
  checkedAt: number | null;
  dialogOpen: boolean;
  aboutOpen: boolean;
  loadCurrentVersion: () => Promise<string>;
  openDialog: () => void;
  closeDialog: () => void;
  openAbout: () => void;
  closeAbout: () => void;
  checkForUpdates: (options?: {
    silent?: boolean;
    openDialog?: boolean;
  }) => Promise<void>;
  downloadAndInstallUpdate: () => Promise<void>;
  reset: () => void;
}

/** In-app updater state machine shared by the titlebar, update dialog, and about dialog. */
export const useUpdaterStore = create<UpdaterState>((set, get) => ({
  currentVersion: FALLBACK_VERSION,
  status: "idle",
  updateInfo: null,
  progress: null,
  error: null,
  checkedAt: null,
  dialogOpen: false,
  aboutOpen: false,

  loadCurrentVersion: async () => {
    const version = await activeAdapter.getCurrentVersion();
    set({ currentVersion: version });
    return version;
  },

  openDialog: () => set({ dialogOpen: true }),
  closeDialog: () => set({ dialogOpen: false }),
  openAbout: () => {
    set({ aboutOpen: true });
    void get().loadCurrentVersion();
  },
  closeAbout: () => set({ aboutOpen: false }),

  checkForUpdates: async (options) => {
    const silent = Boolean(options?.silent);
    const shouldOpen = Boolean(options?.openDialog);

    if (shouldOpen) {
      set({ dialogOpen: true });
    }

    const current = get().status;
    if (
      current === "checking" ||
      current === "downloading" ||
      current === "installing"
    ) {
      return;
    }

    if (!activeAdapter.isDesktopRuntime()) {
      if (silent) return;
      await get().loadCurrentVersion();
      set({
        status: "unsupported",
        updateInfo: null,
        progress: null,
        error: null,
        checkedAt: Date.now(),
      });
      return;
    }

    set({
      status: "checking",
      error: null,
      progress: null,
    });

    try {
      const currentVersion = await get().loadCurrentVersion();
      const release = await activeAdapter.checkUpdate();
      releasePendingHandle();

      if (release) {
        pendingHandle = release;
        const resolvedCurrent = release.currentVersion || currentVersion;
        set({
          currentVersion: resolvedCurrent,
          status: "available",
          updateInfo: {
            currentVersion: resolvedCurrent,
            version: release.version,
            date: release.date,
            body: release.body,
          },
          progress: null,
          error: null,
          checkedAt: Date.now(),
        });
      } else {
        set({
          status: "upToDate",
          updateInfo: null,
          progress: null,
          error: null,
          checkedAt: Date.now(),
        });
      }
    } catch (err) {
      if (silent) {
        set((state) => ({
          status: state.updateInfo ? "available" : "idle",
          error: null,
        }));
        return;
      }
      set({
        status: "error",
        progress: null,
        error: formatErrorMessage(err),
        checkedAt: Date.now(),
      });
    }
  },

  downloadAndInstallUpdate: async () => {
    const handle = pendingHandle;
    const { status } = get();
    if (!handle || status === "downloading" || status === "installing") {
      return;
    }

    let totalBytes: number | null = null;
    let downloadedBytes = 0;

    set({
      status: "downloading",
      error: null,
      progress: {
        downloadedBytes: 0,
        totalBytes: null,
        percent: null,
        phase: "started",
      },
    });

    try {
      await handle.downloadAndInstall((event) => {
        if (event.event === "Started") {
          totalBytes =
            typeof event.data.contentLength === "number" &&
            event.data.contentLength > 0
              ? event.data.contentLength
              : null;
          downloadedBytes = 0;
          set({
            status: "downloading",
            progress: {
              downloadedBytes: 0,
              totalBytes,
              percent: totalBytes ? 0 : null,
              phase: "started",
            },
          });
        } else if (event.event === "Progress") {
          downloadedBytes += Math.max(0, event.data.chunkLength);
          const percent = totalBytes
            ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
            : null;
          set({
            status: "downloading",
            progress: {
              downloadedBytes,
              totalBytes,
              percent,
              phase: "downloading",
            },
          });
        } else if (event.event === "Finished") {
          set({
            status: "installing",
            progress: {
              downloadedBytes: totalBytes ?? downloadedBytes,
              totalBytes,
              percent: 100,
              phase: "finished",
            },
          });
        }
      });

      set({
        status: "installing",
        progress: {
          downloadedBytes: totalBytes ?? downloadedBytes,
          totalBytes,
          percent: 100,
          phase: "finished",
        },
      });
      await activeAdapter.relaunchApp();
    } catch (err) {
      set({
        status: "error",
        progress: null,
        error: formatErrorMessage(err),
      });
    }
  },

  reset: () => {
    releasePendingHandle();
    set({
      currentVersion: FALLBACK_VERSION,
      status: "idle",
      updateInfo: null,
      progress: null,
      error: null,
      checkedAt: null,
      dialogOpen: false,
      aboutOpen: false,
    });
  },
}));

/** Schedules the delayed silent startup check on production desktop builds. */
export function scheduleStartupUpdateCheck(
  delayMs = STARTUP_CHECK_DELAY_MS,
  shouldCheck: () => boolean = () =>
    useSettingsStore.getState().settings.autoCheckUpdates,
): () => void {
  void useUpdaterStore.getState().loadCurrentVersion();
  if (!activeAdapter.isDesktopRuntime() || activeAdapter.isDevBuild()) {
    return () => undefined;
  }
  const timer = window.setTimeout(() => {
    if (!shouldCheck()) {
      return;
    }
    void useUpdaterStore.getState().checkForUpdates({ silent: true });
  }, delayMs);
  return () => window.clearTimeout(timer);
}
