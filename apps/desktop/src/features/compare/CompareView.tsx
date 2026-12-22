import type {
  CompareCandidateMetrics,
  CompareVerificationReport,
  ComparisonEntry,
  Task,
  TaskEvent,
} from "@braid/protocol-ts";
import {
  ChevronLeft,
  ChevronRight,
  Columns2,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileDiff,
  Folder,
  GitBranch,
  LayoutGrid,
  Link2,
  MessageSquare,
  Pin,
  SendHorizontal,
  Trash2,
} from "lucide-react";
import {
  type CSSProperties,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  DialogFooter,
  IconButton,
  ProviderDot,
  toast,
  WorkspaceHeader,
} from "../../components/ui";
import { useI18n } from "../../i18n";
import { api } from "../../lib/ipc";
import { useCompareStore } from "../../stores/compare";
import { useProvidersStore } from "../../stores/providers";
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
  buildCompareMarkdownReport,
  downloadMarkdownReport,
  extractFinalReplyExcerpt,
} from "./compare-export";
import {
  type CompareArenaPrefs,
  loadCompareArenaPrefs,
  saveCompareArenaPrefs,
} from "./compare-layout";
import {
  type CompareCandidateNote,
  loadCompareNotes,
  saveCompareNote,
} from "./compare-notes";
import {
  buildFailureRepairPrompt,
  getCandidateDisplayLabel,
  getRepairableFailedCandidates,
} from "./compare-verify-utils";
import "./compare.css";

async function fetchTaskEventsForReport(taskId: string): Promise<TaskEvent[]> {
  const events: TaskEvent[] = [];
  let afterSeq = 0;
  const pageSize = 1000;
  for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
    const page = await api.taskEvents(taskId, afterSeq, pageSize);
    for (const envelope of page) events.push(envelope.event);
    if (page.length < pageSize) break;
    const last = page[page.length - 1];
    if (!last || last.seq <= afterSeq) break;
    afterSeq = last.seq;
  }
  return events;
}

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
  const [arenaPrefs, setArenaPrefs] = useState<CompareArenaPrefs>(() =>
    loadCompareArenaPrefs(null),
  );
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const [columnNotes, setColumnNotes] = useState<
    Record<string, CompareCandidateNote>
  >({});
  const [exportOpen, setExportOpen] = useState(false);
  const [exportMarkdown, setExportMarkdown] = useState("");
  const [exporting, setExporting] = useState(false);
  const gridRef = useRef<HTMLDivElement>(null);
  const columnsScrollRef = useRef<HTMLDivElement>(null);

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

  useEffect(() => {
    setArenaPrefs(loadCompareArenaPrefs(activeComparisonId));
    setFocusedTaskId(null);
    setColumnNotes(
      activeComparisonId ? loadCompareNotes(activeComparisonId) : {},
    );
    setExportOpen(false);
    setExportMarkdown("");
    setExporting(false);
  }, [activeComparisonId]);

  // Esc exits single-column focus mode.
  useEffect(() => {
    if (!focusedTaskId) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as Element | null;
      if (
        target &&
        typeof target.closest === "function" &&
        target.closest('[role="dialog"]')
      ) {
        return;
      }
      event.preventDefault();
      setFocusedTaskId(null);
    };
    window.addEventListener("keydown", handleKeyDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [focusedTaskId]);

  const pinnedTaskId =
    comparison && arenaPrefs.pinnedTaskId
      ? (comparison.entries.find(
          (entry) => entry.taskId === arenaPrefs.pinnedTaskId,
        )?.taskId ?? null)
      : null;
  const hiddenTaskIdSet = useMemo(
    () => new Set(arenaPrefs.hiddenTaskIds),
    [arenaPrefs.hiddenTaskIds],
  );
  const focusedEntry = comparison
    ? (comparison.entries.find((entry) => entry.taskId === focusedTaskId) ??
      null)
    : null;
  const visibleEntries = useMemo(() => {
    if (!comparison) return [];
    const entries = comparison.entries.filter(
      (entry) => !hiddenTaskIdSet.has(entry.taskId),
    );
    if (!pinnedTaskId) return entries;
    return [...entries].sort((left, right) => {
      if (left.taskId === pinnedTaskId) return -1;
      if (right.taskId === pinnedTaskId) return 1;
      return left.position - right.position;
    });
  }, [comparison, hiddenTaskIdSet, pinnedTaskId]);
  const displayedEntries = focusedEntry ? [focusedEntry] : visibleEntries;
  const displayedEntriesKey = displayedEntries
    .map((entry) => entry.taskId)
    .join(",");

  // Sync candidate chat scroll positions proportionally across visible columns.
  useEffect(() => {
    if (!arenaPrefs.syncScroll || !activeComparisonId) return;
    void displayedEntriesKey;
    const root = gridRef.current;
    if (!root) return;
    const cleanups: Array<() => void> = [];
    const bound = new WeakSet<HTMLElement>();
    const handleScroll = (event: Event) => {
      const source = event.currentTarget as HTMLElement;
      const sourceColumn = source.closest<HTMLElement>(".compare-column");
      const sourceId = sourceColumn?.dataset.taskId;
      if (!sourceId) return;
      const sourceMax = source.scrollHeight - source.clientHeight;
      const ratio = sourceMax > 0 ? source.scrollTop / sourceMax : 0;
      const targets = root.querySelectorAll<HTMLElement>(
        ".compare-column .conversation-scroll",
      );
      for (const target of targets) {
        if (target === source) continue;
        const targetColumn = target.closest<HTMLElement>(".compare-column");
        const targetId = targetColumn?.dataset.taskId;
        if (!targetId || targetId === sourceId) continue;
        const max = target.scrollHeight - target.clientHeight;
        if (max <= 0) continue;
        const desired = ratio * max;
        if (Math.abs(target.scrollTop - desired) > 0.5) {
          target.scrollTop = desired;
        }
      }
    };
    const scan = () => {
      const scrollers = root.querySelectorAll<HTMLElement>(
        ".compare-column .conversation-scroll",
      );
      for (const scroller of scrollers) {
        if (bound.has(scroller)) continue;
        bound.add(scroller);
        scroller.addEventListener("scroll", handleScroll, { passive: true });
        cleanups.push(() =>
          scroller.removeEventListener("scroll", handleScroll),
        );
      }
    };
    scan();
    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      observer = new MutationObserver(scan);
      observer.observe(root, { childList: true, subtree: true });
    }
    return () => {
      observer?.disconnect();
      for (const cleanup of cleanups) cleanup();
    };
  }, [arenaPrefs.syncScroll, activeComparisonId, displayedEntriesKey]);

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
  const activeComparison = comparison;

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
    "--compare-cols": focusedEntry
      ? 1
      : arenaPrefs.layoutMode === "grid"
        ? arenaPrefs.gridLayout === "2x2"
          ? 2
          : 3
        : Math.max(1, displayedEntries.length),
    "--compare-visible-cols": arenaPrefs.visibleCols,
    "--compare-col-width": `calc((100% - ${
      (Math.min(arenaPrefs.visibleCols, Math.max(1, displayedEntries.length)) -
        1) *
      10
    }px) / ${Math.min(
      arenaPrefs.visibleCols,
      Math.max(1, displayedEntries.length),
    )})`,
  } as CSSProperties;

  function updateArenaPrefs(patch: Partial<CompareArenaPrefs>) {
    setArenaPrefs((prev) => {
      const next = saveCompareArenaPrefs(activeComparison.id, {
        ...prev,
        ...patch,
      });
      return next;
    });
  }

  function toggleColumnHidden(taskId: string) {
    const currentlyHidden = hiddenTaskIdSet.has(taskId);
    const nextHidden = currentlyHidden
      ? arenaPrefs.hiddenTaskIds.filter((id) => id !== taskId)
      : [...arenaPrefs.hiddenTaskIds, taskId];
    updateArenaPrefs({ hiddenTaskIds: nextHidden });
    if (!currentlyHidden && focusedTaskId === taskId) {
      setFocusedTaskId(null);
    }
  }

  function togglePinnedColumn(taskId: string) {
    const nextPinned = pinnedTaskId === taskId ? null : taskId;
    const nextHidden =
      nextPinned && hiddenTaskIdSet.has(taskId)
        ? arenaPrefs.hiddenTaskIds.filter((id) => id !== taskId)
        : arenaPrefs.hiddenTaskIds;
    updateArenaPrefs({ pinnedTaskId: nextPinned, hiddenTaskIds: nextHidden });
  }

  function updateColumnNote(
    taskId: string,
    patch: Partial<CompareCandidateNote>,
  ) {
    setColumnNotes((prev) => {
      const current = prev[taskId] ?? { rating: null, note: "" };
      const saved = saveCompareNote(activeComparison.id, taskId, {
        ...current,
        ...patch,
      });
      return { ...prev, [taskId]: saved };
    });
  }

  function scrollColumns(direction: -1 | 1) {
    const container = columnsScrollRef.current;
    if (!container) return;
    const delta = Math.max(320, container.clientWidth * 0.85) * direction;
    if (typeof container.scrollBy === "function") {
      try {
        container.scrollBy({ left: delta, behavior: "smooth" });
        return;
      } catch {
        /* Fall back to direct scrollLeft update. */
      }
    }
    container.scrollLeft = Math.max(0, container.scrollLeft + delta);
  }

  async function handleOpenExport() {
    if (exporting) return;
    setExportOpen(true);
    setExporting(true);
    setExportMarkdown("");
    try {
      const eventLists = await Promise.all(
        activeComparison.entries.map(async (entry) => {
          const task = tasksById.get(entry.taskId);
          if (!task) return [];
          try {
            return await fetchTaskEventsForReport(task.id);
          } catch {
            return [];
          }
        }),
      );
      let reportForExport = verifyReport;
      if (!reportForExport) {
        try {
          reportForExport = await api.compareVerificationSummary(
            activeComparison.id,
          );
          setVerifyReport(reportForExport);
        } catch {
          reportForExport = null;
        }
      }
      const exportMetricsByTaskId = new Map(
        (reportForExport?.candidates ?? []).map((item) => [item.taskId, item]),
      );
      const providerList = useProvidersStore.getState().providers;
      const workspace = workspaces.find(
        (ws) => ws.id === activeComparison.workspaceId,
      );
      const workspaceName = isScratchWorkspace(activeComparison.workspaceId)
        ? t("compare.view.textOnly")
        : (workspace?.name ?? activeComparison.workspaceId);
      const candidates = activeComparison.entries.map((entry, index) => {
        const task = tasksById.get(entry.taskId);
        const metrics = exportMetricsByTaskId.get(entry.taskId);
        const providerId = task?.provider ?? metrics?.provider ?? entry.label;
        const provider = providerList.find((item) => item.id === providerId);
        const note = columnNotes[entry.taskId] ?? {
          rating: null,
          note: "",
        };
        return {
          entry,
          task,
          metrics,
          agentName: provider?.displayName ?? providerId,
          note,
          reply: extractFinalReplyExcerpt(eventLists[index] ?? []),
        };
      });
      setExportMarkdown(
        buildCompareMarkdownReport({
          comparison: activeComparison,
          workspaceName,
          candidates,
          blindMode,
        }),
      );
    } catch (error) {
      reportError(error);
      setExportOpen(false);
    } finally {
      setExporting(false);
    }
  }

  async function handleCopyReport() {
    if (!exportMarkdown) return;
    try {
      if (
        typeof navigator !== "undefined" &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === "function"
      ) {
        await navigator.clipboard.writeText(exportMarkdown);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = exportMarkdown;
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        const copied = document.execCommand?.("copy") ?? false;
        textarea.remove();
        if (!copied) throw new Error("copy failed");
      }
      toast(t("compare.export.copied"));
    } catch {
      toast(t("compare.export.copyFailed"), "error");
    }
  }

  function handleSaveReport() {
    if (!exportMarkdown) return;
    const fileName = t("compare.export.fileName", {
      title: activeComparison.title,
    }).replace(/[\\/:*?"<>|]/g, "_");
    try {
      downloadMarkdownReport(fileName, exportMarkdown);
      toast(t("compare.export.saved"));
    } catch {
      toast(t("compare.export.saveFailed"), "error");
    }
  }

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

      <div
        className="compare-arena-bar"
        role="toolbar"
        aria-label={t("compare.arena.toolbarAria")}
      >
        <div className="compare-arena-bar-main">
          <fieldset
            className="compare-segmented"
            aria-label={t("compare.arena.layoutModeAria")}
          >
            <button
              type="button"
              className="compare-segmented-btn"
              aria-pressed={arenaPrefs.layoutMode === "scroll"}
              data-active={
                arenaPrefs.layoutMode === "scroll" ? "true" : undefined
              }
              onClick={() => updateArenaPrefs({ layoutMode: "scroll" })}
            >
              <Columns2 size={12} aria-hidden="true" />
              <span>{t("compare.arena.modeScroll")}</span>
            </button>
            <button
              type="button"
              className="compare-segmented-btn"
              aria-pressed={arenaPrefs.layoutMode === "grid"}
              data-active={
                arenaPrefs.layoutMode === "grid" ? "true" : undefined
              }
              onClick={() => updateArenaPrefs({ layoutMode: "grid" })}
            >
              <LayoutGrid size={12} aria-hidden="true" />
              <span>{t("compare.arena.modeGrid")}</span>
            </button>
          </fieldset>

          {arenaPrefs.layoutMode === "scroll" ? (
            <fieldset
              className="compare-segmented compare-arena-grid-options"
              aria-label={t("compare.arena.visibleColsAria")}
            >
              {([2, 3, 4] as const).map((count) => (
                <button
                  key={count}
                  type="button"
                  className="compare-segmented-btn"
                  aria-pressed={arenaPrefs.visibleCols === count}
                  data-active={
                    arenaPrefs.visibleCols === count ? "true" : undefined
                  }
                  onClick={() => updateArenaPrefs({ visibleCols: count })}
                >
                  {t("compare.arena.colsOption", { count })}
                </button>
              ))}
            </fieldset>
          ) : (
            <fieldset
              className="compare-segmented compare-arena-grid-options"
              aria-label={t("compare.arena.gridAria")}
            >
              {(["2x2", "3x2"] as const).map((grid) => (
                <button
                  key={grid}
                  type="button"
                  className="compare-segmented-btn"
                  aria-pressed={arenaPrefs.gridLayout === grid}
                  data-active={
                    arenaPrefs.gridLayout === grid ? "true" : undefined
                  }
                  onClick={() => updateArenaPrefs({ gridLayout: grid })}
                >
                  {t(
                    grid === "2x2"
                      ? "compare.arena.grid2x2"
                      : "compare.arena.grid3x2",
                  )}
                </button>
              ))}
            </fieldset>
          )}

          <button
            type="button"
            className="compare-arena-toggle"
            aria-pressed={arenaPrefs.syncScroll}
            data-active={arenaPrefs.syncScroll ? "true" : undefined}
            onClick={() =>
              updateArenaPrefs({ syncScroll: !arenaPrefs.syncScroll })
            }
          >
            <Link2 size={12} aria-hidden="true" />
            <span>{t("compare.arena.syncScroll")}</span>
          </button>
        </div>

        <fieldset
          className="compare-arena-bar-chips"
          aria-label={t("compare.arena.chipsAria")}
        >
          {comparison.entries.map((entry) => {
            const task = tasksById.get(entry.taskId);
            const displayLabel = getCandidateDisplayLabel(
              entry,
              blindMode,
              (letter) => t("compare.blind.optionLabel", { letter }),
            );
            const hidden = hiddenTaskIdSet.has(entry.taskId);
            const pinned = pinnedTaskId === entry.taskId;
            return (
              <div
                key={entry.taskId}
                className="compare-arena-chip"
                data-hidden={hidden || undefined}
                data-pinned={pinned || undefined}
                data-task-id={entry.taskId}
              >
                {!blindMode && task && <ProviderDot provider={task.provider} />}
                <span className="compare-arena-chip-label" title={displayLabel}>
                  {displayLabel}
                </span>
                {pinned && (
                  <span className="compare-arena-chip-badge">
                    {t("compare.arena.pinnedBadge")}
                  </span>
                )}
                <IconButton
                  className="compare-arena-chip-btn"
                  label={
                    pinned
                      ? t("compare.arena.unpin", { label: displayLabel })
                      : t("compare.arena.pin", { label: displayLabel })
                  }
                  aria-pressed={pinned}
                  onClick={() => togglePinnedColumn(entry.taskId)}
                >
                  <Pin size={12} aria-hidden="true" />
                </IconButton>
                <IconButton
                  className="compare-arena-chip-btn"
                  label={
                    hidden
                      ? t("compare.arena.restore", { label: displayLabel })
                      : t("compare.arena.hide", { label: displayLabel })
                  }
                  aria-pressed={hidden}
                  onClick={() => toggleColumnHidden(entry.taskId)}
                >
                  {hidden ? (
                    <Eye size={12} aria-hidden="true" />
                  ) : (
                    <EyeOff size={12} aria-hidden="true" />
                  )}
                </IconButton>
              </div>
            );
          })}
        </fieldset>

        <div className="compare-arena-bar-actions">
          <Button
            variant="ghost"
            disabled={exporting}
            onClick={() => void handleOpenExport()}
          >
            <Download size={13} aria-hidden="true" />
            <span>{t("compare.arena.export")}</span>
          </Button>
        </div>
      </div>

      <div
        className="compare-columns-scroll"
        data-layout-mode={arenaPrefs.layoutMode}
        data-focused={focusedEntry ? "true" : undefined}
        ref={columnsScrollRef}
      >
        {!focusedEntry &&
          arenaPrefs.layoutMode === "scroll" &&
          displayedEntries.length > arenaPrefs.visibleCols && (
            <div className="compare-columns-nav">
              <IconButton
                label={t("compare.arena.prevPage")}
                onClick={() => scrollColumns(-1)}
              >
                <ChevronLeft size={14} aria-hidden="true" />
              </IconButton>
              <IconButton
                label={t("compare.arena.nextPage")}
                onClick={() => scrollColumns(1)}
              >
                <ChevronRight size={14} aria-hidden="true" />
              </IconButton>
            </div>
          )}

        {displayedEntries.length === 0 ? (
          <div className="compare-columns-empty" role="status">
            {t("compare.arena.allHidden")}
          </div>
        ) : (
          <div
            ref={gridRef}
            className="compare-columns-grid"
            style={gridStyle}
            data-columns={displayedEntries.length}
            data-layout={focusedEntry ? "focus" : arenaPrefs.layoutMode}
            data-visible-cols={arenaPrefs.visibleCols}
            data-grid={arenaPrefs.gridLayout}
            data-sync-scroll={arenaPrefs.syncScroll || undefined}
            data-pinned-task-id={pinnedTaskId ?? undefined}
            data-focused-task-id={focusedEntry?.taskId ?? undefined}
          >
            {displayedEntries.map((entry) => {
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
                  focused={focusedEntry?.taskId === entry.taskId}
                  pinned={pinnedTaskId === entry.taskId}
                  onToggleFocus={() =>
                    setFocusedTaskId((prev) =>
                      prev === entry.taskId ? null : entry.taskId,
                    )
                  }
                  note={columnNotes[entry.taskId] ?? { rating: null, note: "" }}
                  onRatingChange={(rating) =>
                    updateColumnNote(entry.taskId, { rating })
                  }
                  onNoteChange={(note) =>
                    updateColumnNote(entry.taskId, { note })
                  }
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
        )}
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
        open={exportOpen}
        onOpenChange={(open) => {
          if (!exporting) setExportOpen(open);
        }}
      >
        <Dialog.Content size="lg">
          <Dialog.Title className="ui-dialog-title">
            {t("compare.export.dialogTitle")}
          </Dialog.Title>
          <Dialog.Description className="ui-dialog-description">
            {t("compare.export.dialogDesc")}
          </Dialog.Description>
          <div className="compare-export-preview-wrap">
            {exporting ? (
              <div className="compare-export-loading" role="status">
                {t("compare.export.loading")}
              </div>
            ) : (
              <section
                className="compare-export-preview"
                aria-label={t("compare.export.previewAria")}
              >
                {exportMarkdown}
              </section>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="ghost"
              disabled={exporting || exportMarkdown.length === 0}
              onClick={() => void handleCopyReport()}
            >
              <Copy size={13} aria-hidden="true" />
              <span>{t("compare.export.copy")}</span>
            </Button>
            <Button
              variant="primary"
              disabled={exporting || exportMarkdown.length === 0}
              onClick={handleSaveReport}
            >
              <Download size={13} aria-hidden="true" />
              <span>{t("compare.export.save")}</span>
            </Button>
            <Button
              variant="ghost"
              disabled={exporting}
              onClick={() => setExportOpen(false)}
            >
              {t("common.close")}
            </Button>
          </DialogFooter>
        </Dialog.Content>
      </Dialog.Root>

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
