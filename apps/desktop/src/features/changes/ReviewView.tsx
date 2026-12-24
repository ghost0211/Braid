import type {
  FileDiff,
  FileDiffSummary,
  FileOpenTarget,
  Task,
} from "@braid/protocol-ts";
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  FileWarning,
  FolderSearch,
  MessageSquare,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { reportError } from "../../app/actions";
import { type DiffMode, DiffViewer } from "../../components/code";
import {
  Button,
  EmptyState,
  IconButton,
  Kbd,
  ResizablePanels,
  Select,
  Skeleton,
  StatusIcon,
  Tooltip,
  toast,
} from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useSettingsStore } from "../../stores/settings";
import { useTurns } from "../../stores/transcript";
import { useSelectedTask, useUiStore } from "../../stores/ui";
import "./changes.css";
import {
  FileCommentsList,
  InlineCommentBar,
  useInlineComments,
} from "./InlineCommentBar";
import {
  ancestorDirIdsForFile,
  buildReviewFileTree,
  collectDirIds,
  flattenTreeFiles,
} from "./review/fileTree";
import { RevertConfirmDialog } from "./review/RevertConfirmDialog";
import { ReviewFileTree } from "./review/ReviewFileTree";
import { useNonGitTask } from "./useNonGitTask";
import "./review/review.css";
import {
  consumeReviewEntryHint,
  countLines,
  errorMessage,
  formatChangeKind,
  hasBlockingOverlay,
  isOversizedDiff,
  isTaskActiveForRevert,
  isTextInputTarget,
  normalizePath,
  pickNextPathAfterRevert,
  revertDisabledReason,
} from "./review/utils";

const REFRESH_THROTTLE_MS = 1000;

function TaskReviewView({ task }: { task: Task }) {
  const t = useT();
  const setView = useUiStore((s) => s.setView);
  const turns = useTurns(task.id);
  const [entryHint] = useState(() => consumeReviewEntryHint(task.id));

  const defaultDiffMode = useSettingsStore((s) => s.settings.defaultDiffMode);

  const [scope, setScope] = useState<string>(() => entryHint?.scope ?? "task");
  const [diffMode, setDiffMode] = useState<DiffMode>(defaultDiffMode);
  useEffect(() => {
    setDiffMode(defaultDiffMode);
  }, [defaultDiffMode]);
  const handleDiffModeChange = (next: DiffMode) => {
    setDiffMode(next);
    if (next !== useSettingsStore.getState().settings.defaultDiffMode) {
      void useSettingsStore
        .getState()
        .save({ defaultDiffMode: next })
        .catch(reportError);
    }
  };
  const [treeWidth, setTreeWidth] = useState(280);
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(
    () => new Set(),
  );

  const [summaries, setSummaries] = useState<FileDiffSummary[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(
    () => entryHint?.path ?? null,
  );

  const [fileDiff, setFileDiff] = useState<FileDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [forceLargeDiff, setForceLargeDiff] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [revertTarget, setRevertTarget] = useState<FileDiffSummary | null>(
    null,
  );
  const inlineComments = useInlineComments(task.id, selectedPath);
  const {
    taskComments,
    commentCounts,
    fileComments,
    commentDraft,
    editingComment,
    onCancel: cancelInlineComment,
  } = inlineComments;

  const treeNodes = useMemo(() => buildReviewFileTree(summaries), [summaries]);
  const orderedFiles = useMemo(() => flattenTreeFiles(treeNodes), [treeNodes]);
  const allDirIds = useMemo(() => collectDirIds(treeNodes), [treeNodes]);

  const scopeOptions = useMemo(
    () => [
      { value: "task", label: t("changes.scopeAll") },
      ...turns.map((turn, index) => ({
        value: turn.id,
        label: t("changes.scopeTurn", { index: index + 1 }),
      })),
    ],
    [turns, t],
  );

  const activeScopeValue = scopeOptions.some((opt) => opt.value === scope)
    ? scope
    : "task";

  const scopeIndex = useMemo(
    () => scopeOptions.findIndex((opt) => opt.value === activeScopeValue),
    [scopeOptions, activeScopeValue],
  );

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const item of summaries) {
      additions += item.additions;
      deletions += item.deletions;
    }
    return { files: summaries.length, additions, deletions };
  }, [summaries]);

  const selectedIndex = useMemo(
    () =>
      selectedPath === null
        ? -1
        : orderedFiles.findIndex(
            (item) => normalizePath(item.path) === normalizePath(selectedPath),
          ),
    [orderedFiles, selectedPath],
  );

  const selectedSummary =
    selectedIndex >= 0 ? (orderedFiles[selectedIndex] ?? null) : null;

  const isNonGit = useNonGitTask(task);
  const revertBlocked = isNonGit || isTaskActiveForRevert(task.status);
  const disabledReason = isNonGit
    ? t("changes.nonGitRevertDisabled")
    : revertDisabledReason(task.status);

  // Auto-refresh on TurnCompleted or FileChanged, throttled to once per 1s.
  const lastRefreshAtRef = useRef(0);
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    lastRefreshAtRef.current = 0;

    const triggerRefresh = () => {
      const now = Date.now();
      const elapsed = now - lastRefreshAtRef.current;
      if (elapsed >= REFRESH_THROTTLE_MS && !pendingTimerRef.current) {
        lastRefreshAtRef.current = now;
        setRefreshTick((tick) => tick + 1);
        return;
      }
      if (!pendingTimerRef.current) {
        const wait = Math.max(50, REFRESH_THROTTLE_MS - elapsed);
        pendingTimerRef.current = setTimeout(() => {
          pendingTimerRef.current = null;
          lastRefreshAtRef.current = Date.now();
          setRefreshTick((tick) => tick + 1);
        }, wait);
      }
    };

    const unsubscribe = api.onTaskEvent((env) => {
      if (env.taskId !== task.id) return;
      if (
        env.event.type === "turnCompleted" ||
        env.event.type === "fileChanged"
      ) {
        triggerRefresh();
      }
    });

    return () => {
      unsubscribe();
      if (pendingTimerRef.current) {
        clearTimeout(pendingTimerRef.current);
        pendingTimerRef.current = null;
      }
    };
  }, [task.id]);

  // Load diff summaries for the active scope.
  useEffect(() => {
    let cancelled = false;
    void refreshTick;
    setListLoading(true);
    setListError(null);

    const request =
      scope === "task" ? api.diffTask(task.id) : api.diffTurn(task.id, scope);

    void request
      .then((items) => {
        if (cancelled) return;
        const ordered = flattenTreeFiles(buildReviewFileTree(items));
        setSummaries(items);
        setListLoading(false);
        setSelectedPath((prev) => {
          if (prev) {
            const match = ordered.find(
              (item) => normalizePath(item.path) === normalizePath(prev),
            );
            if (match) return match.path;
          }
          return ordered[0]?.path ?? null;
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setListError(errorMessage(err));
        setSummaries([]);
        setListLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [task.id, scope, refreshTick]);

  // Load file diff when selectedPath or scope changes.
  useEffect(() => {
    if (!selectedPath) {
      setFileDiff(null);
      setDiffError(null);
      return;
    }
    let cancelled = false;
    void refreshTick;
    setDiffLoading(true);
    setDiffError(null);
    setForceLargeDiff(false);

    void api
      .diffFile(task.id, selectedPath, scope)
      .then((diff) => {
        if (cancelled) return;
        setFileDiff(diff);
        setDiffLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setFileDiff(null);
        setDiffError(errorMessage(err));
        setDiffLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [task.id, selectedPath, scope, refreshTick]);

  const expandAncestors = useCallback(
    (path: string) => {
      const ancestors = ancestorDirIdsForFile(treeNodes, path);
      if (ancestors.length === 0) return;
      setCollapsedDirs((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const id of ancestors) {
          if (next.delete(id)) changed = true;
        }
        return changed ? next : prev;
      });
    },
    [treeNodes],
  );

  const selectRelativeFile = useCallback(
    (delta: 1 | -1) => {
      if (orderedFiles.length === 0) return;
      const nextIndex =
        selectedIndex < 0
          ? delta > 0
            ? 0
            : orderedFiles.length - 1
          : Math.max(
              0,
              Math.min(orderedFiles.length - 1, selectedIndex + delta),
            );
      const target = orderedFiles[nextIndex];
      if (!target) return;
      expandAncestors(target.path);
      setSelectedPath(target.path);
    },
    [orderedFiles, selectedIndex, expandAncestors],
  );

  const stepScope = useCallback(
    (delta: 1 | -1) => {
      if (scopeOptions.length <= 1) return;
      const base = Math.max(scopeIndex, 0);
      const nextIndex = Math.max(
        0,
        Math.min(scopeOptions.length - 1, base + delta),
      );
      if (nextIndex !== base) {
        const nextOpt = scopeOptions[nextIndex];
        if (nextOpt) setScope(nextOpt.value);
      }
    },
    [scopeOptions, scopeIndex],
  );

  // Full-screen review keyboard shortcuts: J/K files, [/] scopes, Esc back.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (revertTarget !== null || hasBlockingOverlay()) return;
      if (isTextInputTarget(event.target)) return;

      const key = event.key;
      if (key === "Escape") {
        if (
          event.repeat ||
          event.ctrlKey ||
          event.altKey ||
          event.metaKey ||
          event.shiftKey
        ) {
          return;
        }
        if (useUiStore.getState().sidebarMobileOpen) return;
        event.preventDefault();
        if (commentDraft !== null || editingComment !== null) {
          cancelInlineComment();
          return;
        }
        setView("main");
        return;
      }

      if (event.ctrlKey || event.altKey || event.metaKey) return;

      if (key === "j" || key === "J") {
        event.preventDefault();
        selectRelativeFile(1);
      } else if (key === "k" || key === "K") {
        event.preventDefault();
        selectRelativeFile(-1);
      } else if (key === "[") {
        event.preventDefault();
        stepScope(-1);
      } else if (key === "]") {
        event.preventDefault();
        stepScope(1);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    revertTarget,
    commentDraft,
    editingComment,
    cancelInlineComment,
    selectRelativeFile,
    stepScope,
    setView,
  ]);

  const handleToggleDir = useCallback((dirId: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirId)) next.delete(dirId);
      else next.add(dirId);
      return next;
    });
  }, []);

  const allDirsCollapsed =
    allDirIds.length > 0 && allDirIds.every((id) => collapsedDirs.has(id));

  const handleToggleAllDirs = useCallback(() => {
    setCollapsedDirs(allDirsCollapsed ? new Set() : new Set(allDirIds));
  }, [allDirsCollapsed, allDirIds]);

  const handleOpenFile = useCallback(
    (target: FileOpenTarget) => {
      void api
        .taskOpenFile(task.id, selectedPath, target)
        .catch((err) => toast(errorMessage(err), "error"));
    },
    [task.id, selectedPath],
  );

  const handleReturnAndSendComments = useCallback(() => {
    setView("main");
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLElement>("[data-braid-composer-input]")
        ?.focus();
    });
  }, [setView]);

  const handleReverted = useCallback(
    (revertedPath: string) => {
      const orderedPaths = orderedFiles.map((item) => item.path);
      const nextPath = pickNextPathAfterRevert(
        orderedPaths,
        selectedPath,
        revertedPath,
      );
      if (scope === "task") {
        const targetNorm = normalizePath(revertedPath);
        setSummaries((prev) =>
          prev.filter((item) => normalizePath(item.path) !== targetNorm),
        );
        setSelectedPath(nextPath);
      }
      setRefreshTick((tick) => tick + 1);
    },
    [orderedFiles, selectedPath, scope],
  );

  const selectedKind = selectedSummary
    ? formatChangeKind(selectedSummary.change)
    : null;

  const showOversizedDegrade =
    fileDiff !== null &&
    !fileDiff.binary &&
    isOversizedDiff(fileDiff) &&
    !forceLargeDiff;

  return (
    <section className="review-view" aria-label={t("review.aria")}>
      <header className="review-header">
        <div className="review-header-left">
          <Button
            className="review-back-btn"
            onClick={() => setView("main")}
            aria-label={t("review.backToMain")}
          >
            <ArrowLeft size={13} aria-hidden="true" />
            {t("common.back")}
            <Kbd>Esc</Kbd>
          </Button>
          <StatusIcon status={task.status} unread={task.unread} />
          <h1 className="review-task-title" title={task.title}>
            {task.title}
          </h1>
        </div>

        <div className="review-header-scope">
          <IconButton
            label={t("review.prevScope")}
            className="review-scope-step"
            disabled={scopeIndex <= 0}
            onClick={() => stepScope(-1)}
          >
            <ChevronLeft size={14} aria-hidden="true" />
          </IconButton>
          <Select
            label={t("changes.scopeAria")}
            value={activeScopeValue}
            options={scopeOptions}
            onValueChange={setScope}
          />
          <IconButton
            label={t("review.nextScope")}
            className="review-scope-step"
            disabled={scopeIndex < 0 || scopeIndex >= scopeOptions.length - 1}
            onClick={() => stepScope(1)}
          >
            <ChevronRight size={14} aria-hidden="true" />
          </IconButton>
        </div>

        <span className="review-header-summary">
          <span>{t("changes.filesCount", { count: totals.files })}</span>
          <span className="diff-add">+{totals.additions}</span>
          <span className="diff-del">−{totals.deletions}</span>
          {orderedFiles.length > 0 && selectedIndex >= 0 && (
            <span
              className="review-header-pos"
              title={t("review.currentFileIndex")}
            >
              {selectedIndex + 1} / {orderedFiles.length}
            </span>
          )}
          {taskComments.length > 0 && (
            <span className="review-comments-pill">
              <MessageSquare size={11} aria-hidden="true" />
              <span>
                {t("changes.commentPendingCount", {
                  count: taskComments.length,
                })}
              </span>
            </span>
          )}
        </span>

        <div className="review-header-actions">
          {taskComments.length > 0 && (
            <Tooltip content={t("changes.commentBackAndSendTooltip")}>
              <Button
                variant="primary"
                className="review-send-comments-btn"
                onClick={handleReturnAndSendComments}
              >
                <MessageSquare size={13} aria-hidden="true" />
                <span>
                  {t("changes.commentBackAndSend", {
                    count: taskComments.length,
                  })}
                </span>
              </Button>
            </Tooltip>
          )}
          <fieldset
            className="changes-mode-toggle"
            aria-label={t("changes.diffModeAria")}
          >
            <button
              type="button"
              aria-pressed={diffMode === "unified"}
              onClick={() => handleDiffModeChange("unified")}
            >
              {t("changes.modeUnified")}
            </button>
            <button
              type="button"
              aria-pressed={diffMode === "split"}
              onClick={() => handleDiffModeChange("split")}
            >
              {t("changes.modeSplit")}
            </button>
          </fieldset>

          <IconButton
            label={t("common.openInExplorer")}
            onClick={() => handleOpenFile("explorer")}
          >
            <FolderSearch size={14} aria-hidden="true" />
          </IconButton>
          <IconButton
            label={t("common.openInEditor")}
            onClick={() => handleOpenFile("editor")}
          >
            <ArrowUpRight size={14} aria-hidden="true" />
          </IconButton>

          <Button
            variant="danger"
            disabled={!selectedSummary || revertBlocked || listLoading}
            title={disabledReason ?? t("review.revertTooltip")}
            onClick={() => {
              if (selectedSummary) setRevertTarget(selectedSummary);
            }}
          >
            <RotateCcw size={13} aria-hidden="true" />
            {t("changes.revertFile")}
          </Button>
        </div>
      </header>

      {listLoading && summaries.length === 0 ? (
        <div
          className="changes-loading"
          role="status"
          aria-label={t("changes.loadingList")}
        >
          <Skeleton />
          <Skeleton />
          <Skeleton />
        </div>
      ) : listError ? (
        <EmptyState title={t("changes.loadFailed")}>
          <p>{listError}</p>
          <Button onClick={() => setRefreshTick((tick) => tick + 1)}>
            <RefreshCw size={13} aria-hidden="true" />
            {t("common.retry")}
          </Button>
        </EmptyState>
      ) : summaries.length === 0 ? (
        <EmptyState title={t("changes.empty")}>
          <Button onClick={() => setView("main")}>
            {t("review.backToMain")}
          </Button>
        </EmptyState>
      ) : (
        <div className="review-body">
          <aside
            id="braid-review-tree"
            className="review-tree-frame"
            style={{ width: treeWidth }}
            aria-label={t("review.treeAria")}
          >
            <div className="review-tree-toolbar">
              <span>
                {t("review.treeHeading", { count: orderedFiles.length })}
              </span>
              {allDirIds.length > 0 && (
                <Button
                  variant="ghost"
                  className="review-tree-toggle-all"
                  onClick={handleToggleAllDirs}
                >
                  {allDirsCollapsed
                    ? t("review.expandAll")
                    : t("review.collapseAll")}
                </Button>
              )}
            </div>

            <div className="review-tree-scroll">
              <ReviewFileTree
                nodes={treeNodes}
                collapsedDirs={collapsedDirs}
                selectedPath={selectedPath}
                revertDisabled={revertBlocked}
                revertDisabledReason={disabledReason}
                commentCounts={commentCounts}
                onToggleDir={handleToggleDir}
                onSelectFile={setSelectedPath}
                onRequestRevert={setRevertTarget}
              />
            </div>

            <footer className="review-shortcuts-bar">
              <span className="review-shortcut-hint">
                <Kbd>J</Kbd>/<Kbd>K</Kbd> {t("review.hintFiles")}
              </span>
              <span className="review-shortcut-hint">
                <Kbd>[</Kbd>/<Kbd>]</Kbd> {t("review.hintTurns")}
              </span>
              <span className="review-shortcut-hint">
                <Kbd>Esc</Kbd> {t("review.hintBack")}
              </span>
            </footer>

            <ResizablePanels
              label={t("review.resizeTree")}
              controls="braid-review-tree"
              side="left"
              value={treeWidth}
              min={200}
              max={480}
              onResize={setTreeWidth}
            />
          </aside>

          <div className="review-diff-pane">
            {selectedPath && (
              <div className="review-diff-header">
                {selectedKind && (
                  <>
                    <span
                      className="changes-kind"
                      data-kind={selectedKind.letter}
                      aria-hidden="true"
                    >
                      {selectedKind.letter}
                    </span>
                    <span className="sr-only">{selectedKind.label}</span>
                  </>
                )}
                <code className="review-diff-path" title={selectedPath}>
                  {selectedPath}
                </code>
                {selectedKind?.from && (
                  <span className="review-diff-renamed">
                    ← {selectedKind.from}
                  </span>
                )}
                {selectedSummary && (
                  <span className="changes-file-stats">
                    {selectedSummary.binary ? (
                      <span>{t("common.binary")}</span>
                    ) : (
                      <>
                        {selectedSummary.additions > 0 && (
                          <span className="diff-add">
                            +{selectedSummary.additions}
                          </span>
                        )}
                        {selectedSummary.deletions > 0 && (
                          <span className="diff-del">
                            −{selectedSummary.deletions}
                          </span>
                        )}
                      </>
                    )}
                  </span>
                )}
                <div className="review-diff-nav">
                  <IconButton
                    label={t("review.prevFile")}
                    disabled={selectedIndex <= 0}
                    onClick={() => selectRelativeFile(-1)}
                  >
                    <ChevronUp size={14} aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    label={t("review.nextFile")}
                    disabled={
                      selectedIndex < 0 ||
                      selectedIndex >= orderedFiles.length - 1
                    }
                    onClick={() => selectRelativeFile(1)}
                  >
                    <ChevronDown size={14} aria-hidden="true" />
                  </IconButton>
                </div>
              </div>
            )}

            <FileCommentsList
              comments={fileComments}
              editingId={editingComment?.id}
              onEdit={inlineComments.onStartEdit}
              onDelete={inlineComments.onDelete}
            />
            <InlineCommentBar
              draft={commentDraft}
              editing={editingComment}
              onSaveNew={inlineComments.onSaveNew}
              onSaveEdit={inlineComments.onSaveEdit}
              onCancel={cancelInlineComment}
            />

            <div className="review-diff-body" data-selection-zone="review">
              {diffLoading ? (
                <div
                  className="changes-loading"
                  role="status"
                  aria-label={t("changes.loadingDiff")}
                >
                  <Skeleton />
                  <Skeleton />
                  <Skeleton />
                </div>
              ) : diffError ? (
                <div className="changes-degraded">
                  <FileWarning size={20} aria-hidden="true" />
                  <span>{t("changes.diffError", { error: diffError })}</span>
                </div>
              ) : fileDiff?.binary || selectedSummary?.binary ? (
                <div className="changes-degraded">
                  <FileWarning size={20} aria-hidden="true" />
                  <span>{t("changes.binaryPreview")}</span>
                  <code>{selectedPath}</code>
                </div>
              ) : showOversizedDegrade && fileDiff ? (
                <div className="changes-degraded">
                  <FileWarning size={20} aria-hidden="true" />
                  <span>
                    {t("changes.oversizedDiff", {
                      lines: Math.max(
                        countLines(fileDiff.oldText),
                        countLines(fileDiff.newText),
                      ),
                    })}
                  </span>
                  <Button onClick={() => setForceLargeDiff(true)}>
                    {t("changes.expandAnyway")}
                  </Button>
                </div>
              ) : fileDiff ? (
                <DiffViewer
                  old={fileDiff.oldText ?? ""}
                  new={fileDiff.newText ?? ""}
                  mode={diffMode}
                  path={fileDiff.path}
                  comments={fileComments}
                  onRequestComment={inlineComments.onRequestComment}
                  onSelectComment={inlineComments.onSelectComment}
                />
              ) : null}
            </div>
          </div>
        </div>
      )}

      <RevertConfirmDialog
        task={task}
        target={revertTarget}
        scope={activeScopeValue}
        onClose={() => setRevertTarget(null)}
        onReverted={handleReverted}
      />
    </section>
  );
}

/** Full-screen diff review page with collapsible directory tree, keyboard navigation, and file revert. */
export function ReviewView() {
  const t = useT();
  const task = useSelectedTask();
  const setView = useUiStore((s) => s.setView);

  useEffect(() => {
    if (task) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.key !== "Escape" ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      if (hasBlockingOverlay() || isTextInputTarget(event.target)) return;
      if (useUiStore.getState().sidebarMobileOpen) return;
      event.preventDefault();
      setView("main");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [task, setView]);

  if (!task) {
    return (
      <section className="review-view" aria-label={t("review.aria")}>
        <header className="review-header">
          <div className="review-header-left">
            <Button
              className="review-back-btn"
              onClick={() => setView("main")}
              aria-label={t("review.backToMain")}
            >
              <ArrowLeft size={13} aria-hidden="true" />
              {t("common.back")}
              <Kbd>Esc</Kbd>
            </Button>
          </div>
        </header>
        <EmptyState title={t("common.noTaskSelected")}>
          <Button onClick={() => setView("main")}>
            {t("review.backToMain")}
          </Button>
        </EmptyState>
      </section>
    );
  }

  return <TaskReviewView key={task.id} task={task} />;
}
