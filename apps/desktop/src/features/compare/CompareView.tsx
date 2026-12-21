import type {
  CompareCandidateMetrics,
  CompareVerificationReport,
  ComparisonEntry,
  Task,
} from "@braid/protocol-ts";
import {
  Columns2,
  Eye,
  EyeOff,
  FileDiff,
  Folder,
  GitBranch,
  MessageSquare,
  SendHorizontal,
  Trash2,
} from "lucide-react";
import { type CSSProperties, useEffect, useMemo, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  DialogFooter,
  toast,
  WorkspaceHeader,
} from "../../components/ui";
import { useI18n } from "../../i18n";
import { api } from "../../lib/ipc";
import { useCompareStore } from "../../stores/compare";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { AdoptWinnerDialog } from "./AdoptWinnerDialog";
import { CompareColumn, type CompareColumnTab } from "./CompareColumn";
import { CompareLauncher } from "./CompareLauncher";
import { comparisonBadgeState } from "./CompareSidebar";
import {
  CompareIndependentReviewDialog,
  CompareVerifyMatrix,
} from "./CompareVerifyMatrix";
import {
  buildFailureRepairPrompt,
  getCandidateDisplayLabel,
  getRepairableFailedCandidates,
} from "./compare-verify-utils";
import "./compare.css";

/** Main multi-agent side-by-side comparison workspace (or launcher when none selected). */
export function CompareView() {
  const { locale, t } = useI18n();
  const comparisons = useCompareStore((state) => state.comparisons);
  const discardComparison = useCompareStore((state) => state.discard);
  const selectedComparisonId = useUiStore(
    (state) => state.selectedComparisonId,
  );
  const tasks = useTasksStore((state) => state.tasks);
  const workspaces = useWorkspacesStore((state) => state.workspaces);

  const comparison = useMemo(
    () =>
      selectedComparisonId
        ? (comparisons.find((item) => item.id === selectedComparisonId) ?? null)
        : null,
    [comparisons, selectedComparisonId],
  );

  const tasksById = useMemo(
    () => new Map(tasks.map((task) => [task.id, task])),
    [tasks],
  );

  const [columnTabs, setColumnTabs] = useState<
    Record<string, CompareColumnTab>
  >({});
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [adoptTarget, setAdoptTarget] = useState<ComparisonEntry | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [archiveOnDiscard, setArchiveOnDiscard] = useState(true);
  const [discarding, setDiscarding] = useState(false);
  const [followUpText, setFollowUpText] = useState("");
  const [sendingFollowUp, setSendingFollowUp] = useState(false);
  const [blindMode, setBlindMode] = useState(false);
  const [verifyReport, setVerifyReport] =
    useState<CompareVerificationReport | null>(null);
  const [loadingReport, setLoadingReport] = useState(false);
  const [runningVerify, setRunningVerify] = useState(false);
  const [repairingTaskIds, setRepairingTaskIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [reviewTarget, setReviewTarget] = useState<{
    task: Task;
    displayLabel: string;
  } | null>(null);
  const [recentReviewTask, setRecentReviewTask] = useState<Task | null>(null);

  // Reset per-comparison transient UI state when switching comparisons.
  const activeComparisonId = comparison?.id ?? null;
  const activeComparisonStatus = comparison?.status ?? null;
  useEffect(() => {
    void activeComparisonId;
    setBlindMode(false);
    setVerifyReport(null);
    setReviewTarget(null);
    setRecentReviewTask(null);
  }, [activeComparisonId]);

  // Automatically reveal identities once a winner has been adopted.
  useEffect(() => {
    if (activeComparisonStatus === "adopted") {
      setBlindMode(false);
    }
  }, [activeComparisonStatus]);

  // Fingerprint of candidate task runtime metrics so the read-only summary refreshes when turns complete.
  const candidateMetricsKey = useMemo(() => {
    if (!comparison) return "";
    return comparison.entries
      .map((entry) => {
        const task = tasksById.get(entry.taskId);
        return task
          ? `${task.id}:${task.status}:${task.archived ? 1 : 0}:${task.lastEventSeq}:${task.diffStats.files}:${task.diffStats.additions}:${task.diffStats.deletions}`
          : `${entry.taskId}:missing`;
      })
      .join("|");
  }, [comparison, tasksById]);

  useEffect(() => {
    if (!activeComparisonId) return;
    let cancelled = false;
    void candidateMetricsKey;
    setLoadingReport(true);
    void api
      .compareVerificationSummary(activeComparisonId)
      .then((nextReport) => {
        if (cancelled) return;
        setVerifyReport(nextReport);
        setLoadingReport(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadingReport(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeComparisonId, candidateMetricsKey]);

  const metricsByTaskId = useMemo(
    () =>
      new Map(
        (verifyReport?.candidates ?? []).map((item) => [item.taskId, item]),
      ),
    [verifyReport],
  );

  if (!comparison) {
    return <CompareLauncher />;
  }

  const workspace = workspaces.find((ws) => ws.id === comparison.workspaceId);
  const workspaceName = isScratchWorkspace(comparison.workspaceId)
    ? t("compare.view.textOnly")
    : (workspace?.name ?? comparison.workspaceId);
  const badge = comparisonBadgeState(comparison, tasksById);

  const getColumnTab = (taskId: string): CompareColumnTab =>
    columnTabs[taskId] ?? "chat";

  const allChat = comparison.entries.every(
    (entry) => getColumnTab(entry.taskId) === "chat",
  );
  const allDiff = comparison.entries.every(
    (entry) => getColumnTab(entry.taskId) === "diff",
  );

  function setAllColumnTabs(next: CompareColumnTab) {
    if (!comparison) return;
    setColumnTabs((prev) => {
      const updated = { ...prev };
      for (const entry of comparison.entries) {
        updated[entry.taskId] = next;
      }
      return updated;
    });
  }

  const activeTargets: Task[] = comparison.entries
    .map((entry) => tasksById.get(entry.taskId))
    .filter((task): task is Task => Boolean(task && !task.archived));

  async function handleFollowUpSend() {
    if (!comparison || sendingFollowUp) return;
    const text = followUpText.trim();
    if (!text) return;
    if (activeTargets.length === 0) {
      toast(t("compare.view.noFollowUpTargets"), "info");
      return;
    }
    setSendingFollowUp(true);
    try {
      const results = await Promise.allSettled(
        activeTargets.map((task) =>
          api.taskPrompt(task.id, [{ text: { text } }]),
        ),
      );
      const succeeded = results.filter((r) => r.status === "fulfilled").length;
      const failed = results.length - succeeded;
      if (succeeded > 0) {
        setFollowUpText("");
      }
      if (failed === 0) {
        toast(t("compare.view.followUpAllSent", { count: succeeded }));
      } else if (succeeded > 0) {
        toast(
          t("compare.view.followUpPartial", { ok: succeeded, failed }),
          "info",
        );
      } else {
        toast(t("compare.view.followUpAllFailed"), "error");
      }
    } finally {
      setSendingFollowUp(false);
    }
  }

  async function handleConfirmDiscard() {
    if (!comparison || discarding) return;
    setDiscarding(true);
    try {
      const result = await discardComparison({
        comparisonId: comparison.id,
        archiveTasks: archiveOnDiscard,
      });
      toast(t("compare.view.discardedAllToast"));
      if (result.warnings.length > 0) {
        toast(
          t("compare.view.cleanupWarnings", {
            warnings: result.warnings.join(locale === "zh-CN" ? "；" : "; "),
          }),
          "info",
        );
      }
      setDiscardOpen(false);
    } catch (error) {
      reportError(error);
    } finally {
      setDiscarding(false);
    }
  }

  function buildRepairPrompt(candidate: CompareCandidateMetrics): string {
    return buildFailureRepairPrompt(candidate, {
      intro: t("compare.verify.repairPromptIntro"),
      commandLabel: t("compare.verify.repairPromptCommand"),
      exitCodeLabel: t("compare.verify.repairPromptExitCode"),
      summaryLabel: t("compare.verify.repairPromptSummary"),
      logLabel: t("compare.verify.repairPromptLog"),
      footer: t("compare.verify.repairPromptFooter"),
    });
  }

  async function handleRunVerification(candidateTaskIds?: string[]) {
    if (!comparison || runningVerify) return;
    setRunningVerify(true);
    try {
      const next = await api.compareRunVerification(
        comparison.id,
        candidateTaskIds && candidateTaskIds.length > 0
          ? candidateTaskIds
          : null,
      );
      setVerifyReport(next);
      const passed = next.candidates.filter(
        (item) => item.checkStatus === "passed",
      ).length;
      const failed = next.candidates.filter(
        (item) => item.checkStatus === "failed",
      ).length;
      toast(t("compare.verify.runCompletedToast", { passed, failed }), "info");
    } catch (error) {
      reportError(error);
    } finally {
      setRunningVerify(false);
    }
  }

  async function handleRequestRepairAllFailed() {
    if (!comparison || !verifyReport || repairingTaskIds.size > 0) return;
    const targets = getRepairableFailedCandidates(
      verifyReport.candidates,
      tasksById,
    );
    if (targets.length === 0) {
      toast(t("compare.verify.repairNoTargets"), "info");
      return;
    }
    setRepairingTaskIds(new Set(targets.map((item) => item.taskId)));
    try {
      const results = await Promise.allSettled(
        targets.map((candidate) =>
          api.taskPrompt(candidate.taskId, [
            { text: { text: buildRepairPrompt(candidate) } },
          ]),
        ),
      );
      const ok = results.filter((r) => r.status === "fulfilled").length;
      const failed = results.length - ok;
      if (failed === 0) {
        toast(t("compare.verify.repairSentAll", { count: ok }));
      } else if (ok > 0) {
        toast(t("compare.verify.repairPartial", { ok, failed }), "info");
      } else {
        toast(t("compare.verify.repairAllFailed"), "error");
      }
    } finally {
      setRepairingTaskIds(new Set());
    }
  }

  async function handleRequestRepairSingle(candidate: CompareCandidateMetrics) {
    if (!comparison || repairingTaskIds.has(candidate.taskId)) return;
    const task = tasksById.get(candidate.taskId);
    if (!task || task.archived || candidate.checkStatus !== "failed") {
      toast(t("compare.verify.repairNoTargets"), "info");
      return;
    }
    const displayLabel = getCandidateDisplayLabel(
      candidate,
      blindMode,
      (letter) => t("compare.blind.optionLabel", { letter }),
    );
    setRepairingTaskIds((prev) => new Set(prev).add(candidate.taskId));
    try {
      await api.taskPrompt(candidate.taskId, [
        { text: { text: buildRepairPrompt(candidate) } },
      ]);
      toast(t("compare.verify.repairSentSingle", { label: displayLabel }));
    } catch (error) {
      reportError(error);
    } finally {
      setRepairingTaskIds((prev) => {
        const next = new Set(prev);
        next.delete(candidate.taskId);
        return next;
      });
    }
  }

  function handleToggleBlindMode() {
    setBlindMode((prev) => {
      const next = !prev;
      if (!next) {
        toast(t("compare.blind.revealedToast"), "info");
      }
      return next;
    });
  }

  const winnerTask = adoptTarget
    ? tasksById.get(adoptTarget.taskId)
    : undefined;
  const gridStyle = {
    "--compare-cols": Math.max(1, comparison.entries.length),
  } as CSSProperties;

  return (
    <div className="compare-workspace" data-comparison-id={comparison.id}>
      <WorkspaceHeader
        className="compare-header"
        icon={<Columns2 size={16} aria-hidden="true" />}
        title={comparison.title}
        meta={
          <>
            <span className="compare-status-badge" data-state={badge.state}>
              {badge.label}
            </span>
            <span className="compare-meta-chip">
              <Folder size={12} aria-hidden="true" />
              {workspaceName}
            </span>
            {comparison.useWorktree && comparison.baseBranch && (
              <span className="compare-meta-chip compare-meta-chip--mono">
                <GitBranch size={12} aria-hidden="true" />
                {comparison.baseBranch}
              </span>
            )}
          </>
        }
        actions={
          <>
            {comparison.status === "active" && (
              <Button
                variant="ghost"
                className="compare-blind-toggle"
                aria-pressed={blindMode}
                aria-label={t("compare.blind.toggleAria")}
                data-active={blindMode || undefined}
                onClick={handleToggleBlindMode}
              >
                {blindMode ? (
                  <Eye size={13} aria-hidden="true" />
                ) : (
                  <EyeOff size={13} aria-hidden="true" />
                )}
                <span>
                  {blindMode
                    ? t("compare.blind.toggleOff")
                    : t("compare.blind.toggleOn")}
                </span>
              </Button>
            )}

            <fieldset
              className="compare-segmented"
              aria-label={t("compare.view.globalSwitchAria")}
            >
              <button
                type="button"
                className="compare-segmented-btn"
                data-active={allChat || undefined}
                onClick={() => setAllColumnTabs("chat")}
              >
                <MessageSquare size={12} aria-hidden="true" />
                <span>{t("compare.view.allChat")}</span>
              </button>
              <button
                type="button"
                className="compare-segmented-btn"
                data-active={allDiff || undefined}
                onClick={() => setAllColumnTabs("diff")}
              >
                <FileDiff size={12} aria-hidden="true" />
                <span>{t("compare.view.allDiff")}</span>
              </button>
            </fieldset>

            {comparison.status === "active" && (
              <Button
                variant="ghost"
                onClick={() => {
                  setArchiveOnDiscard(true);
                  setDiscardOpen(true);
                }}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>{t("compare.view.discardAll")}</span>
              </Button>
            )}
          </>
        }
        subbar={
          <>
            <div className="compare-prompt-bar">
              <div
                className="compare-prompt-text"
                data-expanded={promptExpanded || undefined}
              >
                {comparison.promptPreview}
              </div>
              {comparison.promptPreview.length > 72 && (
                <button
                  type="button"
                  className="compare-prompt-toggle"
                  onClick={() => setPromptExpanded((prev) => !prev)}
                >
                  {promptExpanded
                    ? t("common.collapse")
                    : t("compare.view.expandPrompt")}
                </button>
              )}
            </div>
            {blindMode && (
              <div className="compare-blind-banner" role="status">
                <EyeOff size={13} aria-hidden="true" />
                <span>{t("compare.blind.activeNotice")}</span>
              </div>
            )}
          </>
        }
      />

      <CompareVerifyMatrix
        comparison={comparison}
        workspace={workspace}
        tasksById={tasksById}
        report={verifyReport}
        loading={loadingReport}
        running={runningVerify}
        blindMode={blindMode}
        repairingTaskIds={repairingTaskIds}
        recentReviewTask={recentReviewTask}
        onDismissRecentReview={() => setRecentReviewTask(null)}
        onRunVerification={(ids) => void handleRunVerification(ids)}
        onRequestRepairAllFailed={() => void handleRequestRepairAllFailed()}
        onRequestRepairSingle={(candidate) =>
          void handleRequestRepairSingle(candidate)
        }
        onStartIndependentReview={(task, displayLabel) =>
          setReviewTarget({ task, displayLabel })
        }
      />

      <div className="compare-columns-scroll">
        <div
          className="compare-columns-grid"
          style={gridStyle}
          data-columns={comparison.entries.length}
        >
          {comparison.entries.map((entry) => {
            const task = tasksById.get(entry.taskId);
            const candidateMetrics = metricsByTaskId.get(entry.taskId);
            const displayLabel = getCandidateDisplayLabel(
              entry,
              blindMode,
              (letter) => t("compare.blind.optionLabel", { letter }),
            );
            return (
              <CompareColumn
                key={entry.taskId}
                comparison={comparison}
                entry={entry}
                task={task}
                tab={getColumnTab(entry.taskId)}
                blindMode={blindMode}
                candidateMetrics={candidateMetrics}
                repairing={repairingTaskIds.has(entry.taskId)}
                onTabChange={(next) =>
                  setColumnTabs((prev) => ({ ...prev, [entry.taskId]: next }))
                }
                onAdoptClick={() => setAdoptTarget(entry)}
                onRequestRepair={
                  candidateMetrics
                    ? () => void handleRequestRepairSingle(candidateMetrics)
                    : undefined
                }
                onRequestIndependentReview={
                  task
                    ? () => setReviewTarget({ task, displayLabel })
                    : undefined
                }
              />
            );
          })}
        </div>
      </div>

      {comparison.status === "active" && (
        <form
          className="compare-followup"
          onSubmit={(event) => {
            event.preventDefault();
            void handleFollowUpSend();
          }}
        >
          <div className="compare-followup-box">
            <textarea
              className="compare-followup-input"
              aria-label={t("compare.view.followUpAria")}
              rows={1}
              placeholder={t("compare.view.followUpPlaceholder", {
                count: activeTargets.length,
              })}
              value={followUpText}
              disabled={sendingFollowUp}
              onChange={(event) => setFollowUpText(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  void handleFollowUpSend();
                }
              }}
            />
            <Button
              type="submit"
              variant="primary"
              disabled={
                sendingFollowUp ||
                followUpText.trim().length === 0 ||
                activeTargets.length === 0
              }
            >
              <SendHorizontal size={14} aria-hidden="true" />
              <span>
                {sendingFollowUp
                  ? t("compare.view.followUpSending")
                  : t("compare.view.followUpSend")}
              </span>
            </Button>
          </div>
        </form>
      )}

      <AdoptWinnerDialog
        open={adoptTarget !== null}
        onOpenChange={(open) => {
          if (!open) setAdoptTarget(null);
        }}
        comparison={comparison}
        winnerEntry={adoptTarget}
        winnerTask={winnerTask}
      />

      <CompareIndependentReviewDialog
        open={reviewTarget !== null}
        onOpenChange={(open) => {
          if (!open) setReviewTarget(null);
        }}
        targetTask={reviewTarget?.task ?? null}
        targetDisplayLabel={reviewTarget?.displayLabel ?? ""}
        workspace={workspace}
        blindMode={blindMode}
        onReviewCreated={(reviewTask) => setRecentReviewTask(reviewTask)}
      />

      <Dialog.Root
        open={discardOpen}
        onOpenChange={(open) => {
          if (!discarding) setDiscardOpen(open);
        }}
      >
        <Dialog.Content size="sm">
          <Dialog.Title className="ui-dialog-title">
            {t("compare.view.discardAllTitle")}
          </Dialog.Title>
          <Dialog.Description className="ui-dialog-description">
            {t("compare.view.discardAllDesc")}
          </Dialog.Description>
          <div className="compare-dialog-checks">
            <label className="compare-dialog-check">
              <input
                type="checkbox"
                checked={archiveOnDiscard}
                disabled={discarding}
                onChange={(event) => setArchiveOnDiscard(event.target.checked)}
              />
              <span>
                {t("compare.view.archiveAllCandidates", {
                  count: comparison.entries.length,
                })}
              </span>
            </label>
          </div>
          <DialogFooter>
            <Button
              variant="ghost"
              disabled={discarding}
              onClick={() => setDiscardOpen(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="danger"
              disabled={discarding}
              onClick={() => void handleConfirmDiscard()}
            >
              {discarding
                ? t("compare.view.discarding")
                : t("compare.view.confirmDiscardAll")}
            </Button>
          </DialogFooter>
        </Dialog.Content>
      </Dialog.Root>
    </div>
  );
}
