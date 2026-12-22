import type {
  CompareCandidateMetrics,
  Comparison,
  ComparisonEntry,
  FileChangeKind,
  FileDiff,
  FileDiffSummary,
  Task,
} from "@braid/protocol-ts";
import {
  CheckCircle2,
  ExternalLink,
  FileDiff as FileDiffIcon,
  FileWarning,
  GitBranch,
  Maximize2,
  MessageSquare,
  Minimize2,
  ShieldCheck,
  Square,
  Star,
  Wrench,
  XCircle,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { reportError } from "../../app/actions";
import { DiffViewer } from "../../components/code";
import {
  Button,
  IconButton,
  Input,
  ProviderDot,
  Skeleton,
  StatusIcon,
  Tooltip,
  taskStatusLabels,
} from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useUiStore } from "../../stores/ui";
import { isScratchWorkspace } from "../../stores/workspaces";
import { effortLabels } from "../composer/options";
import { ConversationView } from "../conversation";
import type { CompareCandidateNote } from "./compare-notes";
import {
  blindSlotLetter,
  getCandidateDisplayLabel,
} from "./compare-verify-utils";
import "./compare.css";

export type CompareColumnTab = "chat" | "diff";

export interface CompareColumnProps {
  comparison: Comparison;
  entry: ComparisonEntry;
  task: Task | undefined;
  tab: CompareColumnTab;
  onTabChange: (tab: CompareColumnTab) => void;
  onAdoptClick: () => void;
  blindMode?: boolean;
  candidateMetrics?: CompareCandidateMetrics;
  repairing?: boolean;
  onRequestRepair?: () => void;
  onRequestIndependentReview?: () => void;
  focused?: boolean;
  pinned?: boolean;
  onToggleFocus?: () => void;
  note?: CompareCandidateNote;
  onRatingChange?: (rating: number | null) => void;
  onNoteChange?: (note: string) => void;
}

function isActiveStatus(status: Task["status"]): boolean {
  return (
    status === "starting" ||
    status === "running" ||
    status === "awaitingApproval"
  );
}

function changeLetter(change: FileChangeKind): "A" | "M" | "D" | "R" {
  if (change === "added") return "A";
  if (change === "modified") return "M";
  if (change === "deleted") return "D";
  return "R";
}

function CompareColumnDiff({ task }: { task: Task }) {
  const t = useT();
  const [summaries, setSummaries] = useState<FileDiffSummary[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileDiff, setFileDiff] = useState<FileDiff | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const optionRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const diffViewerId = useId();

  const refreshKey = `${task.id}:${task.lastEventSeq}:${task.diffStats.files}:${task.diffStats.additions}:${task.diffStats.deletions}`;

  useEffect(() => {
    let cancelled = false;
    void refreshKey;
    setLoadingList(true);
    setListError(null);
    void api
      .diffTask(task.id)
      .then((items) => {
        if (cancelled) return;
        setSummaries(items);
        setLoadingList(false);
        setSelectedPath((prev) => {
          if (prev && items.some((item) => item.path === prev)) return prev;
          return items[0]?.path ?? null;
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setListError(error instanceof Error ? error.message : String(error));
        setSummaries([]);
        setLoadingList(false);
      });
    return () => {
      cancelled = true;
    };
  }, [task.id, refreshKey]);

  useEffect(() => {
    if (!selectedPath) {
      setFileDiff(null);
      return;
    }
    let cancelled = false;
    void refreshKey;
    setLoadingDiff(true);
    void api
      .diffFile(task.id, selectedPath, "task")
      .then((diff) => {
        if (cancelled) return;
        setFileDiff(diff);
        setLoadingDiff(false);
      })
      .catch(() => {
        if (cancelled) return;
        setFileDiff(null);
        setLoadingDiff(false);
      });
    return () => {
      cancelled = true;
    };
  }, [task.id, selectedPath, refreshKey]);

  if (loadingList) {
    return (
      <div className="compare-diff-viewer-wrap">
        <Skeleton />
      </div>
    );
  }

  if (listError) {
    return (
      <div className="compare-diff-empty">
        <FileWarning size={18} aria-hidden="true" />
        <span>{t("compare.column.diffError", { error: listError })}</span>
      </div>
    );
  }

  if (summaries.length === 0) {
    return (
      <div className="compare-diff-empty">
        <FileDiffIcon size={18} aria-hidden="true" />
        <span>{t("compare.column.noDiff")}</span>
      </div>
    );
  }

  function handleOptionKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    if (summaries.length === 0) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowDown") {
      nextIndex = (index + 1) % summaries.length;
    } else if (event.key === "ArrowUp") {
      nextIndex = (index - 1 + summaries.length) % summaries.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = summaries.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextItem = summaries[nextIndex];
    if (!nextItem) return;
    setSelectedPath(nextItem.path);
    optionRefs.current[nextItem.path]?.focus();
  }

  return (
    <div className="compare-diff-pane">
      <div
        className="compare-diff-files"
        role="listbox"
        aria-label={t("compare.column.diffFilesAria")}
        aria-controls={diffViewerId}
      >
        {summaries.map((item, index) => {
          const letter = changeLetter(item.change);
          const selected = item.path === selectedPath;
          return (
            <button
              key={item.path}
              ref={(node) => {
                optionRefs.current[item.path] = node;
              }}
              type="button"
              role="option"
              aria-selected={selected}
              tabIndex={
                selected || (selectedPath === null && index === 0) ? 0 : -1
              }
              data-selected={selected || undefined}
              className="compare-diff-file-btn"
              onClick={() => setSelectedPath(item.path)}
              onKeyDown={(event) => handleOptionKeyDown(event, index)}
            >
              <span className="compare-diff-letter" data-kind={letter}>
                {letter}
              </span>
              <span className="compare-diff-path" title={item.path}>
                {item.path}
              </span>
              <span className="compare-column-stats">
                <span className="compare-stat-add">+{item.additions}</span>
                <span className="compare-stat-del">−{item.deletions}</span>
              </span>
            </button>
          );
        })}
      </div>

      <div id={diffViewerId} className="compare-diff-viewer-wrap">
        {loadingDiff ? (
          <Skeleton />
        ) : !fileDiff ? (
          <div className="compare-diff-empty">
            {t("compare.column.selectFileHint")}
          </div>
        ) : fileDiff.binary ? (
          <div className="compare-diff-empty">
            <FileWarning size={18} aria-hidden="true" />
            <span>{t("compare.column.binaryDiff")}</span>
          </div>
        ) : (
          <DiffViewer
            old={fileDiff.oldText ?? ""}
            new={fileDiff.newText ?? ""}
            mode="unified"
            path={fileDiff.path}
          />
        )}
      </div>
    </div>
  );
}

/** One candidate column inside the side-by-side comparison workspace. */
export function CompareColumn({
  comparison,
  entry,
  task,
  tab,
  onTabChange,
  onAdoptClick,
  blindMode = false,
  candidateMetrics,
  repairing = false,
  onRequestRepair,
  onRequestIndependentReview,
  focused = false,
  pinned = false,
  onToggleFocus,
  note = { rating: null, note: "" },
  onRatingChange,
  onNoteChange,
}: CompareColumnProps) {
  const t = useT();
  const selectTask = useUiStore((state) => state.selectTask);
  const setView = useUiStore((state) => state.setView);
  const [stopping, setStopping] = useState(false);
  const idPrefix = useId();
  const chatTabRef = useRef<HTMLButtonElement>(null);
  const diffTabRef = useRef<HTMLButtonElement>(null);
  const chatTabId = `${idPrefix}-tab-chat`;
  const diffTabId = `${idPrefix}-tab-diff`;
  const panelId = `${idPrefix}-panel`;

  function handleTabKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    current: CompareColumnTab,
  ) {
    let next: CompareColumnTab | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      next = current === "chat" ? "diff" : "chat";
    } else if (event.key === "Home") {
      next = "chat";
    } else if (event.key === "End") {
      next = "diff";
    }
    if (!next) return;
    event.preventDefault();
    onTabChange(next);
    (next === "chat" ? chatTabRef.current : diffTabRef.current)?.focus();
  }

  const isWinner =
    comparison.status === "adopted" && comparison.winnerTaskId === entry.taskId;
  const isActive = task ? isActiveStatus(task.status) : false;
  const isGitTask = Boolean(
    task && !isScratchWorkspace(task.workspaceId) && comparison.useWorktree,
  );
  const canIndependentReview = Boolean(
    task &&
      !task.archived &&
      !isScratchWorkspace(task.workspaceId) &&
      onRequestIndependentReview,
  );
  const showFailedRepair = Boolean(
    comparison.status === "active" &&
      task &&
      !task.archived &&
      candidateMetrics?.checkStatus === "failed" &&
      onRequestRepair,
  );
  const diffCount = task?.diffStats.files ?? 0;
  const slotLetter = blindSlotLetter(entry.position);
  const displayLabel = getCandidateDisplayLabel(entry, blindMode, (letter) =>
    t("compare.blind.optionLabel", { letter }),
  );

  async function handleStop() {
    if (!task || stopping) return;
    setStopping(true);
    try {
      await api.taskCancel(task.id);
    } catch (error) {
      reportError(error);
    } finally {
      setStopping(false);
    }
  }

  return (
    <section
      className="compare-column"
      data-winner={isWinner || undefined}
      data-blind={blindMode || undefined}
      data-focused={focused || undefined}
      data-pinned={pinned || undefined}
      data-task-id={entry.taskId}
      aria-label={t("compare.column.aria", { label: displayLabel })}
    >
      <header className="compare-column-head">
        <div className="compare-column-title-row">
          <div className="compare-column-identity">
            {blindMode ? (
              <span className="compare-blind-dot" aria-hidden="true">
                {slotLetter}
              </span>
            ) : (
              task && <ProviderDot provider={task.provider} />
            )}
            <span className="compare-column-name" title={displayLabel}>
              {displayLabel}
            </span>
            {!blindMode && task?.model && (
              <span className="compare-column-model" title={task.model}>
                {task.model}
                {task.effort ? ` · ${effortLabels[task.effort]}` : ""}
              </span>
            )}
            {isWinner && (
              <span className="compare-winner-badge">
                <CheckCircle2 size={12} aria-hidden="true" />
                {t("compare.badge.adopted")}
              </span>
            )}
          </div>

          <div className="compare-column-actions">
            {onToggleFocus && (
              <Tooltip
                content={
                  focused
                    ? t("compare.column.unfocusTooltip")
                    : t("compare.column.focusTooltip")
                }
                side="bottom"
              >
                <IconButton
                  label={t(
                    focused
                      ? "compare.column.unfocusAria"
                      : "compare.column.focusAria",
                    { label: displayLabel },
                  )}
                  aria-pressed={focused}
                  onClick={onToggleFocus}
                >
                  {focused ? (
                    <Minimize2 size={13} aria-hidden="true" />
                  ) : (
                    <Maximize2 size={13} aria-hidden="true" />
                  )}
                </IconButton>
              </Tooltip>
            )}
            {task && isActive && (
              <Tooltip content={t("compare.column.stopTooltip")} side="bottom">
                <IconButton
                  label={t("compare.column.stopAria", { label: displayLabel })}
                  disabled={stopping}
                  onClick={() => void handleStop()}
                >
                  <Square size={13} aria-hidden="true" />
                </IconButton>
              </Tooltip>
            )}
            {canIndependentReview && onRequestIndependentReview && (
              <Tooltip content={t("compare.verify.reviewButton")} side="bottom">
                <IconButton
                  label={t("compare.verify.reviewAria", {
                    label: displayLabel,
                  })}
                  onClick={onRequestIndependentReview}
                >
                  <ShieldCheck size={13} aria-hidden="true" />
                </IconButton>
              </Tooltip>
            )}
            {task && (
              <Tooltip content={t("compare.column.openTooltip")} side="bottom">
                <IconButton
                  label={t("compare.column.openAria", { label: displayLabel })}
                  onClick={() => selectTask(task.id)}
                >
                  <ExternalLink size={13} aria-hidden="true" />
                </IconButton>
              </Tooltip>
            )}
            {task && isGitTask && (
              <Tooltip
                content={t("compare.column.reviewTooltip")}
                side="bottom"
              >
                <IconButton
                  label={t("compare.column.reviewAria", {
                    label: displayLabel,
                  })}
                  onClick={() => {
                    selectTask(task.id);
                    setView("review");
                  }}
                >
                  <Maximize2 size={13} aria-hidden="true" />
                </IconButton>
              </Tooltip>
            )}
          </div>
        </div>

        <div className="compare-column-meta-row">
          <div className="compare-column-status">
            {task ? (
              <>
                <StatusIcon status={task.status} unread={task.unread} />
                <span>{taskStatusLabels[task.status]}</span>
                {!blindMode && task.worktree && (
                  <span
                    className="compare-meta-chip compare-meta-chip--mono"
                    title={task.worktree.path}
                  >
                    <GitBranch size={11} aria-hidden="true" />
                    {task.worktree.branch}
                  </span>
                )}
                {candidateMetrics?.checkStatus === "passed" && (
                  <span
                    className="compare-verify-status-pill"
                    data-status="passed"
                  >
                    <CheckCircle2 size={11} aria-hidden="true" />
                    <span>{t("compare.verify.status.passed")}</span>
                  </span>
                )}
              </>
            ) : (
              <span>{t("compare.column.taskDeleted")}</span>
            )}
          </div>

          {task && (
            <div className="compare-column-stats">
              <span>
                {t("board.filesCount", { count: task.diffStats.files })}
              </span>
              <span className="compare-stat-add">
                +{task.diffStats.additions}
              </span>
              <span className="compare-stat-del">
                −{task.diffStats.deletions}
              </span>
            </div>
          )}
        </div>

        <div className="compare-column-rating">
          <fieldset
            className="compare-rating-stars"
            aria-label={t("compare.rating.groupAria", { label: displayLabel })}
          >
            {[1, 2, 3, 4, 5].map((stars) => (
              <button
                key={stars}
                type="button"
                className="compare-rating-star"
                data-active={
                  note.rating !== null && stars <= note.rating
                    ? "true"
                    : undefined
                }
                aria-label={t("compare.rating.starAria", {
                  label: displayLabel,
                  stars,
                })}
                aria-pressed={note.rating === stars}
                onClick={() =>
                  onRatingChange?.(note.rating === stars ? null : stars)
                }
              >
                <Star size={13} aria-hidden="true" />
              </button>
            ))}
          </fieldset>
          <Input
            className="compare-rating-note"
            aria-label={t("compare.rating.noteAria", { label: displayLabel })}
            placeholder={t("compare.rating.notePlaceholder")}
            maxLength={500}
            value={note.note}
            onChange={(event) => onNoteChange?.(event.target.value)}
          />
        </div>

        {showFailedRepair && onRequestRepair && (
          <div className="compare-column-repair-strip">
            <span className="compare-column-repair-label">
              <XCircle size={12} aria-hidden="true" />
              <span>
                {candidateMetrics?.checkSummary ??
                  t("compare.verify.columnFailedRepairHint")}
              </span>
            </span>
            <button
              type="button"
              className="compare-verify-action-btn compare-verify-action-btn--danger"
              aria-label={t("compare.verify.repairSingleAria", {
                label: displayLabel,
              })}
              disabled={repairing}
              onClick={onRequestRepair}
            >
              <Wrench size={11} aria-hidden="true" />
              <span>{t("compare.verify.repairSingle")}</span>
            </button>
          </div>
        )}
      </header>

      <div
        className="compare-column-tabs"
        role="tablist"
        aria-label={t("compare.column.tabsAria", { label: displayLabel })}
      >
        <button
          ref={chatTabRef}
          id={chatTabId}
          type="button"
          role="tab"
          aria-selected={tab === "chat"}
          aria-controls={panelId}
          tabIndex={tab === "chat" ? 0 : -1}
          className="compare-column-tab"
          onClick={() => onTabChange("chat")}
          onKeyDown={(event) => handleTabKeyDown(event, "chat")}
        >
          <MessageSquare size={12} aria-hidden="true" />
          <span>{t("compare.column.tabChat")}</span>
        </button>
        <button
          ref={diffTabRef}
          id={diffTabId}
          type="button"
          role="tab"
          aria-selected={tab === "diff"}
          aria-controls={panelId}
          tabIndex={tab === "diff" ? 0 : -1}
          className="compare-column-tab"
          onClick={() => onTabChange("diff")}
          onKeyDown={(event) => handleTabKeyDown(event, "diff")}
        >
          <FileDiffIcon size={12} aria-hidden="true" />
          <span>{t("compare.column.tabDiff", { count: diffCount })}</span>
        </button>
      </div>

      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={tab === "chat" ? chatTabId : diffTabId}
        className="compare-column-body"
      >
        {!task ? (
          <div className="compare-diff-empty">
            {t("compare.column.taskMissing")}
          </div>
        ) : tab === "chat" ? (
          <ConversationView taskId={task.id} compact />
        ) : (
          <CompareColumnDiff task={task} />
        )}
      </div>

      {comparison.status === "active" && task && (
        <footer className="compare-column-footer">
          <span className="compare-column-footer-hint">
            {isActive
              ? t("compare.column.runningHint")
              : task.worktree
                ? blindMode
                  ? t("compare.blind.columnMergeHint")
                  : t("compare.column.mergeHint", {
                      branch: task.worktree.branch,
                      base: task.worktree.baseBranch,
                    })
                : t("compare.column.textOnlyHint")}
          </span>
          <Tooltip
            content={
              isActive
                ? t("compare.column.adoptRunningTooltip")
                : t("compare.column.adoptTooltip")
            }
            side="top"
          >
            <Button
              variant="primary"
              disabled={isActive}
              onClick={onAdoptClick}
            >
              <CheckCircle2 size={14} aria-hidden="true" />
              <span>{t("compare.column.adoptButton")}</span>
            </Button>
          </Tooltip>
        </footer>
      )}
    </section>
  );
}
