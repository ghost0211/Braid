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
import { isMockApi } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { copyTextToClipboard } from "./provider-meta";

const retentionPresets = [0, 7, 14, 30] as const;

function resolveDataDirDisplay(): string {
  if (isMockApi) return "C:\\Users\\demo\\AppData\\Roaming\\Braid";
  const platform = navigator.platform?.toLowerCase() ?? "";
  if (platform.includes("mac")) {
    return "~/Library/Application Support/Braid";
  }
  return "%APPDATA%\\Braid";
}

function clampDays(value: number): number {
  return Math.min(365, Math.max(0, Math.round(value)));
}

/** Advanced settings: data directory, raw protocol log retention, diagnostics, and maintenance. */
export function AdvancedSection() {
  const settings = useSettingsStore((state) => state.settings);
  const save = useSettingsStore((state) => state.save);
  const providers = useProvidersStore((state) => state.providers);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const setView = useUiStore((state) => state.setView);

  const dataDir = resolveDataDirDisplay();
  const logsDir = dataDir.includes("/")
    ? `${dataDir}/logs`
    : `${dataDir}\\logs`;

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

  const handleOpenDataDir = () => {
    toast(
      `待 WP-14 接入 diagnostics_open_dir 后自动在系统文件管理器打开：${dataDir}`,
    );
  };

  const handleExportDiagnostics = async () => {
    const summary = {
      exportedAt: new Date().toISOString(),
      mode: isMockApi ? "mock" : "tauri",
      dataDir,
      logsDir,
      settings,
      workspaceCount: workspaces.length,
      providers: providers.map((provider) => ({
        id: provider.id,
        status: provider.status,
        version: provider.version,
      })),
    };
    const ok = await copyTextToClipboard(JSON.stringify(summary, null, 2));
    if (ok) {
      toast(
        `已复制诊断摘要（不含凭据）；完整诊断包与日志目录打开待 WP-14 接入（${logsDir}）`,
      );
    } else {
      toast(`日志目录：${logsDir}（完整诊断包导出待 WP-14 接入）`);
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
              <Button onClick={handleOpenDataDir}>
                <FolderOpen size={13} aria-hidden="true" />
                打开目录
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
              收集设置、Provider 检测结果与日志目录信息用于排查问题（M1
              先复制摘要 / 打开日志目录）。
            </span>
          </div>
          <div className="settings-row-control">
            <Button onClick={() => void handleExportDiagnostics()}>
              <FileArchive size={13} aria-hidden="true" />
              导出诊断包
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
