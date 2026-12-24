import {
  AlertTriangle,
  ArrowDownToLine,
  CheckCircle2,
  ExternalLink,
  Info,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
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

const INLINE_TOKEN_RE =
  /(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]]+\]\(https:\/\/[^)\s]+\)|https:\/\/[^\s<>()]+[^\s<>().,;:!?"'）)】\]])/g;

function renderInlineNotes(
  text: string,
  onOpenLink: (url: string) => void,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(INLINE_TOKEN_RE)) {
    const start = match.index ?? 0;
    const token = match[0];
    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start));
    }
    if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(<strong key={`b-${start}`}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code key={`c-${start}`} className="updater-notes-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("[")) {
      const split = token.indexOf("](");
      const label = token.slice(1, split);
      const url = token.slice(split + 2, -1);
      nodes.push(
        <button
          key={`l-${start}`}
          type="button"
          className="updater-notes-link"
          onClick={() => onOpenLink(url)}
        >
          {label}
        </button>,
      );
    } else if (token.startsWith("https://")) {
      nodes.push(
        <button
          key={`u-${start}`}
          type="button"
          className="updater-notes-link"
          onClick={() => onOpenLink(token)}
        >
          {token}
        </button>,
      );
    } else {
      nodes.push(token);
    }
    lastIndex = start + token.length;
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

type NotesBlock =
  | { kind: "heading"; key: string; text: string }
  | { kind: "list"; key: string; items: Array<{ key: string; text: string }> }
  | { kind: "paragraph"; key: string; text: string };

function parseReleaseNotes(raw: string): NotesBlock[] {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const blocks: NotesBlock[] = [];
  let listItems: Array<{ key: string; text: string }> = [];
  let paragraphLines: string[] = [];

  const flushList = (index: number) => {
    if (listItems.length > 0) {
      blocks.push({ kind: "list", key: `ul-${index}`, items: listItems });
      listItems = [];
    }
  };
  const flushParagraph = (index: number) => {
    if (paragraphLines.length > 0) {
      blocks.push({
        kind: "paragraph",
        key: `p-${index}`,
        text: paragraphLines.join("\n"),
      });
      paragraphLines = [];
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      flushList(i);
      flushParagraph(i);
      continue;
    }
    const headingMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flushList(i);
      flushParagraph(i);
      blocks.push({
        kind: "heading",
        key: `h-${i}`,
        text: headingMatch[1].trim(),
      });
      continue;
    }
    const bulletMatch = /^(?:[-*+•]|\d+[.)])\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      flushParagraph(i);
      listItems.push({ key: `li-${i}`, text: bulletMatch[1].trim() });
      continue;
    }
    flushList(i);
    paragraphLines.push(trimmed);
  }
  flushList(lines.length);
  flushParagraph(lines.length);
  return blocks;
}

function ReleaseNotesContent({
  body,
  onOpenLink,
}: {
  body: string;
  onOpenLink: (url: string) => void;
}) {
  const blocks = parseReleaseNotes(body);
  return (
    <div className="updater-notes-content">
      {blocks.map((block) => {
        if (block.kind === "heading") {
          return (
            <h3 key={block.key} className="updater-notes-heading">
              {renderInlineNotes(block.text, onOpenLink)}
            </h3>
          );
        }
        if (block.kind === "list") {
          return (
            <ul key={block.key} className="updater-notes-list">
              {block.items.map((item) => (
                <li key={item.key}>
                  {renderInlineNotes(item.text, onOpenLink)}
                </li>
              ))}
            </ul>
          );
        }
        return (
          <p key={block.key} className="updater-notes-paragraph">
            {renderInlineNotes(block.text, onOpenLink)}
          </p>
        );
      })}
    </div>
  );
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

  function handleOpenUrl(url: string) {
    void openExternalUrl(url).catch(reportError);
  }

  function handleOpenReleases() {
    handleOpenUrl(GITHUB_RELEASES_URL);
  }

  const releaseTagUrl = updateInfo?.version
    ? `${GITHUB_RELEASES_URL}/tag/v${updateInfo.version.replace(/^v/i, "")}`
    : GITHUB_RELEASES_URL;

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

              <div className="updater-notes-box">
                <div className="updater-notes-head">
                  <span className="updater-notes-title">
                    {t("updater.notesTitle")}
                  </span>
                  <button
                    type="button"
                    className="updater-notes-ext-link"
                    onClick={() => handleOpenUrl(releaseTagUrl)}
                  >
                    <span>{t("updater.viewReleasePage")}</span>
                    <ExternalLink size={12} aria-hidden="true" />
                  </button>
                </div>
                <section
                  className="updater-notes"
                  aria-label={t("updater.notesAria")}
                  data-selection-zone="updater-notes"
                >
                  {updateInfo.body?.trim() ? (
                    <ReleaseNotesContent
                      body={updateInfo.body}
                      onOpenLink={handleOpenUrl}
                    />
                  ) : (
                    <p className="updater-notes-paragraph">
                      {t("updater.notesFallback", {
                        version: updateInfo.version,
                      })}
                    </p>
                  )}
                </section>
              </div>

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
