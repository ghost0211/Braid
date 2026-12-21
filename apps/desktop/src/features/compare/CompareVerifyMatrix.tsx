import type {
  CompareCandidateCheckStatus,
  CompareCandidateMetrics,
  CompareVerificationReport,
  Comparison,
  Task,
  Workspace,
} from "@braid/protocol-ts";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  ExternalLink,
  Info,
  Loader2,
  MinusCircle,
  Play,
  RotateCcw,
  ShieldCheck,
  SkipForward,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import {
  type FormEvent,
  Fragment,
  useEffect,
  useId,
  useMemo,
  useState,
} from "react";
import {
  Button,
  Dialog,
  DialogFooter,
  IconButton,
  ProviderDot,
  Select,
  Textarea,
  Tooltip,
  toast,
} from "../../components/ui";
import { type MessageKey, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { isScratchWorkspace } from "../../stores/workspaces";
import { useProviderConfigsStore } from "../settings/provider-meta";
import {
  blindSlotLetter,
  type CompareVerifySortKey,
  formatVerifyDuration,
  formatVerifyTokens,
  getCandidateDisplayLabel,
  getRepairableFailedCandidates,
  getSameHostReviewerProviders,
  sortCompareCandidates,
} from "./compare-verify-utils";
import "./compare.css";

const AUTO_REVIEWER_SENTINEL = "__auto__";

const SORT_OPTIONS: readonly {
  key: CompareVerifySortKey;
  labelKey: MessageKey;
}[] = [
  { key: "checkFirst", labelKey: "compare.verify.sort.checkFirst" },
  { key: "leastChanges", labelKey: "compare.verify.sort.leastChanges" },
  { key: "fastest", labelKey: "compare.verify.sort.fastest" },
  { key: "fewestTokens", labelKey: "compare.verify.sort.fewestTokens" },
];

const CHECK_STATUS_LABEL_KEYS: Readonly<
  Record<CompareCandidateCheckStatus, MessageKey>
> = {
  notRun: "compare.verify.status.notRun",
  running: "compare.verify.status.running",
  passed: "compare.verify.status.passed",
  failed: "compare.verify.status.failed",
  skipped: "compare.verify.status.skipped",
  unsupported: "compare.verify.status.unsupported",
};

function CheckStatusGlyph({ status }: { status: CompareCandidateCheckStatus }) {
  if (status === "passed") return <CheckCircle2 size={13} aria-hidden="true" />;
  if (status === "failed") return <XCircle size={13} aria-hidden="true" />;
  if (status === "running") {
    return (
      <Loader2 size={13} className="compare-verify-spin" aria-hidden="true" />
    );
  }
  if (status === "skipped") return <SkipForward size={13} aria-hidden="true" />;
  if (status === "unsupported") return <Ban size={13} aria-hidden="true" />;
  return <MinusCircle size={13} aria-hidden="true" />;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return String(error);
}

export interface CompareVerifyMatrixProps {
  comparison: Comparison;
  workspace: Workspace | undefined;
  tasksById: ReadonlyMap<string, Task>;
  report: CompareVerificationReport | null;
  loading: boolean;
  running: boolean;
  blindMode: boolean;
  repairingTaskIds: ReadonlySet<string>;
  recentReviewTask: Task | null;
  onDismissRecentReview: () => void;
  onRunVerification: (candidateTaskIds?: string[]) => void;
  onRequestRepairAllFailed: () => void;
  onRequestRepairSingle: (candidate: CompareCandidateMetrics) => void;
  onStartIndependentReview: (task: Task, displayLabel: string) => void;
}

/** Collapsible sortable comparison verification matrix mounted above candidate columns. */
export function CompareVerifyMatrix({
  comparison,
  tasksById,
  report,
  loading,
  running,
  blindMode,
  repairingTaskIds,
  recentReviewTask,
  onDismissRecentReview,
  onRunVerification,
  onRequestRepairAllFailed,
  onRequestRepairSingle,
  onStartIndependentReview,
}: CompareVerifyMatrixProps) {
  const t = useT();
  const selectTask = useUiStore((state) => state.selectTask);
  const [collapsed, setCollapsed] = useState(false);
  const [sortBy, setSortBy] = useState<CompareVerifySortKey>("checkFirst");
  const [expandedLogs, setExpandedLogs] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const bodyId = useId();

  // Reset expanded log drawers when switching to a different comparison.
  useEffect(() => {
    void comparison.id;
    setExpandedLogs(new Set());
  }, [comparison.id]);

  const sortedCandidates = useMemo(() => {
    if (!report) return [];
    return sortCompareCandidates(report.candidates, sortBy);
  }, [report, sortBy]);

  const failedIds = useMemo(
    () =>
      (report?.candidates ?? [])
        .filter((item) => item.checkStatus === "failed")
        .map((item) => item.taskId),
    [report],
  );

  const repairableFailed = useMemo(
    () => getRepairableFailedCandidates(report?.candidates ?? [], tasksById),
    [report, tasksById],
  );

  const passedCount = useMemo(
    () =>
      (report?.candidates ?? []).filter((item) => item.checkStatus === "passed")
        .length,
    [report],
  );

  const totalCount = report?.candidates.length ?? comparison.entries.length;
  const hasAnyCheckRun = Boolean(
    report?.candidates.some(
      (item) => item.checkStatus === "passed" || item.checkStatus === "failed",
    ),
  );
  const isRepairingAny = repairingTaskIds.size > 0;

  function toggleLog(taskId: string) {
    setExpandedLogs((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) {
        next.delete(taskId);
      } else {
        next.add(taskId);
      }
      return next;
    });
  }

  return (
    <section
      className="compare-verify-panel"
      aria-label={t("compare.verify.regionAria")}
      data-collapsed={collapsed || undefined}
    >
      <div className="compare-verify-bar">
        <div className="compare-verify-bar-left">
          <button
            type="button"
            className="compare-verify-toggle"
            aria-expanded={!collapsed}
            aria-controls={bodyId}
            aria-label={
              collapsed
                ? t("compare.verify.expand")
                : t("compare.verify.collapse")
            }
            onClick={() => setCollapsed((prev) => !prev)}
          >
            {collapsed ? (
              <ChevronRight size={14} aria-hidden="true" />
            ) : (
              <ChevronDown size={14} aria-hidden="true" />
            )}
            <ClipboardCheck size={14} aria-hidden="true" />
            <span className="compare-verify-title">
              {t("compare.verify.title")}
            </span>
          </button>

          {hasAnyCheckRun && (
            <span
              className="compare-verify-summary-pill"
              data-all-passed={passedCount === totalCount || undefined}
            >
              {t("compare.verify.passedSummary", {
                passed: passedCount,
                total: totalCount,
              })}
            </span>
          )}

          {report?.checkCommand && (
            <span
              className="compare-meta-chip compare-meta-chip--mono"
              title={report.checkCommand}
            >
              {report.checkCommand}
            </span>
          )}
        </div>

        <div className="compare-verify-bar-actions">
          {!collapsed && (
            <fieldset
              className="compare-verify-sort-group"
              aria-label={t("compare.verify.sortAria")}
            >
              {SORT_OPTIONS.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  className="compare-verify-sort-btn"
                  aria-pressed={sortBy === option.key}
                  data-active={sortBy === option.key || undefined}
                  onClick={() => setSortBy(option.key)}
                >
                  {t(option.labelKey)}
                </button>
              ))}
            </fieldset>
          )}

          <div className="compare-verify-run-actions">
            {comparison.status === "active" && repairableFailed.length > 0 && (
              <Button
                variant="ghost"
                disabled={isRepairingAny || running}
                onClick={onRequestRepairAllFailed}
              >
                <Wrench size={13} aria-hidden="true" />
                <span>
                  {isRepairingAny
                    ? t("compare.verify.repairSending")
                    : t("compare.verify.repairFailed")}
                </span>
              </Button>
            )}

            {failedIds.length > 0 && report?.checkCommand && (
              <Button
                variant="ghost"
                disabled={running}
                onClick={() => onRunVerification(failedIds)}
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>{t("compare.verify.rerunFailed")}</span>
              </Button>
            )}

            <Button
              variant="primary"
              disabled={running || loading || !report?.checkCommand}
              onClick={() => onRunVerification()}
            >
              {running ? (
                <Loader2
                  size={13}
                  className="compare-verify-spin"
                  aria-hidden="true"
                />
              ) : (
                <Play size={13} aria-hidden="true" />
              )}
              <span>
                {running
                  ? t("compare.verify.running")
                  : t("compare.verify.runAll")}
              </span>
            </Button>
          </div>
        </div>
      </div>

      {!collapsed && (
        <div id={bodyId} className="compare-verify-body">
          {recentReviewTask && (
            <div className="compare-verify-review-banner" role="status">
              <div className="compare-verify-review-banner-text">
                <ShieldCheck size={14} aria-hidden="true" />
                <span>
                  {t("compare.verify.reviewCreatedBanner", {
                    title: recentReviewTask.title,
                  })}
                </span>
              </div>
              <div className="compare-verify-review-banner-actions">
                <Button
                  variant="ghost"
                  onClick={() => selectTask(recentReviewTask.id)}
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  <span>{t("compare.verify.reviewOpenButton")}</span>
                </Button>
                <IconButton
                  label={t("compare.verify.reviewDismissAria")}
                  onClick={onDismissRecentReview}
                >
                  <X size={13} aria-hidden="true" />
                </IconButton>
              </div>
            </div>
          )}

          {report && !report.checkCommand && (
            <div className="compare-verify-hint" role="note">
              <Info size={13} aria-hidden="true" />
              <span>{t("compare.verify.noCheckConfigHint")}</span>
            </div>
          )}

          {loading && !report ? (
            <div className="compare-verify-loading">
              {t("compare.verify.loading")}
            </div>
          ) : (
            <div className="compare-verify-table-wrap">
              <table className="compare-verify-table">
                <thead>
                  <tr>
                    <th scope="col">{t("compare.verify.col.candidate")}</th>
                    <th scope="col">{t("compare.verify.col.check")}</th>
                    <th scope="col">{t("compare.verify.col.lint")}</th>
                    <th scope="col">{t("compare.verify.col.duration")}</th>
                    <th scope="col">{t("compare.verify.col.changes")}</th>
                    <th scope="col">{t("compare.verify.col.tokens")}</th>
                    <th scope="col">{t("compare.verify.col.actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedCandidates.map((candidate) => {
                    const task = tasksById.get(candidate.taskId);
                    const slotLetter = blindSlotLetter(candidate.position);
                    const displayLabel = getCandidateDisplayLabel(
                      candidate,
                      blindMode,
                      (letter) => t("compare.blind.optionLabel", { letter }),
                    );
                    const effectiveStatus: CompareCandidateCheckStatus =
                      running &&
                      candidate.checkStatus !== "unsupported" &&
                      candidate.checkStatus !== "skipped"
                        ? "running"
                        : candidate.checkStatus;
                    const hasExpandableDetail = Boolean(
                      candidate.checkLogTail || candidate.skipReason,
                    );
                    const isLogOpen = expandedLogs.has(candidate.taskId);
                    const canRepairSingle =
                      comparison.status === "active" &&
                      candidate.checkStatus === "failed" &&
                      Boolean(task && !task.archived);
                    const canReview = Boolean(
                      task &&
                        !task.archived &&
                        !isScratchWorkspace(task.workspaceId),
                    );
                    const isRepairingRow = repairingTaskIds.has(
                      candidate.taskId,
                    );

                    const statusLabel = t(
                      CHECK_STATUS_LABEL_KEYS[effectiveStatus],
                    );
                    const testsDetail =
                      candidate.testsPassed != null &&
                      candidate.testsTotal != null
                        ? t("compare.verify.testsRatio", {
                            passed: candidate.testsPassed,
                            total: candidate.testsTotal,
                          })
                        : candidate.checkExitCode != null &&
                            effectiveStatus === "failed"
                          ? t("compare.verify.exitCode", {
                              code: candidate.checkExitCode,
                            })
                          : null;

                    return (
                      <Fragment key={candidate.taskId}>
                        <tr
                          className="compare-verify-row"
                          data-task-id={candidate.taskId}
                          data-check-status={effectiveStatus}
                        >
                          <td>
                            <div className="compare-verify-candidate-cell">
                              {blindMode ? (
                                <span
                                  className="compare-blind-dot"
                                  aria-hidden="true"
                                >
                                  {slotLetter}
                                </span>
                              ) : (
                                <ProviderDot provider={candidate.provider} />
                              )}
                              <span
                                className="compare-verify-candidate-name"
                                title={displayLabel}
                              >
                                {displayLabel}
                              </span>
                              {!blindMode && candidate.model && (
                                <span
                                  className="compare-column-model"
                                  title={candidate.model}
                                >
                                  {candidate.model}
                                </span>
                              )}
                            </div>
                          </td>

                          <td>
                            {hasExpandableDetail ? (
                              <button
                                type="button"
                                className="compare-verify-status-btn"
                                data-status={effectiveStatus}
                                aria-expanded={isLogOpen}
                                aria-label={t("compare.verify.toggleLogAria", {
                                  label: displayLabel,
                                })}
                                title={
                                  candidate.skipReason ??
                                  candidate.checkSummary ??
                                  undefined
                                }
                                onClick={() => toggleLog(candidate.taskId)}
                              >
                                <CheckStatusGlyph status={effectiveStatus} />
                                <span>{statusLabel}</span>
                                {testsDetail && (
                                  <span className="compare-verify-tests-meta">
                                    {testsDetail}
                                  </span>
                                )}
                                {isLogOpen ? (
                                  <ChevronDown size={11} aria-hidden="true" />
                                ) : (
                                  <ChevronRight size={11} aria-hidden="true" />
                                )}
                              </button>
                            ) : (
                              <span
                                className="compare-verify-status-pill"
                                data-status={effectiveStatus}
                                title={candidate.skipReason ?? undefined}
                              >
                                <CheckStatusGlyph status={effectiveStatus} />
                                <span>{statusLabel}</span>
                                {testsDetail && (
                                  <span className="compare-verify-tests-meta">
                                    {testsDetail}
                                  </span>
                                )}
                              </span>
                            )}
                          </td>

                          <td className="compare-verify-mono-cell">
                            {candidate.lintWarnings == null ? (
                              <span className="compare-verify-muted">—</span>
                            ) : candidate.lintWarnings === 0 ? (
                              <span className="compare-verify-lint-clean">
                                {t("compare.verify.lintClean")}
                              </span>
                            ) : (
                              <span className="compare-verify-lint-warn">
                                <AlertTriangle size={11} aria-hidden="true" />
                                {t("compare.verify.lintCount", {
                                  count: candidate.lintWarnings,
                                })}
                              </span>
                            )}
                          </td>

                          <td className="compare-verify-mono-cell">
                            {formatVerifyDuration(candidate.durationMs)}
                          </td>

                          <td className="compare-verify-mono-cell">
                            <span className="compare-column-stats">
                              <span>
                                {t("board.filesCount", {
                                  count: candidate.filesChanged,
                                })}
                              </span>
                              <span className="compare-stat-add">
                                +{candidate.additions}
                              </span>
                              <span className="compare-stat-del">
                                −{candidate.deletions}
                              </span>
                            </span>
                          </td>

                          <td className="compare-verify-mono-cell">
                            {formatVerifyTokens(candidate.totalTokens)}
                          </td>

                          <td>
                            <div className="compare-verify-row-actions">
                              {canRepairSingle && (
                                <button
                                  type="button"
                                  className="compare-verify-action-btn compare-verify-action-btn--danger"
                                  aria-label={t(
                                    "compare.verify.repairSingleAria",
                                    { label: displayLabel },
                                  )}
                                  disabled={isRepairingRow || running}
                                  onClick={() =>
                                    onRequestRepairSingle(candidate)
                                  }
                                >
                                  <Wrench size={12} aria-hidden="true" />
                                  <span>
                                    {t("compare.verify.repairSingle")}
                                  </span>
                                </button>
                              )}

                              {canReview && task && (
                                <Tooltip
                                  content={t("compare.verify.reviewButton")}
                                  side="top"
                                >
                                  <button
                                    type="button"
                                    className="compare-verify-action-btn"
                                    aria-label={t("compare.verify.reviewAria", {
                                      label: displayLabel,
                                    })}
                                    onClick={() =>
                                      onStartIndependentReview(
                                        task,
                                        displayLabel,
                                      )
                                    }
                                  >
                                    <ShieldCheck size={12} aria-hidden="true" />
                                    <span>
                                      {t("compare.verify.reviewButton")}
                                    </span>
                                  </button>
                                </Tooltip>
                              )}
                            </div>
                          </td>
                        </tr>

                        {isLogOpen && hasExpandableDetail && (
                          <tr className="compare-verify-log-row">
                            <td colSpan={7}>
                              <div className="compare-verify-log-box">
                                <div className="compare-verify-log-meta">
                                  {candidate.checkCommand && (
                                    <span>
                                      {t("compare.verify.logMeta", {
                                        command: candidate.checkCommand,
                                        code:
                                          candidate.checkExitCode != null
                                            ? String(candidate.checkExitCode)
                                            : "—",
                                        duration: formatVerifyDuration(
                                          candidate.checkDurationMs,
                                        ),
                                      })}
                                    </span>
                                  )}
                                  {candidate.skipReason && (
                                    <span>{candidate.skipReason}</span>
                                  )}
                                </div>
                                {candidate.checkLogTail && (
                                  <pre className="compare-verify-log-pre">
                                    {candidate.checkLogTail}
                                  </pre>
                                )}
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export interface CompareIndependentReviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targetTask: Task | null;
  targetDisplayLabel: string;
  workspace: Workspace | undefined;
  blindMode: boolean;
  onReviewCreated: (reviewTask: Task) => void;
}

/** Lightweight reviewer picker dialog launching `api.taskStartIndependentReview`. */
export function CompareIndependentReviewDialog({
  open,
  onOpenChange,
  targetTask,
  targetDisplayLabel,
  workspace,
  blindMode,
  onReviewCreated,
}: CompareIndependentReviewDialogProps) {
  const t = useT();
  const providers = useProvidersStore((state) => state.providers);
  const configs = useProviderConfigsStore((state) => state.configs);
  const hosts = useSshHostsStore((state) => state.hosts);

  const readyReviewers = useMemo(() => {
    if (!targetTask) return [];
    return getSameHostReviewerProviders(
      targetTask,
      workspace,
      providers,
      configs,
      hosts,
      blindMode,
    );
  }, [targetTask, workspace, providers, configs, hosts, blindMode]);

  const [reviewerValue, setReviewerValue] = useState<string>(
    AUTO_REVIEWER_SENTINEL,
  );
  const [focusNote, setFocusNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setReviewerValue(readyReviewers[0]?.id ?? AUTO_REVIEWER_SENTINEL);
    setFocusNote("");
    setErrorText(null);
  }, [open, readyReviewers]);

  if (!targetTask) return null;

  const reviewerOptions = [
    {
      value: AUTO_REVIEWER_SENTINEL,
      label: t("compare.verify.reviewProviderAuto"),
    },
    ...readyReviewers.map((provider) => ({
      value: provider.id,
      label: provider.displayName,
    })),
  ];

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!targetTask || submitting) return;
    setSubmitting(true);
    setErrorText(null);
    try {
      const reviewTask = await api.taskStartIndependentReview({
        sourceTaskId: targetTask.id,
        reviewerProvider:
          reviewerValue === AUTO_REVIEWER_SENTINEL ? null : reviewerValue,
        scope: "uncommitted",
        focusNote: focusNote.trim() || null,
      });
      useTasksStore.getState().upsert(reviewTask);
      toast(
        t("compare.verify.reviewCreatedToast", { title: reviewTask.title }),
      );
      onReviewCreated(reviewTask);
      onOpenChange(false);
    } catch (error) {
      const message = errorMessage(error);
      setErrorText(message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!submitting) onOpenChange(next);
      }}
    >
      <Dialog.Content size="sm">
        <Dialog.Title className="ui-dialog-title">
          {t("compare.verify.reviewDialogTitle")}
        </Dialog.Title>
        <Dialog.Description className="ui-dialog-description">
          {t("compare.verify.reviewDialogDesc", { label: targetDisplayLabel })}
        </Dialog.Description>

        <form
          className="compare-review-dialog-form"
          onSubmit={(event) => void handleSubmit(event)}
        >
          <div className="compare-dialog-field">
            <label
              htmlFor="compare-independent-reviewer"
              className="compare-dialog-field-label"
            >
              {t("compare.verify.reviewProviderLabel")}
            </label>
            <Select
              id="compare-independent-reviewer"
              label={t("compare.verify.reviewProviderLabel")}
              value={reviewerValue}
              disabled={submitting}
              options={reviewerOptions}
              onValueChange={setReviewerValue}
            />
          </div>

          <div className="compare-dialog-field">
            <label
              htmlFor="compare-independent-review-focus"
              className="compare-dialog-field-label"
            >
              {t("compare.verify.reviewFocusLabel")}
            </label>
            <Textarea
              id="compare-independent-review-focus"
              rows={2}
              value={focusNote}
              disabled={submitting}
              placeholder={t("compare.verify.reviewFocusPlaceholder")}
              onChange={(event) => setFocusNote(event.target.value)}
            />
          </div>

          {errorText && (
            <div className="compare-conflict-box" role="alert">
              {errorText}
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={submitting}>
              <ShieldCheck size={14} aria-hidden="true" />
              <span>
                {submitting
                  ? t("compare.verify.reviewSubmitting")
                  : t("compare.verify.reviewSubmit")}
              </span>
            </Button>
          </DialogFooter>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
