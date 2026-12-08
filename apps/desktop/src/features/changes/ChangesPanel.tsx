import type {
  FileChangeKind,
  FileDiff,
  FileDiffSummary,
  FileOpenTarget,
  Task,
} from "@braid/protocol-ts";
import {
  ArrowUpRight,
  FileWarning,
  FolderSearch,
  Maximize2,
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
  Select,
  Skeleton,
  toast,
} from "../../components/ui";
import { api } from "../../lib/ipc";
import { useSettingsStore } from "../../stores/settings";
import { useTurns } from "../../stores/transcript";
import { useSelectedTask, useUiStore } from "../../stores/ui";
import "./changes.css";
import { RevertConfirmDialog } from "./review/RevertConfirmDialog";
import {
  isTaskActiveForRevert,
  pickNextPathAfterRevert,
  revertDisabledReason,
  setReviewEntryHint,
} from "./review/utils";
import { WorktreeBar } from "./WorktreeBar";

const OVERSIZED_CHARS = 1_500_000;
const OVERSIZED_LINES = 30_000;
const REFRESH_THROTTLE_MS = 1000;

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function formatChangeKind(change: FileChangeKind): {
  letter: "A" | "M" | "D" | "R";
  label: string;
  from?: string;
} {
  if (change === "added") return { letter: "A", label: "新增" };
  if (change === "modified") return { letter: "M", label: "修改" };
  if (change === "deleted") return { letter: "D", label: "删除" };
  return { letter: "R", label: "重命名", from: change.renamed.from };
}

function countLines(text: string | null): number {
  if (!text) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function isOversizedDiff(diff: FileDiff): boolean {
  const totalChars = (diff.oldText?.length ?? 0) + (diff.newText?.length ?? 0);
  if (totalChars > OVERSIZED_CHARS) return true;
  const maxLines = Math.max(countLines(diff.oldText), countLines(diff.newText));
  return maxLines > OVERSIZED_LINES;
}

function errorMessage(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) {
    return String(err.message);
  }
  return String(err);
}

function TaskChangesPanel({ task }: { task: Task }) {
  const rightTab = useUiStore((s) => s.rightTab);
  const payload = useUiStore((s) => s.rightPanelPayload);
  const setView = useUiStore((s) => s.setView);
  const turns = useTurns(task.id);

  const defaultDiffMode = useSettingsStore((s) => s.settings.defaultDiffMode);

  const [scope, setScope] = useState<string>("task");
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
  const [summaries, setSummaries] = useState<FileDiffSummary[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);

  const [fileDiff, setFileDiff] = useState<FileDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [forceLargeDiff, setForceLargeDiff] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [revertTarget, setRevertTarget] = useState<FileDiffSummary | null>(
    null,
  );

  // Apply openRightPanel("changes", { path, turnId }) payloads.
  useEffect(() => {
    if (rightTab !== "changes" || !payload) return;
    if (payload.turnId) {
      setScope(payload.turnId);
    }
    if (payload.path) {
      const target = normalizePath(payload.path);
      const match = summaries.find(
        (item) => normalizePath(item.path) === target,
      );
      setSelectedPath(match ? match.path : payload.path);
    }
  }, [rightTab, payload, summaries]);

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

  // Load diff summary list for the active scope.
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
        setSummaries(items);
        setListLoading(false);
        setSelectedPath((prev) => {
          if (payload?.path && rightTab === "changes") {
            const target = normalizePath(payload.path);
            const fromPayload = items.find(
              (item) => normalizePath(item.path) === target,
            );
            if (fromPayload) return fromPayload.path;
          }
          if (
            prev &&
            items.some(
              (item) => normalizePath(item.path) === normalizePath(prev),
            )
          ) {
            return prev;
          }
          return items[0]?.path ?? null;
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
  }, [task.id, scope, refreshTick, payload?.path, rightTab]);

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

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const item of summaries) {
      additions += item.additions;
      deletions += item.deletions;
    }
    return { files: summaries.length, additions, deletions };
  }, [summaries]);

  const scopeOptions = useMemo(
    () => [
      { value: "task", label: "整个任务" },
      ...turns.map((turn, index) => ({
        value: turn.id,
        label: `第 ${index + 1} 轮`,
      })),
    ],
    [turns],
  );

  const activeScopeValue = scopeOptions.some((opt) => opt.value === scope)
    ? scope
    : "task";

  const selectedSummary = useMemo(
    () =>
      summaries.find(
        (item) =>
          selectedPath !== null &&
          normalizePath(item.path) === normalizePath(selectedPath),
      ) ?? null,
    [summaries, selectedPath],
  );

  const openFile = useCallback(
    (path: string, target: FileOpenTarget) => {
      void api
        .taskOpenFile(task.id, path, target)
        .catch((err) => toast(errorMessage(err), "error"));
    },
    [task.id],
  );

  const revertBlocked = isTaskActiveForRevert(task.status);
  const revertDisabledTooltip = revertDisabledReason(task.status);

  const handleReverted = useCallback(
    (revertedPath: string) => {
      const nextPath = pickNextPathAfterRevert(
        summaries.map((item) => item.path),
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
    [summaries, selectedPath, scope],
  );

  const showOversizedDegrade =
    fileDiff !== null &&
    !fileDiff.binary &&
    isOversizedDiff(fileDiff) &&
    !forceLargeDiff;

  return (
    <section className="changes-panel" aria-label="文件改动">
      <div className="changes-toolbar">
        <Select
          label="改动范围"
          value={activeScopeValue}
          options={scopeOptions}
          onValueChange={setScope}
        />
        <span className="changes-summary-counts">
          <span>{totals.files} 个文件</span>
          <span className="diff-add">+{totals.additions}</span>
          <span className="diff-del">−{totals.deletions}</span>
        </span>
        <Button
          className="changes-review-btn"
          onClick={() => {
            setReviewEntryHint({
              taskId: task.id,
              scope: activeScopeValue,
              path: selectedPath,
            });
            setView("review");
          }}
        >
          <Maximize2 size={12} aria-hidden="true" />
          全屏审阅
        </Button>
      </div>

      {listLoading && summaries.length === 0 ? (
        <div
          className="changes-loading"
          role="status"
          aria-label="加载改动列表"
        >
          <Skeleton />
          <Skeleton />
          <Skeleton />
        </div>
      ) : listError ? (
        <EmptyState title="加载改动失败">
          <p>{listError}</p>
          <Button onClick={() => setRefreshTick((tick) => tick + 1)}>
            <RefreshCw size={12} aria-hidden="true" />
            重试
          </Button>
        </EmptyState>
      ) : summaries.length === 0 ? (
        <EmptyState title="暂无文件改动" />
      ) : (
        <>
          <ul className="changes-file-list" aria-label="改动文件列表">
            {summaries.map((item) => {
              const kind = formatChangeKind(item.change);
              const isSelected =
                selectedPath !== null &&
                normalizePath(item.path) === normalizePath(selectedPath);
              const pathTitle = kind.from
                ? `${kind.from} → ${item.path}`
                : item.path;
              return (
                <li
                  key={item.path}
                  className="changes-file-row"
                  data-selected={isSelected}
                >
                  <button
                    type="button"
                    className="changes-file-select"
                    aria-current={isSelected ? "true" : undefined}
                    title={pathTitle}
                    onClick={() => setSelectedPath(item.path)}
                  >
                    <span
                      className="changes-kind"
                      data-kind={kind.letter}
                      aria-hidden="true"
                    >
                      {kind.letter}
                    </span>
                    <span className="sr-only">{kind.label}</span>
                    <span className="changes-file-path">{item.path}</span>
                    <span className="changes-file-stats">
                      {item.binary ? (
                        <span>二进制</span>
                      ) : (
                        <>
                          {item.additions > 0 && (
                            <span className="diff-add">+{item.additions}</span>
                          )}
                          {item.deletions > 0 && (
                            <span className="diff-del">−{item.deletions}</span>
                          )}
                        </>
                      )}
                    </span>
                  </button>
                  <div className="changes-file-hover">
                    <IconButton
                      label="在资源管理器中打开"
                      onClick={() => openFile(item.path, "explorer")}
                    >
                      <FolderSearch size={13} />
                    </IconButton>
                    <IconButton
                      label="在编辑器打开"
                      onClick={() => openFile(item.path, "editor")}
                    >
                      <ArrowUpRight size={13} />
                    </IconButton>
                    <IconButton
                      label={
                        revertDisabledTooltip
                          ? `回滚此文件（${revertDisabledTooltip}）`
                          : "回滚此文件"
                      }
                      title={revertDisabledTooltip ?? "回滚此文件"}
                      disabled={revertBlocked}
                      onClick={(event) => {
                        event.stopPropagation();
                        setRevertTarget(item);
                      }}
                    >
                      <RotateCcw size={13} />
                    </IconButton>
                  </div>
                </li>
              );
            })}
          </ul>

          <div className="changes-diff-pane">
            {selectedPath && (
              <div className="changes-diff-header">
                <code title={selectedPath}>{selectedPath}</code>
                <fieldset
                  className="changes-mode-toggle"
                  aria-label="Diff 视图模式"
                >
                  <button
                    type="button"
                    aria-pressed={diffMode === "unified"}
                    onClick={() => handleDiffModeChange("unified")}
                  >
                    统一
                  </button>
                  <button
                    type="button"
                    aria-pressed={diffMode === "split"}
                    onClick={() => handleDiffModeChange("split")}
                  >
                    并排
                  </button>
                </fieldset>
              </div>
            )}
            <div className="changes-diff-body">
              {diffLoading ? (
                <div
                  className="changes-loading"
                  role="status"
                  aria-label="加载差异"
                >
                  <Skeleton />
                  <Skeleton />
                </div>
              ) : diffError ? (
                <div className="changes-degraded">
                  <FileWarning size={20} aria-hidden="true" />
                  <span>无法加载差异：{diffError}</span>
                </div>
              ) : fileDiff?.binary || selectedSummary?.binary ? (
                <div className="changes-degraded">
                  <FileWarning size={20} aria-hidden="true" />
                  <span>二进制文件，暂不支持文本 Diff 预览</span>
                  <code>{selectedPath}</code>
                </div>
              ) : showOversizedDegrade && fileDiff ? (
                <div className="changes-degraded">
                  <FileWarning size={20} aria-hidden="true" />
                  <span>
                    文件差异较大（共{" "}
                    {Math.max(
                      countLines(fileDiff.oldText),
                      countLines(fileDiff.newText),
                    )}{" "}
                    行），已自动折叠以免卡顿
                  </span>
                  <Button onClick={() => setForceLargeDiff(true)}>
                    仍然展开预览
                  </Button>
                </div>
              ) : fileDiff ? (
                <DiffViewer
                  old={fileDiff.oldText ?? ""}
                  new={fileDiff.newText ?? ""}
                  mode={diffMode}
                  path={fileDiff.path}
                />
              ) : null}
            </div>
          </div>
        </>
      )}

      <WorktreeBar
        task={task}
        onAfterAction={() => setRefreshTick((value) => value + 1)}
      />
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

/** Right-panel Changes tab: turn/task diff scope, file list, and CodeMirror diff viewer. */
export function ChangesPanel() {
  const task = useSelectedTask();
  if (!task) {
    return (
      <div className="changes-panel">
        <EmptyState title="未选择任务" />
      </div>
    );
  }
  return <TaskChangesPanel key={task.id} task={task} />;
}
