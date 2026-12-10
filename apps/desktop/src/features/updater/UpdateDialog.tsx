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
import { type Locale, useI18n } from "../../i18n";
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

function formatPublishDate(locale: Locale, date?: string): string | null {
  if (!date) return null;
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return date;
  return parsed.toLocaleString(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Modal dialog for checking, downloading, and installing Braid desktop updates. */
export function UpdateDialog() {
  const { locale, t } = useI18n();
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
  const publishedAt = formatPublishDate(locale, updateInfo?.date);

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
        aria-label={t("updater.title")}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <div className="updater-header">
          <Dialog.Title asChild>
            <h2>{t("updater.title")}</h2>
          </Dialog.Title>
          <span className="updater-version-pill">
            {t("updater.currentVersion", { version: currentVersion })}
          </span>
        </div>

        <Dialog.Description className="sr-only">
          {t("updater.srDesc")}
        </Dialog.Description>

        {status === "idle" && (
          <div className="updater-state-card">
            <Info size={18} className="updater-state-icon" aria-hidden="true" />
            <div className="updater-state-body">
              <div className="updater-state-title">
                {t("updater.idleTitle")}
              </div>
              <p className="updater-state-text">{t("updater.idleDesc")}</p>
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
              <div className="updater-state-title">
                {t("updater.checkingTitle")}
              </div>
              <p className="updater-state-text">{t("updater.checkingDesc")}</p>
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
              <div className="updater-state-title">
                {t("updater.upToDateTitle")}
              </div>
              <p className="updater-state-text">
                {t("updater.upToDateDesc", { version: currentVersion })}
              </p>
            </div>
          </div>
        )}

        {status === "unsupported" && (
          <div className="updater-state-card" role="status">
            <Info size={18} className="updater-state-icon" aria-hidden="true" />
            <div className="updater-state-body">
              <div className="updater-state-title">
                {t("updater.unsupportedTitle")}
              </div>
              <p className="updater-state-text">
                {t("updater.unsupportedDesc")}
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
              <div className="updater-state-title">
                {t("updater.errorTitle")}
              </div>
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
                <section
                  className="updater-notes"
                  aria-label={t("updater.notesAria")}
                >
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
                      {t("updater.activeTasksTitle", {
                        count: activeTaskCount,
                      })}
                    </div>
                    <div className="updater-warning-desc">
                      {confirmInterrupt
                        ? t("updater.activeTasksConfirm")
                        : t("updater.activeTasksAdvice")}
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
                          ? t("updater.installing")
                          : t("updater.downloading")}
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
                      aria-label={t("updater.progressAria")}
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
              {t("updater.openReleases")}
            </Button>
          )}

          {status === "error" && (
            <Button
              variant="primary"
              onClick={() => void checkForUpdates({ openDialog: true })}
            >
              <RefreshCw size={14} aria-hidden="true" />
              {t("common.retry")}
            </Button>
          )}

          {(status === "idle" || status === "upToDate") && (
            <Button onClick={() => void checkForUpdates({ openDialog: true })}>
              <RefreshCw size={14} aria-hidden="true" />
              {t("updater.recheck")}
            </Button>
          )}

          {status === "available" && confirmInterrupt && (
            <>
              <Button onClick={() => setConfirmInterrupt(false)}>
                {t("updater.skipForNow")}
              </Button>
              <Button variant="danger" onClick={handleInstallClick}>
                <ArrowDownToLine size={14} aria-hidden="true" />
                {t("updater.confirmInterrupt")}
              </Button>
            </>
          )}

          {status === "available" && !confirmInterrupt && (
            <>
              <Button onClick={closeDialog}>{t("updater.later")}</Button>
              <Button variant="primary" onClick={handleInstallClick}>
                <ArrowDownToLine size={14} aria-hidden="true" />
                {t("updater.downloadAndRestart")}
              </Button>
            </>
          )}

          {status !== "available" && !busy && (
            <Button onClick={closeDialog}>{t("common.close")}</Button>
          )}
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
