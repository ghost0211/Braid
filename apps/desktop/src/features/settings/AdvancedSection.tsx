import type { DiagnosticsPaths } from "@braid/protocol-ts";
import { invoke } from "@tauri-apps/api/core";
import {
  Copy,
  FileArchive,
  FolderOpen,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { reportError } from "../../app/actions";
import { Button, Input, Switch, toast } from "../../components/ui";
import { useT } from "../../i18n";
import { api, isMockApi } from "../../lib/ipc";
import { isMac } from "../../lib/platform";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { useUpdaterStore } from "../updater";
import { copyTextToClipboard } from "./provider-meta";

const retentionPresets = [0, 7, 14, 30] as const;

function resolveFallbackPaths(): DiagnosticsPaths {
  if (isMockApi) {
    return {
      dataDir: "C:\\Users\\demo\\AppData\\Roaming\\Braid",
      logsDir: "C:\\Users\\demo\\AppData\\Roaming\\Braid\\logs",
      rawLogsDir: "C:\\Users\\demo\\AppData\\Roaming\\Braid\\logs\\raw",
    };
  }
  const platform = navigator.platform?.toLowerCase() ?? "";
  if (platform.includes("mac")) {
    return {
      dataDir: "~/Library/Application Support/Braid",
      logsDir: "~/Library/Application Support/Braid/logs",
      rawLogsDir: "~/Library/Application Support/Braid/logs/raw",
    };
  }
  return {
    dataDir: "%APPDATA%\\Braid",
    logsDir: "%APPDATA%\\Braid\\logs",
    rawLogsDir: "%APPDATA%\\Braid\\logs\\raw",
  };
}

function clampDays(value: number): number {
  return Math.min(3650, Math.max(0, Math.round(value)));
}

/** Advanced settings: data directory, raw protocol log retention, diagnostics, and maintenance. */
export function AdvancedSection() {
  const t = useT();
  const settings = useSettingsStore((state) => state.settings);
  const save = useSettingsStore((state) => state.save);
  const setView = useUiStore((state) => state.setView);
  const currentVersion = useUpdaterStore((state) => state.currentVersion);
  const updaterStatus = useUpdaterStore((state) => state.status);
  const loadCurrentVersion = useUpdaterStore(
    (state) => state.loadCurrentVersion,
  );

  const [paths, setPaths] = useState<DiagnosticsPaths>(() =>
    resolveFallbackPaths(),
  );
  const [exporting, setExporting] = useState(false);
  const [pruningWorktrees, setPruningWorktrees] = useState(false);

  useEffect(() => {
    void loadCurrentVersion();
  }, [loadCurrentVersion]);

  useEffect(() => {
    let cancelled = false;
    void api
      .diagnosticsPaths()
      .then((resolved) => {
        if (!cancelled) setPaths(resolved);
      })
      .catch(() => {
        // Keep platform fallback paths when diagnosticsPaths is unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const { dataDir, logsDir } = paths;

  const [retentionDraft, setRetentionDraft] = useState(
    String(settings.rawLogRetentionDays),
  );
  const [worktreeRootDraft, setWorktreeRootDraft] = useState(
    settings.worktreeRoot ?? "",
  );
  const [override, setOverride] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void api
      .settingsEnvOverrides()
      .then(({ worktreeRootOverride }) => {
        if (active) setOverride(worktreeRootOverride);
      })
      .catch(reportError);
    return () => {
      active = false;
    };
  }, []);
  const [savingWorktreeRoot, setSavingWorktreeRoot] = useState(false);
  const [worktreeRootError, setWorktreeRootError] = useState<string | null>(
    null,
  );

  useEffect(() => {
    setRetentionDraft(String(settings.rawLogRetentionDays));
  }, [settings.rawLogRetentionDays]);

  useEffect(() => {
    setWorktreeRootDraft(settings.worktreeRoot ?? "");
    setWorktreeRootError(null);
  }, [settings.worktreeRoot]);

  const worktreeRootChanged =
    (worktreeRootDraft.trim() || null) !== (settings.worktreeRoot ?? null);

  const saveWorktreeRoot = async (nextRaw: string | null) => {
    if (override) return;
    const normalized = nextRaw?.trim() || null;
    setSavingWorktreeRoot(true);
    setWorktreeRootError(null);
    try {
      const saved = await save({ worktreeRoot: normalized });
      setWorktreeRootDraft(saved.worktreeRoot ?? "");
      toast(
        saved.worktreeRoot
          ? t("settings.advanced.savedWorktreeRoot", {
              path: saved.worktreeRoot,
            })
          : t("settings.advanced.restoredWorktreeRoot"),
      );
    } catch (error) {
      const message =
        error && typeof error === "object" && "message" in error
          ? String(error.message)
          : String(error);
      setWorktreeRootError(message);
      reportError(error);
    } finally {
      setSavingWorktreeRoot(false);
    }
  };

  const handlePickWorktreeRoot = async () => {
    try {
      const picked = isMockApi
        ? window.prompt(
            t("settings.advanced.worktreeRootPrompt"),
            worktreeRootDraft || "D:\\Braid\\worktrees",
          )
        : await invoke<string | null>("plugin:dialog|open", {
            options: {
              directory: true,
              multiple: false,
              title: t("settings.advanced.worktreeRootPickTitle"),
            },
          });
      if (!picked?.trim()) return;
      setWorktreeRootDraft(picked.trim());
      await saveWorktreeRoot(picked.trim());
    } catch (error) {
      reportError(error);
    }
  };

  const updateRetention = (days: number) => {
    const clamped = clampDays(days);
    setRetentionDraft(String(clamped));
    void save({ rawLogRetentionDays: clamped }).catch(reportError);
  };

  const handleCopyPath = async () => {
    const ok = await copyTextToClipboard(dataDir);
    if (ok) toast(t("settings.advanced.copiedDataDir", { path: dataDir }));
    else toast(t("common.copyPathFailed"), "error");
  };

  const handleOpenDir = async (target: "data" | "logs") => {
    try {
      await api.diagnosticsOpenDir(target);
      if (isMockApi) {
        const dir = target === "logs" ? logsDir : dataDir;
        toast(
          t("settings.advanced.mockOpenDir", {
            target:
              target === "logs"
                ? t("titlebar.dir.logs")
                : t("titlebar.dir.data"),
            dir,
          }),
        );
      }
    } catch (error) {
      reportError(error);
    }
  };

  const handleExportDiagnostics = async () => {
    setExporting(true);
    try {
      const exportPath = await api.diagnosticsExport();
      const copied = await copyTextToClipboard(exportPath);
      if (copied) {
        toast(
          t("settings.advanced.diagnosticsExportCopied", { path: exportPath }),
        );
      } else {
        toast(t("settings.advanced.diagnosticsExported", { path: exportPath }));
      }
    } catch (error) {
      reportError(error);
    } finally {
      setExporting(false);
    }
  };

  const checkingUpdate = updaterStatus === "checking";

  const handleCleanWorktrees = async () => {
    if (pruningWorktrees) return;
    setPruningWorktrees(true);
    try {
      const result = await api.worktreePrune();
      const errorSuffix =
        result.errors.length > 0
          ? t("settings.advanced.pruneErrorsSuffix", {
              count: result.errors.length,
            })
          : "";
      if (result.removedWorktrees > 0) {
        toast(
          t("settings.advanced.pruneRemoved", {
            removed: result.removedWorktrees,
            repos: result.prunedRepos,
            suffix: errorSuffix,
          }),
        );
      } else {
        toast(
          t("settings.advanced.pruneNone", {
            repos: result.prunedRepos,
            suffix: errorSuffix,
          }),
        );
      }
    } catch (error) {
      reportError(error);
    } finally {
      setPruningWorktrees(false);
    }
  };

  const handleResetOnboarding = async () => {
    try {
      await save({ onboarded: false });
      setView("onboarding");
    } catch (error) {
      reportError(error);
    }
  };

  return (
    <section className="settings-section" aria-labelledby="settings-advanced-h">
      <header className="settings-section-header">
        <h2 id="settings-advanced-h">{t("settings.advanced.title")}</h2>
        <p>{t("settings.advanced.subtitle")}</p>
      </header>

      <div className="settings-group">
        {isMac ? (
          <div data-setting="appUpdates" className="settings-row">
            <div className="settings-row-info">
              <span className="settings-row-label">
                {t("updater.unsupportedTitle")} · {currentVersion}
              </span>
              <span className="settings-row-desc">
                {t("updater.unsupportedDesc")}
              </span>
            </div>
          </div>
        ) : (
          <div data-setting="appUpdates" className="settings-row">
            <div className="settings-row-info">
              <label
                className="settings-row-label"
                htmlFor="setting-auto-check-updates"
              >
                {t("settings.advanced.autoUpdates")}
              </label>
              <span className="settings-row-desc">
                {t("settings.advanced.autoUpdatesDesc", {
                  version: currentVersion,
                })}
              </span>
            </div>
            <div className="settings-row-control settings-inline-actions">
              <Switch
                id="setting-auto-check-updates"
                aria-label={t("settings.advanced.autoUpdates")}
                checked={settings.autoCheckUpdates}
                onCheckedChange={(checked) =>
                  void save({ autoCheckUpdates: checked }).catch(reportError)
                }
              />
              <Button
                disabled={checkingUpdate}
                onClick={() =>
                  void useUpdaterStore
                    .getState()
                    .checkForUpdates({ openDialog: true })
                }
              >
                <RefreshCw
                  size={13}
                  className={checkingUpdate ? "settings-spin" : undefined}
                  aria-hidden="true"
                />
                {checkingUpdate
                  ? t("settings.advanced.checking")
                  : t("settings.advanced.checkUpdates")}
              </Button>
            </div>
          </div>
        )}
      </div>

      <div className="settings-group">
        <div
          data-setting="dataDir"
          className="settings-row settings-row--stacked"
        >
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.advanced.dataDir")}
            </span>
            <span className="settings-row-desc">
              {t("settings.advanced.dataDirDesc")}
            </span>
          </div>
          <div className="settings-path-bar">
            <code className="settings-mono-path" title={dataDir}>
              {dataDir}
            </code>
            <div className="settings-path-actions">
              <Button
                aria-label={t("settings.advanced.copyDataDirAria")}
                onClick={() => void handleCopyPath()}
              >
                <Copy size={13} aria-hidden="true" />
                {t("common.copyPath")}
              </Button>
              <Button onClick={() => void handleOpenDir("data")}>
                <FolderOpen size={13} aria-hidden="true" />
                {t("settings.advanced.openDir")}
              </Button>
              <Button
                variant="ghost"
                onClick={() => void handleOpenDir("logs")}
              >
                <FolderOpen size={13} aria-hidden="true" />
                {t("settings.advanced.logsDir")}
              </Button>
            </div>
          </div>
        </div>

        <div
          data-setting="worktreeRoot"
          className="settings-row settings-row--stacked"
        >
          <div className="settings-row-info">
            <label
              className="settings-row-label"
              htmlFor="setting-worktree-root"
            >
              {t("settings.advanced.worktreeRoot")}
            </label>
            <span className="settings-row-desc">
              {t("settings.advanced.worktreeRootDesc")}
              {override && (
                <strong className="settings-env-note">
                  {t("settings.advanced.overridden")}
                </strong>
              )}
            </span>
          </div>
          <div className="settings-worktree-root-bar">
            <Input
              id="setting-worktree-root"
              aria-label={t("settings.advanced.worktreeRoot")}
              className="settings-worktree-root-input"
              placeholder={t("settings.advanced.worktreeRootPlaceholder")}
              value={override ?? worktreeRootDraft}
              readOnly={!!override}
              disabled={savingWorktreeRoot}
              onChange={(event) => {
                setWorktreeRootDraft(event.target.value);
                if (worktreeRootError) setWorktreeRootError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && worktreeRootChanged) {
                  event.preventDefault();
                  void saveWorktreeRoot(worktreeRootDraft);
                }
              }}
            />
            <div className="settings-path-actions">
              <Button
                disabled={!!override || savingWorktreeRoot}
                onClick={() => void handlePickWorktreeRoot()}
              >
                <FolderOpen size={13} aria-hidden="true" />
                {t("settings.advanced.chooseDir")}
              </Button>
              <Button
                variant="primary"
                disabled={
                  !!override || savingWorktreeRoot || !worktreeRootChanged
                }
                onClick={() => void saveWorktreeRoot(worktreeRootDraft)}
              >
                {t("common.save")}
              </Button>
              <Button
                variant="ghost"
                disabled={
                  !!override ||
                  savingWorktreeRoot ||
                  (!settings.worktreeRoot && !worktreeRootDraft.trim())
                }
                onClick={() => void saveWorktreeRoot(null)}
              >
                <RotateCcw size={13} aria-hidden="true" />
                {t("common.restoreDefault")}
              </Button>
            </div>
          </div>
          {worktreeRootError && (
            <p className="settings-field-error" role="alert">
              {worktreeRootError}
            </p>
          )}
        </div>

        <div
          data-setting="logRetention"
          className="settings-row settings-row--stacked"
        >
          <div className="settings-row-info">
            <label
              className="settings-row-label"
              htmlFor="setting-log-retention"
            >
              {t("settings.advanced.logRetention")}
            </label>
            <span className="settings-row-desc">
              {t("settings.advanced.logRetentionDesc")}
            </span>
          </div>
          <div className="settings-retention-controls">
            <div className="settings-unit-input">
              <Input
                id="setting-log-retention"
                type="number"
                min={0}
                max={3650}
                className="settings-number-input"
                value={retentionDraft}
                onChange={(event) => {
                  const raw = event.target.value;
                  setRetentionDraft(raw);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
                onBlur={() => {
                  const parsed = retentionDraft.trim()
                    ? Number(retentionDraft)
                    : Number.NaN;
                  const clamped = Number.isFinite(parsed)
                    ? clampDays(parsed)
                    : settings.rawLogRetentionDays;
                  setRetentionDraft(String(clamped));
                  if (clamped !== settings.rawLogRetentionDays) {
                    void save({ rawLogRetentionDays: clamped }).catch(
                      reportError,
                    );
                  }
                }}
              />
              <span className="settings-unit">
                {t("settings.advanced.unitDays")}
              </span>
            </div>
            <div className="settings-preset-list">
              {retentionPresets.map((days) => (
                <Button
                  key={days}
                  variant={
                    settings.rawLogRetentionDays === days
                      ? "primary"
                      : "default"
                  }
                  className="settings-preset-btn"
                  onClick={() => updateRetention(days)}
                >
                  {days === 0
                    ? t("settings.advanced.retentionNever")
                    : t("settings.advanced.retentionDays", { days })}
                </Button>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="settings-group">
        <div data-setting="exportDiagnostics" className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.advanced.exportDiagnostics")}
            </span>
            <span className="settings-row-desc">
              {t("settings.advanced.exportDiagnosticsDesc")}
            </span>
          </div>
          <div className="settings-row-control">
            <Button
              disabled={exporting}
              onClick={() => void handleExportDiagnostics()}
            >
              <FileArchive size={13} aria-hidden="true" />
              {exporting
                ? t("settings.advanced.exporting")
                : t("settings.advanced.exportDiagnostics")}
            </Button>
          </div>
        </div>

        <div data-setting="pruneWorktrees" className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.advanced.pruneWorktrees")}
            </span>
            <span className="settings-row-desc">
              {t("settings.advanced.pruneWorktreesDesc")}
            </span>
          </div>
          <div className="settings-row-control">
            <Button
              disabled={pruningWorktrees}
              onClick={() => void handleCleanWorktrees()}
            >
              <Trash2 size={13} aria-hidden="true" />
              {pruningWorktrees
                ? t("settings.advanced.pruning")
                : t("settings.advanced.pruneButton")}
            </Button>
          </div>
        </div>

        <div data-setting="onboarding" className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.advanced.onboarding")}
            </span>
            <span className="settings-row-desc">
              {t("settings.advanced.onboardingDesc")}
            </span>
          </div>
          <div className="settings-row-control settings-inline-actions">
            <Button onClick={() => setView("onboarding")}>
              <Sparkles size={13} aria-hidden="true" />
              {t("settings.advanced.openOnboarding")}
            </Button>
            {isMockApi && (
              <Button
                variant="ghost"
                onClick={() => void handleResetOnboarding()}
              >
                <RotateCcw size={13} aria-hidden="true" />
                {t("settings.advanced.resetOnboarding")}
              </Button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
