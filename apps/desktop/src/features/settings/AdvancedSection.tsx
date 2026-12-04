import type { DiagnosticsPaths } from "@braid/protocol-ts";
import {
  Copy,
  FileArchive,
  FolderOpen,
  RotateCcw,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { reportError } from "../../app/actions";
import { Button, Input, toast } from "../../components/ui";
import { api, isMockApi } from "../../lib/ipc";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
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

  const [paths, setPaths] = useState<DiagnosticsPaths>(() =>
    resolveFallbackPaths(),
  );
  const [exporting, setExporting] = useState(false);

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

  useEffect(() => {
    setRetentionDraft(String(settings.rawLogRetentionDays));
  }, [settings.rawLogRetentionDays]);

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

  const handleCleanWorktrees = () => {
    toast("清理孤立 worktree 将在 M2 接入后端 worktree_prune 命令后启用");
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
        <p>本地存储位置、原始协议日志保留策略、诊断信息与引导重置。</p>
      </header>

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
              清理已归档或已删除任务遗留的 git worktree 目录（M2）。
            </span>
          </div>
          <div className="settings-row-control">
            <Button onClick={handleCleanWorktrees}>
              <Trash2 size={13} aria-hidden="true" />
              清理 worktree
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
