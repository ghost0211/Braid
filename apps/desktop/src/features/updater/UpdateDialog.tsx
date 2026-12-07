import {
  AlertTriangle,
  ArrowDownToLine,
  CheckCircle2,
  ExternalLink,
  Info,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { useEffect, useState } from "react";
import { reportError } from "../../app/actions";
import { Button, Dialog } from "../../components/ui";
import { useTasksStore } from "../../stores/tasks";
import {
  countActiveTasks,
  GITHUB_RELEASES_URL,
  openExternalUrl,
  useUpdaterStore,
} from "./store";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatPublishDate(date?: string): string | null {
  if (!date) return null;
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return date;
  return parsed.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Modal dialog for checking, downloading, and installing Braid desktop updates. */
export function UpdateDialog() {
  const dialogOpen = useUpdaterStore((state) => state.dialogOpen);
  const closeDialog = useUpdaterStore((state) => state.closeDialog);
  const status = useUpdaterStore((state) => state.status);
  const currentVersion = useUpdaterStore((state) => state.currentVersion);
  const updateInfo = useUpdaterStore((state) => state.updateInfo);
  const progress = useUpdaterStore((state) => state.progress);
  const error = useUpdaterStore((state) => state.error);
  const checkForUpdates = useUpdaterStore((state) => state.checkForUpdates);
  const downloadAndInstallUpdate = useUpdaterStore(
    (state) => state.downloadAndInstallUpdate,
  );
  const tasks = useTasksStore((state) => state.tasks);
  const activeTaskCount = countActiveTasks(tasks);

  const [confirmInterrupt, setConfirmInterrupt] = useState(false);

  useEffect(() => {
    if (!dialogOpen || status !== "available") {
      setConfirmInterrupt(false);
    }
  }, [dialogOpen, status]);

  const busy = status === "downloading" || status === "installing";
  const publishedAt = formatPublishDate(updateInfo?.date);

  function handleOpenReleases() {
    void openExternalUrl(GITHUB_RELEASES_URL).catch(reportError);
  }

  function handleInstallClick() {
    if (activeTaskCount > 0 && !confirmInterrupt) {
      setConfirmInterrupt(true);
      return;
    }
    setConfirmInterrupt(false);
    void downloadAndInstallUpdate();
  }

  return (
    <Dialog.Root
      open={dialogOpen}
      onOpenChange={(open) => {
        if (!open && !busy) closeDialog();
      }}
    >
      <Dialog.Content
        className="updater-dialog"
        aria-label="检查更新"
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <div className="updater-header">
          <Dialog.Title asChild>
            <h2>检查更新</h2>
          </Dialog.Title>
          <span className="updater-version-pill">当前 v{currentVersion}</span>
        </div>

        <Dialog.Description className="sr-only">
          查看 Braid 桌面端新版本状态并执行签名校验与安装升级。
        </Dialog.Description>

        {status === "idle" && (
          <div className="updater-state-card">
            <Info size={18} className="updater-state-icon" aria-hidden="true" />
            <div className="updater-state-body">
              <div className="updater-state-title">准备检查更新</div>
              <p className="updater-state-text">
                点击下方按钮从 Braid 官方发布源获取最新版本信息。
              </p>
            </div>
          </div>
        )}

        {status === "checking" && (
          <div className="updater-state-card" role="status" aria-live="polite">
            <Loader2
              size={18}
              className="updater-state-icon updater-spin"
              aria-hidden="true"
            />
            <div className="updater-state-body">
              <div className="updater-state-title">正在检查更新…</div>
              <p className="updater-state-text">
                正在连接发布源查询可用版本，请稍候。
              </p>
            </div>
          </div>
        )}

        {status === "upToDate" && (
          <div className="updater-state-card" role="status">
            <CheckCircle2
              size={18}
              className="updater-state-icon updater-state-icon--done"
              aria-hidden="true"
            />
            <div className="updater-state-body">
              <div className="updater-state-title">当前已是最新版本</div>
              <p className="updater-state-text">
                你正在运行 Braid v{currentVersion}，无需升级。
              </p>
            </div>
          </div>
        )}

        {status === "unsupported" && (
          <div className="updater-state-card" role="status">
            <Info size={18} className="updater-state-icon" aria-hidden="true" />
            <div className="updater-state-body">
              <div className="updater-state-title">当前为浏览器预览模式</div>
              <p className="updater-state-text">
                应用内自动更新仅在 Braid 桌面端应用中可用。你可以前往 GitHub
                Releases 查看最新安装包。
              </p>
            </div>
          </div>
        )}

        {status === "error" && (
          <div
            className="updater-state-card updater-state-card--error"
            role="alert"
          >
            <AlertTriangle
              size={18}
              className="updater-state-icon updater-state-icon--error"
              aria-hidden="true"
            />
            <div className="updater-state-body">
              <div className="updater-state-title">检查或安装更新失败</div>
              <p className="updater-state-text">{error}</p>
            </div>
          </div>
        )}

        {(status === "available" ||
          status === "downloading" ||
          status === "installing") &&
          updateInfo && (
            <div className="updater-release">
              <div className="updater-version-compare">
                <span className="updater-version-tag">
                  v{updateInfo.currentVersion}
                </span>
                <span className="updater-version-arrow" aria-hidden="true">
                  →
                </span>
                <span className="updater-version-tag updater-version-tag--target">
                  v{updateInfo.version}
                </span>
                {publishedAt && (
                  <span className="updater-publish-date">{publishedAt}</span>
                )}
              </div>

              {updateInfo.body && (
                <section className="updater-notes" aria-label="更新说明">
                  {updateInfo.body}
                </section>
              )}

              {status === "available" && activeTaskCount > 0 && (
                <div
                  className={
                    confirmInterrupt
                      ? "updater-warning updater-warning--confirm"
                      : "updater-warning"
                  }
                  role="alert"
                >
                  <AlertTriangle size={16} aria-hidden="true" />
                  <div>
                    <div className="updater-warning-title">
                      当前有 {activeTaskCount}{" "}
                      个任务正在运行，重启安装将中断这些任务
                    </div>
                    <div className="updater-warning-desc">
                      {confirmInterrupt
                        ? "请再次确认：继续将立即下载更新并重启 Braid，未完成的任务进程会被终止。"
                        : "建议等待任务完成后再重启，或确认中断后立即升级。"}
                    </div>
                  </div>
                </div>
              )}

              {(status === "downloading" || status === "installing") &&
                progress && (
                  <div className="updater-progress-wrap" aria-live="polite">
                    <div className="updater-progress-head">
                      <span>
                        {status === "installing"
                          ? "下载完成，正在安装并准备重启…"
                          : "正在下载更新包并校验签名…"}
                      </span>
                      <span className="updater-progress-metric">
                        {progress.percent !== null
                          ? `${progress.percent}%`
                          : formatBytes(progress.downloadedBytes)}
                        {progress.totalBytes
                          ? ` · ${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}`
                          : ""}
                      </span>
                    </div>
                    <div
                      className="updater-progress-track"
                      role="progressbar"
                      aria-label="更新下载进度"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={progress.percent ?? undefined}
                    >
                      <div
                        className={
                          progress.percent === null
                            ? "updater-progress-bar updater-progress-bar--indeterminate"
                            : "updater-progress-bar"
                        }
                        style={
                          progress.percent !== null
                            ? { width: `${progress.percent}%` }
                            : undefined
                        }
                      />
                    </div>
                  </div>
                )}
            </div>
          )}

        <div className="dialog-actions">
          {(status === "error" || status === "unsupported") && (
            <Button onClick={handleOpenReleases}>
              <ExternalLink size={14} aria-hidden="true" />
              打开 Releases 页面
            </Button>
          )}

          {status === "error" && (
            <Button
              variant="primary"
              onClick={() => void checkForUpdates({ openDialog: true })}
            >
              <RefreshCw size={14} aria-hidden="true" />
              重试
            </Button>
          )}

          {(status === "idle" || status === "upToDate") && (
            <Button onClick={() => void checkForUpdates({ openDialog: true })}>
              <RefreshCw size={14} aria-hidden="true" />
              重新检查
            </Button>
          )}

          {status === "available" && confirmInterrupt && (
            <>
              <Button onClick={() => setConfirmInterrupt(false)}>
                暂不更新
              </Button>
              <Button variant="danger" onClick={handleInstallClick}>
                <ArrowDownToLine size={14} aria-hidden="true" />
                仍要下载并重启
              </Button>
            </>
          )}

          {status === "available" && !confirmInterrupt && (
            <>
              <Button onClick={closeDialog}>稍后再说</Button>
              <Button variant="primary" onClick={handleInstallClick}>
                <ArrowDownToLine size={14} aria-hidden="true" />
                下载并重启更新
              </Button>
            </>
          )}

          {status !== "available" && !busy && (
            <Button onClick={closeDialog}>关闭</Button>
          )}
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
