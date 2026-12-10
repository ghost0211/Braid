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
import { api, isMockApi } from "../../lib/ipc";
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
  return Math.min(365, Math.max(0, Math.round(value)));
}

/** Advanced settings: data directory, raw protocol log retention, diagnostics, and maintenance. */
export function AdvancedSection() {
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
    const normalized = nextRaw?.trim() || null;
    setSavingWorktreeRoot(true);
    setWorktreeRootError(null);
    try {
      const saved = await save({ worktreeRoot: normalized });
      setWorktreeRootDraft(saved.worktreeRoot ?? "");
      toast(
        saved.worktreeRoot
          ? `已保存 Worktree 根目录：${saved.worktreeRoot}`
          : "已恢复默认 Worktree 根目录",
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
            "输入 Worktree 根目录绝对路径",
            worktreeRootDraft || "D:\\Braid\\worktrees",
          )
        : await invoke<string | null>("plugin:dialog|open", {
            options: {
              directory: true,
              multiple: false,
              title: "选择 Worktree 根目录",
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
    if (ok) toast(`已复制数据目录路径：${dataDir}`);
    else toast("复制路径失败", "error");
  };

  const handleOpenDir = async (target: "data" | "logs") => {
    try {
      await api.diagnosticsOpenDir(target);
      if (isMockApi) {
        const dir = target === "logs" ? logsDir : dataDir;
        toast(
          `Mock 模式模拟打开${target === "logs" ? "日志" : "数据"}目录：${dir}`,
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
        toast(`已导出脱敏诊断报告并复制路径（不含凭据）：${exportPath}`);
      } else {
        toast(`已导出脱敏诊断报告（不含凭据）：${exportPath}`);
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
          ? `（部分项跳过：${result.errors.length} 个错误）`
          : "";
      if (result.removedWorktrees > 0) {
        toast(
          `已清理 ${result.removedWorktrees} 个孤立 worktree，整理 ${result.prunedRepos} 个仓库${errorSuffix}`,
        );
      } else {
        toast(
          `未发现孤立 worktree，已整理 ${result.prunedRepos} 个仓库${errorSuffix}`,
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
        <h2 id="settings-advanced-h">高级</h2>
        <p>
          应用更新、本地存储位置、原始协议日志保留策略、诊断信息与维护操作。
        </p>
      </header>

      <div className="settings-group">
        <div className="settings-row">
          <div className="settings-row-info">
            <label
              className="settings-row-label"
              htmlFor="setting-auto-check-updates"
            >
              启动时自动检查更新
            </label>
            <span className="settings-row-desc">
              当前版本：v{currentVersion}
              。开启后启动应用时自动静默检查新版本，手动检查不受影响。
            </span>
          </div>
          <div className="settings-row-control settings-inline-actions">
            <Switch
              id="setting-auto-check-updates"
              aria-label="启动时自动检查更新"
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
              {checkingUpdate ? "检查中…" : "检查更新"}
            </Button>
          </div>
        </div>
      </div>

      <div className="settings-group">
        <div className="settings-row settings-row--stacked">
          <div className="settings-row-info">
            <span className="settings-row-label">数据目录</span>
            <span className="settings-row-desc">
              保存 SQLite 数据库（braid.db）与应用及原始协议日志，不含任何 Agent
              凭据。
            </span>
          </div>
          <div className="settings-path-bar">
            <code className="settings-mono-path" title={dataDir}>
              {dataDir}
            </code>
            <div className="settings-path-actions">
              <Button
                aria-label="复制数据目录路径"
                onClick={() => void handleCopyPath()}
              >
                <Copy size={13} aria-hidden="true" />
                复制路径
              </Button>
              <Button onClick={() => void handleOpenDir("data")}>
                <FolderOpen size={13} aria-hidden="true" />
                打开目录
              </Button>
              <Button
                variant="ghost"
                onClick={() => void handleOpenDir("logs")}
              >
                <FolderOpen size={13} aria-hidden="true" />
                日志目录
              </Button>
            </div>
          </div>
        </div>

        <div className="settings-row settings-row--stacked">
          <div className="settings-row-info">
            <label
              className="settings-row-label"
              htmlFor="setting-worktree-root"
            >
              Worktree 根目录
            </label>
            <span className="settings-row-desc">
              自定义新建隔离 Worktree 的存放目录（留空使用平台默认路径；若设置了
              BRAID_WORKTREE_DIR 环境变量则以环境变量优先）。仅作用于之后新建的
              Worktree，已有任务目录不受影响。
            </span>
          </div>
          <div className="settings-worktree-root-bar">
            <Input
              id="setting-worktree-root"
              aria-label="Worktree 根目录"
              className="settings-worktree-root-input"
              placeholder="留空使用默认路径（如 %LOCALAPPDATA%\Braid\worktrees）"
              value={worktreeRootDraft}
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
                disabled={savingWorktreeRoot}
                onClick={() => void handlePickWorktreeRoot()}
              >
                <FolderOpen size={13} aria-hidden="true" />
                选择目录
              </Button>
              <Button
                variant="primary"
                disabled={savingWorktreeRoot || !worktreeRootChanged}
                onClick={() => void saveWorktreeRoot(worktreeRootDraft)}
              >
                保存
              </Button>
              <Button
                variant="ghost"
                disabled={
                  savingWorktreeRoot ||
                  (!settings.worktreeRoot && !worktreeRootDraft.trim())
                }
                onClick={() => void saveWorktreeRoot(null)}
              >
                <RotateCcw size={13} aria-hidden="true" />
                恢复默认
              </Button>
            </div>
          </div>
          {worktreeRootError && (
            <p className="settings-field-error" role="alert">
              {worktreeRootError}
            </p>
          )}
        </div>

        <div className="settings-row settings-row--stacked">
          <div className="settings-row-info">
            <label
              className="settings-row-label"
              htmlFor="setting-log-retention"
            >
              原始协议日志保留天数
            </label>
            <span className="settings-row-desc">
              控制 logs/raw/*.jsonl 的自动清理周期，设为 0
              表示永久保留（不自动删除）。
            </span>
          </div>
          <div className="settings-retention-controls">
            <div className="settings-unit-input">
              <Input
                id="setting-log-retention"
                type="number"
                min={0}
                max={365}
                className="settings-number-input"
                value={retentionDraft}
                onChange={(event) => {
                  const raw = event.target.value;
                  setRetentionDraft(raw);
                  const parsed = Number(raw);
                  if (raw !== "" && Number.isFinite(parsed)) {
                    void save({ rawLogRetentionDays: clampDays(parsed) }).catch(
                      reportError,
                    );
                  }
                }}
                onBlur={() => {
                  const parsed = Number(retentionDraft);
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
              <span className="settings-unit">天</span>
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
                  {days === 0 ? "不自动清理" : `${days} 天`}
                </Button>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="settings-group">
        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">导出诊断包</span>
            <span className="settings-row-desc">
              导出包含设置、Provider
              状态与日志路径的脱敏诊断报告（不含任何凭据或环境变量值）。
            </span>
          </div>
          <div className="settings-row-control">
            <Button
              disabled={exporting}
              onClick={() => void handleExportDiagnostics()}
            >
              <FileArchive size={13} aria-hidden="true" />
              {exporting ? "导出中…" : "导出诊断包"}
            </Button>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">清理孤立 Worktree</span>
            <span className="settings-row-desc">
              清理托管目录下不再被任何任务引用的孤立 worktree 目录，并整理本地
              Git 仓库元数据。
            </span>
          </div>
          <div className="settings-row-control">
            <Button
              disabled={pruningWorktrees}
              onClick={() => void handleCleanWorktrees()}
            >
              <Trash2 size={13} aria-hidden="true" />
              {pruningWorktrees ? "清理中…" : "清理 worktree"}
            </Button>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">首次启动引导</span>
            <span className="settings-row-desc">
              重新检查本地 Agent CLI、工作区与默认偏好设置。
            </span>
          </div>
          <div className="settings-row-control settings-inline-actions">
            <Button onClick={() => setView("onboarding")}>
              <Sparkles size={13} aria-hidden="true" />
              打开引导
            </Button>
            {isMockApi && (
              <Button
                variant="ghost"
                onClick={() => void handleResetOnboarding()}
              >
                <RotateCcw size={13} aria-hidden="true" />
                重置并进入
              </Button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
