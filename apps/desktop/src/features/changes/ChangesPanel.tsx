import type {
  FileChangeKind,
  FileDiff,
  FileDiffSummary,
  FileOpenTarget,
  GitDraftKind,
  Task,
} from "@braid/protocol-ts";
import {
  ArrowUpRight,
  FileWarning,
  FolderSearch,
  Info,
  Maximize2,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { reportError } from "../../app/actions";
import { CodeViewer, type DiffMode, DiffViewer } from "../../components/code";
import {
  Button,
  EmptyState,
  IconButton,
  ScrollArea,
  Select,
  Skeleton,
  toast,
} from "../../components/ui";
import { t, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTranscriptItems, useTurns } from "../../stores/transcript";
import { useSelectedTask, useUiStore } from "../../stores/ui";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { useProviderConfigsStore } from "../settings/provider-meta";
import { AiGitDraftDialog } from "./AiGitDraftDialog";
import { GitHubPrPanel } from "./GitHubPrPanel";
import {
  getReadyReviewProviders,
  IndependentReviewDialog,
} from "./IndependentReviewDialog";
import {
  FileCommentsList,
  InlineCommentBar,
  useInlineComments,
} from "./InlineCommentBar";
import { ProjectScriptsBar } from "./ProjectScriptsBar";
import { ReviewFeedbackBar } from "./ReviewFeedbackBar";
import { useNonGitTask } from "./useNonGitTask";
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
  if (change === "added")
    return { letter: "A", label: t("changes.kind.added") };
  if (change === "modified")
    return { letter: "M", label: t("changes.kind.modified") };
  if (change === "deleted")
    return { letter: "D", label: t("changes.kind.deleted") };
  return {
    letter: "R",
    label: t("changes.kind.renamed"),
    from: change.renamed.from,
  };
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

function classifyUnifiedLine(
  line: string,
): "add" | "del" | "hunk" | "meta" | "context" {
  if (line.startsWith("@@")) return "hunk";
  if (
    line.startsWith("+++") ||
    line.startsWith("---") ||
    line.startsWith("diff --git") ||
    line.startsWith("index ")
  ) {
    return "meta";
  }
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "context";
}

function UnifiedDiffPreview({ unified }: { unified: string }) {
  const tr = useT();
  const lines = useMemo(
    () => unified.replace(/\r\n/g, "\n").split("\n"),
    [unified],
  );
  return (
    <section
      className="changes-unified-preview"
      aria-label={tr("changes.unifiedPreviewAria")}
    >
      <pre className="changes-unified-pre">
        {lines.map((line, idx) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: static line sequence of a single diff snapshot
            key={idx}
            className="changes-unified-line"
            data-line-kind={classifyUnifiedLine(line)}
          >
            {line || " "}
          </div>
        ))}
      </pre>
    </section>
  );
}

function TaskChangesPanel({ task }: { task: Task }) {
  const tr = useT();
  const rightTab = useUiStore((s) => s.rightTab);
  const payload = useUiStore((s) => s.rightPanelPayload);
  const setView = useUiStore((s) => s.setView);
  const turns = useTurns(task.id);
  const transcriptItems = useTranscriptItems(task.id);
  const isNonGit = useNonGitTask(task);
  const workspace = useWorkspacesStore((s) =>
    s.workspaces.find((w) => w.id === task.workspaceId),
  );
  const fileChangedSignal = useMemo(() => {
    let count = 0;
    let maxSeq = 0;
    for (const item of transcriptItems) {
      if (item.kind === "file") {
        count += 1;
        if (item.seq > maxSeq) maxSeq = item.seq;
      }
    }
    return `${count}:${maxSeq}`;
  }, [transcriptItems]);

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
  const [gitRevision, setGitRevision] = useState(0);
  const [revertTarget, setRevertTarget] = useState<FileDiffSummary | null>(
    null,
  );
  const [reviewDialogOpen, setReviewDialogOpen] = useState(false);
  const [draftKind, setDraftKind] = useState<GitDraftKind | null>(null);
  const providers = useProvidersStore((s) => s.providers);
  const providerConfigs = useProviderConfigsStore((s) => s.configs);
  const sshHosts = useSshHostsStore((s) => s.hosts);
  const isScratch = isScratchWorkspace(task.workspaceId);
  const readyReviewProviders = useMemo(
    () =>
      getReadyReviewProviders(
        task,
        workspace,
        providers,
        providerConfigs,
        sshHosts,
      ),
    [task, workspace, providers, providerConfigs, sshHosts],
  );
  const inlineComments = useInlineComments(task.id, selectedPath);
  const { commentCounts, fileComments } = inlineComments;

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
    void fileChangedSignal;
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
  }, [task.id, scope, refreshTick, fileChangedSignal, payload?.path, rightTab]);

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
      { value: "task", label: tr("changes.scopeAll") },
      ...turns.map((turn, index) => ({
        value: turn.id,
        label: tr("changes.scopeTurn", { index: index + 1 }),
      })),
    ],
    [turns, tr],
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

  const revertBlocked = isNonGit || isTaskActiveForRevert(task.status);
  const revertDisabledTooltip = isNonGit
    ? tr("changes.nonGitRevertDisabled")
    : revertDisabledReason(task.status);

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

  const hasRawUnifiedOnly =
    fileDiff !== null &&
    !fileDiff.binary &&
    fileDiff.oldText === null &&
    fileDiff.newText === null &&
    fileDiff.unified.trim().length > 0;

  const hasReadOnlyNewTextOnly =
    isNonGit &&
    fileDiff !== null &&
    !fileDiff.binary &&
    fileDiff.oldText === null &&
    fileDiff.newText !== null &&
    fileDiff.unified.trim().length === 0;

  const hasNoDiffContent =
    isNonGit &&
    fileDiff !== null &&
    !fileDiff.binary &&
    fileDiff.oldText === null &&
    fileDiff.newText === null &&
    fileDiff.unified.trim().length === 0;

  const independentReviewBlockedReason = useMemo(() => {
    if (readyReviewProviders.length === 0) {
      return tr("changes.independentReview.noReviewerTooltip");
    }
    if (isNonGit && summaries.length === 0 && task.diffStats.files === 0) {
      return tr("changes.independentReview.noChangesTooltip");
    }
    return null;
  }, [
    readyReviewProviders.length,
    isNonGit,
    summaries.length,
    task.diffStats.files,
    tr,
  ]);

  return (
    <section className="changes-panel" aria-label={tr("changes.panelAria")}>
      <ReviewFeedbackBar task={task} />
      {workspace && !workspace.sshHostId && !isScratch && (
        <div className="changes-project" key={task.cwd}>
          <ProjectScriptsBar task={task} />
          {!isNonGit && <GitHubPrPanel key={gitRevision} task={task} />}
        </div>
      )}
      <fieldset
        className="changes-ai-draft-bar"
        aria-label={tr("changes.aiDraft.actionsAria")}
      >
        <Button
          className="changes-ai-draft-btn"
          onClick={() => setDraftKind("commit")}
        >
          <Sparkles size={12} aria-hidden="true" />
          {tr("changes.aiDraft.commitButton")}
        </Button>
        <Button
          className="changes-ai-draft-btn"
          onClick={() => setDraftKind("pr")}
        >
          <Sparkles size={12} aria-hidden="true" />
          {tr("changes.aiDraft.prButton")}
        </Button>
      </fieldset>
      <div className="changes-toolbar">
        <Select
          label={tr("changes.scopeAria")}
          value={activeScopeValue}
          options={scopeOptions}
          onValueChange={setScope}
        />
        <span className="changes-summary-counts">
          <span>{tr("changes.filesCount", { count: totals.files })}</span>
          <span className="diff-add">+{totals.additions}</span>
          <span className="diff-del">−{totals.deletions}</span>
        </span>
        {!isScratch && !task.archived && (
          <Button
            className="changes-independent-review-btn"
            disabled={independentReviewBlockedReason !== null}
            title={
              independentReviewBlockedReason ??
              tr("changes.independentReview.triggerTooltip")
            }
            onClick={() => setReviewDialogOpen(true)}
          >
            <ShieldCheck size={12} aria-hidden="true" />
            {tr("changes.independentReview.trigger")}
          </Button>
        )}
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
          {tr("changes.fullReview")}
        </Button>
      </div>

      {isNonGit && (
        <div className="changes-nongit-banner" role="note">
          <Info size={13} aria-hidden="true" />
          <span>{tr("changes.nonGitBanner")}</span>
        </div>
      )}

      {listLoading && summaries.length === 0 ? (
        <div
          className="changes-loading"
          role="status"
          aria-label={tr("changes.loadingList")}
        >
          <Skeleton />
          <Skeleton />
          <Skeleton />
        </div>
      ) : listError ? (
        <EmptyState title={tr("changes.loadFailed")}>
          <p>{listError}</p>
          <Button onClick={() => setRefreshTick((tick) => tick + 1)}>
            <RefreshCw size={12} aria-hidden="true" />
            {tr("common.retry")}
          </Button>
        </EmptyState>
      ) : summaries.length === 0 ? (
        <EmptyState title={tr("changes.empty")} />
      ) : (
        <>
          <ScrollArea className="changes-file-scroll">
            <ul
              className="changes-file-list"
              aria-label={tr("changes.fileListAria")}
            >
              {summaries.map((item) => {
                const kind = formatChangeKind(item.change);
                const isSelected =
                  selectedPath !== null &&
                  normalizePath(item.path) === normalizePath(selectedPath);
                const pathTitle = kind.from
                  ? `${kind.from} → ${item.path}`
                  : item.path;
                const commentCount =
                  commentCounts.get(normalizePath(item.path)) ?? 0;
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
                      {commentCount > 0 && (
                        <span
                          className="changes-comment-badge"
                          title={tr("changes.commentFileCountAria", {
                            count: commentCount,
                          })}
                        >
                          <MessageSquare size={10} aria-hidden="true" />
                          <span>{commentCount}</span>
                          <span className="sr-only">
                            {tr("changes.commentFileCountAria", {
                              count: commentCount,
                            })}
                          </span>
                        </span>
                      )}
                      <span className="changes-file-stats">
                        {item.binary ? (
                          <span>{tr("common.binary")}</span>
                        ) : (
                          <>
                            {item.additions > 0 && (
                              <span className="diff-add">
                                +{item.additions}
                              </span>
                            )}
                            {item.deletions > 0 && (
                              <span className="diff-del">
                                −{item.deletions}
                              </span>
                            )}
                          </>
                        )}
                      </span>
                    </button>
                    <div className="changes-file-hover">
                      <IconButton
                        label={tr("common.openInExplorer")}
                        onClick={() => openFile(item.path, "explorer")}
                      >
                        <FolderSearch size={13} aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={tr("common.openInEditor")}
                        onClick={() => openFile(item.path, "editor")}
                      >
                        <ArrowUpRight size={13} aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={
                          revertDisabledTooltip
                            ? tr("changes.revertFileDisabled", {
                                reason: revertDisabledTooltip,
                              })
                            : tr("changes.revertFile")
                        }
                        title={
                          revertDisabledTooltip ?? tr("changes.revertFile")
                        }
                        disabled={revertBlocked}
                        onClick={(event) => {
                          event.stopPropagation();
                          setRevertTarget(item);
                        }}
                      >
                        <RotateCcw size={13} aria-hidden="true" />
                      </IconButton>
                    </div>
                  </li>
                );
              })}
            </ul>
          </ScrollArea>

          <div className="changes-diff-pane">
            {selectedPath && (
              <div className="changes-diff-header">
                <code title={selectedPath}>{selectedPath}</code>
                {!hasRawUnifiedOnly &&
                  !hasReadOnlyNewTextOnly &&
                  !hasNoDiffContent && (
                    <fieldset
                      className="changes-mode-toggle"
                      aria-label={tr("changes.diffModeAria")}
                    >
                      <button
                        type="button"
                        aria-pressed={diffMode === "unified"}
                        onClick={() => handleDiffModeChange("unified")}
                      >
                        {tr("changes.modeUnified")}
                      </button>
                      <button
                        type="button"
                        aria-pressed={diffMode === "split"}
                        onClick={() => handleDiffModeChange("split")}
                      >
                        {tr("changes.modeSplit")}
                      </button>
                    </fieldset>
                  )}
              </div>
            )}
            <FileCommentsList
              comments={fileComments}
              editingId={inlineComments.editingComment?.id}
              onEdit={inlineComments.onStartEdit}
              onDelete={inlineComments.onDelete}
            />
            <InlineCommentBar
              draft={inlineComments.commentDraft}
              editing={inlineComments.editingComment}
              onSaveNew={inlineComments.onSaveNew}
              onSaveEdit={inlineComments.onSaveEdit}
              onCancel={inlineComments.onCancel}
            />
            <div className="changes-diff-body">
              {diffLoading ? (
                <div
                  className="changes-loading"
                  role="status"
                  aria-label={tr("changes.loadingDiff")}
                >
                  <Skeleton />
                  <Skeleton />
                </div>
              ) : diffError ? (
                <div className="changes-degraded">
                  <FileWarning size={20} aria-hidden="true" />
                  <span>{tr("changes.diffError", { error: diffError })}</span>
                </div>
              ) : fileDiff?.binary || selectedSummary?.binary ? (
                <div className="changes-degraded">
                  <FileWarning size={20} aria-hidden="true" />
                  <span>{tr("changes.binaryPreview")}</span>
                  <code>{selectedPath}</code>
                </div>
              ) : hasNoDiffContent ? (
                <div className="changes-degraded">
                  <FileWarning size={20} aria-hidden="true" />
                  <span>{tr("changes.noLineDiff")}</span>
                  {selectedPath && (
                    <Button onClick={() => openFile(selectedPath, "editor")}>
                      <ArrowUpRight size={13} aria-hidden="true" />
                      {tr("changes.viewInEditor")}
                    </Button>
                  )}
                </div>
              ) : hasRawUnifiedOnly && fileDiff ? (
                <UnifiedDiffPreview unified={fileDiff.unified} />
              ) : hasReadOnlyNewTextOnly && fileDiff ? (
                <>
                  <div className="changes-readonly-note">
                    {tr("changes.readOnlyNote")}
                  </div>
                  <CodeViewer
                    text={fileDiff.newText ?? ""}
                    path={fileDiff.path}
                    comments={fileComments}
                    onRequestComment={inlineComments.onRequestComment}
                    onSelectComment={inlineComments.onSelectComment}
                  />
                </>
              ) : showOversizedDegrade && fileDiff ? (
                <div className="changes-degraded">
                  <FileWarning size={20} aria-hidden="true" />
                  <span>
                    {tr("changes.oversizedDiff", {
                      lines: Math.max(
                        countLines(fileDiff.oldText),
                        countLines(fileDiff.newText),
                      ),
                    })}
                  </span>
                  <Button onClick={() => setForceLargeDiff(true)}>
                    {tr("changes.expandAnyway")}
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
        </>
      )}

      <WorktreeBar
        task={task}
        onAfterAction={() => {
          setRefreshTick((value) => value + 1);
          setGitRevision((value) => value + 1);
        }}
      />
      <RevertConfirmDialog
        task={task}
        target={revertTarget}
        scope={activeScopeValue}
        onClose={() => setRevertTarget(null)}
        onReverted={handleReverted}
      />
      {reviewDialogOpen && (
        <IndependentReviewDialog
          task={task}
          workspace={workspace}
          isNonGit={isNonGit}
          onClose={() => setReviewDialogOpen(false)}
        />
      )}
      {draftKind && (
        <AiGitDraftDialog
          task={task}
          kind={draftKind}
          onClose={() => setDraftKind(null)}
        />
      )}
    </section>
  );
}

/** Right-panel Changes tab: turn/task diff scope, file list, and CodeMirror diff viewer. */
export function ChangesPanel() {
  const tr = useT();
  const task = useSelectedTask();
  if (!task) {
    return (
      <div className="changes-panel">
        <EmptyState title={tr("common.noTaskSelected")} />
      </div>
    );
  }
  return <TaskChangesPanel key={task.id} task={task} />;
}
