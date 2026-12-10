import type {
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
  Square,
} from "lucide-react";
import { useEffect, useState } from "react";
import { reportError } from "../../app/actions";
import { DiffViewer } from "../../components/code";
import {
  Button,
  IconButton,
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
import "./compare.css";

export type CompareColumnTab = "chat" | "diff";

export interface CompareColumnProps {
  comparison: Comparison;
  entry: ComparisonEntry;
  task: Task | undefined;
  tab: CompareColumnTab;
  onTabChange: (tab: CompareColumnTab) => void;
  onAdoptClick: () => void;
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

  return (
    <div className="compare-diff-pane">
      <div
        className="compare-diff-files"
        role="listbox"
        aria-label={t("compare.column.diffFilesAria")}
      >
        {summaries.map((item) => {
          const letter = changeLetter(item.change);
          const selected = item.path === selectedPath;
          return (
            <button
              key={item.path}
              type="button"
              role="option"
              aria-selected={selected}
              data-selected={selected || undefined}
              className="compare-diff-file-btn"
              onClick={() => setSelectedPath(item.path)}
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

      <div className="compare-diff-viewer-wrap">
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
}: CompareColumnProps) {
  const t = useT();
  const selectTask = useUiStore((state) => state.selectTask);
  const setView = useUiStore((state) => state.setView);
  const [stopping, setStopping] = useState(false);

  const isWinner =
    comparison.status === "adopted" && comparison.winnerTaskId === entry.taskId;
  const isActive = task ? isActiveStatus(task.status) : false;
  const isGitTask = Boolean(
    task && !isScratchWorkspace(task.workspaceId) && comparison.useWorktree,
  );
  const diffCount = task?.diffStats.files ?? 0;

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
      data-task-id={entry.taskId}
      aria-label={t("compare.column.aria", { label: entry.label })}
    >
      <header className="compare-column-head">
        <div className="compare-column-title-row">
          <div className="compare-column-identity">
            {task && <ProviderDot provider={task.provider} />}
            <span className="compare-column-name" title={entry.label}>
              {entry.label}
            </span>
            {task?.model && (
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
            {task && isActive && (
              <Tooltip content={t("compare.column.stopTooltip")} side="bottom">
                <IconButton
                  label={t("compare.column.stopAria", { label: entry.label })}
                  disabled={stopping}
                  onClick={() => void handleStop()}
                >
                  <Square size={13} aria-hidden="true" />
                </IconButton>
              </Tooltip>
            )}
            {task && (
              <Tooltip content={t("compare.column.openTooltip")} side="bottom">
                <IconButton
                  label={t("compare.column.openAria", { label: entry.label })}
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
                  label={t("compare.column.reviewAria", { label: entry.label })}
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
                {task.worktree && (
                  <span
                    className="compare-meta-chip compare-meta-chip--mono"
                    title={task.worktree.path}
                  >
                    <GitBranch size={11} aria-hidden="true" />
                    {task.worktree.branch}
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
      </header>

      <div
        className="compare-column-tabs"
        role="tablist"
        aria-label={t("compare.column.tabsAria", { label: entry.label })}
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "chat"}
          className="compare-column-tab"
          onClick={() => onTabChange("chat")}
        >
          <MessageSquare size={12} aria-hidden="true" />
          <span>{t("compare.column.tabChat")}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "diff"}
          className="compare-column-tab"
          onClick={() => onTabChange("diff")}
        >
          <FileDiffIcon size={12} aria-hidden="true" />
          <span>{t("compare.column.tabDiff", { count: diffCount })}</span>
        </button>
      </div>

      <div className="compare-column-body">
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
                ? t("compare.column.mergeHint", {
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
