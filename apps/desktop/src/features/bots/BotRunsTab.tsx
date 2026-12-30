import type {
  BotProfile,
  BotRun,
  BotRunId,
  BotRunSummary,
  BotSummary,
  ProviderInfo,
  TaskId,
} from "@braid/protocol-ts";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCheck,
  ListChecks,
  OctagonX,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  Button,
  EmptyState,
  IconButton,
  ScrollArea,
  toast,
} from "../../components/ui";
import { formatDateTime, formatNumber, useI18n } from "../../i18n";
import {
  isBotRunActiveStatus,
  selectIsRunDetailStale,
  selectIsRunDetailStaleRejected,
  selectIsRunPlanActionBlocked,
  useBotsStore,
} from "../../stores/bots";
import { BotRunStatusBadge, BotVerificationBadge } from "./BotAvatarIcon";
import { BotPlanConfirmCard } from "./BotPlanConfirmCard";
import { BotReconcileBanner } from "./BotReconcileBanner";
import { BotStepList } from "./BotStepList";
import {
  formatBotActionError,
  formatBotTarget,
  modeLabelKey,
  outcomeLabelKey,
  shortCommit,
  usageCompletenessLabelKey,
} from "./helpers";

type RunFilter =
  | "all"
  | "active"
  | "review"
  | "accepted"
  | "issues"
  | "cancelled";

export interface BotRunsTabProps {
  profile: BotProfile;
  summary?: BotSummary;
  selectedRunId: BotRunId | null;
  onSelectRun: (runId: BotRunId | null) => void;
  providers?: readonly ProviderInfo[];
  onOpenTask: (taskId: TaskId) => void;
  onSendExcerptToMemory: (excerpt: string) => void;
  onReopenInChat: (run: BotRun) => void;
}

function matchesFilter(item: BotRunSummary, filter: RunFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "active":
      return isBotRunActiveStatus(item.status);
    case "review":
      return item.status === "review";
    case "accepted":
      return item.status === "accepted";
    case "issues":
      return item.status === "partial" || item.status === "failed";
    case "cancelled":
      return item.status === "cancelled" || item.status === "interrupted";
  }
}

/** Tasks / Runs history tab with cursor pagination and full structured run inspector. */
export function BotRunsTab({
  profile,
  summary,
  selectedRunId,
  onSelectRun,
  providers,
  onOpenTask,
  onSendExcerptToMemory,
  onReopenInChat,
}: BotRunsTabProps) {
  const { locale, t } = useI18n();
  const page = useBotsStore((state) => state.runsPagesByBot[profile.id]);
  const runsById = useBotsStore((state) => state.runsById);
  const runLoadingById = useBotsStore((state) => state.runLoadingById);
  const runErrorById = useBotsStore((state) => state.runErrorById);
  const runDetailRetryExhaustedById = useBotsStore(
    (state) => state.runDetailRetryExhaustedById,
  );
  const loadRuns = useBotsStore((state) => state.loadRuns);
  const loadMoreRuns = useBotsStore((state) => state.loadMoreRuns);
  const loadRunDetail = useBotsStore((state) => state.loadRunDetail);
  const acceptRun = useBotsStore((state) => state.acceptRun);
  const cancelRun = useBotsStore((state) => state.cancelRun);
  const acceptingRunIds = useBotsStore((state) => state.acceptingRunIds);
  const cancellingRunIds = useBotsStore((state) => state.cancellingRunIds);
  const runActionErrorById = useBotsStore((state) => state.runActionErrorById);

  const [filter, setFilter] = useState<RunFilter>("all");
  const [narrowDetailOpen, setNarrowDetailOpen] = useState(false);

  const items = page?.items ?? [];
  const filtered = useMemo(
    () => items.filter((item) => matchesFilter(item, filter)),
    [items, filter],
  );

  const effectiveRunId = useMemo(() => {
    if (selectedRunId && items.some((i) => i.id === selectedRunId)) {
      return selectedRunId;
    }
    return filtered[0]?.id ?? items[0]?.id ?? null;
  }, [selectedRunId, items, filtered]);

  const selectedRun = effectiveRunId ? runsById[effectiveRunId] : undefined;
  const loadingDetail = effectiveRunId
    ? Boolean(runLoadingById[effectiveRunId])
    : false;
  const selectedRunError = effectiveRunId
    ? (runErrorById[effectiveRunId] ?? null)
    : null;
  const selectedRunIsStale = useBotsStore((state) =>
    effectiveRunId ? selectIsRunDetailStale(state, effectiveRunId) : false,
  );
  const selectedRunRetryExhausted = effectiveRunId
    ? Boolean(runDetailRetryExhaustedById[effectiveRunId])
    : false;
  const selectedRunStaleRejected = useBotsStore((state) =>
    effectiveRunId
      ? selectIsRunDetailStaleRejected(state, effectiveRunId)
      : false,
  );
  const isSelectedPlanActionBlocked = useBotsStore((state) =>
    effectiveRunId
      ? selectIsRunPlanActionBlocked(state, effectiveRunId)
      : false,
  );
  const showStaleDetailBanner =
    selectedRunError !== null ||
    (selectedRunIsStale && selectedRunRetryExhausted);

  useEffect(() => {
    if (
      !effectiveRunId ||
      selectedRun ||
      loadingDetail ||
      selectedRunError ||
      selectedRunRetryExhausted ||
      selectedRunStaleRejected
    ) {
      return;
    }
    const storeState = useBotsStore.getState();
    if (
      !storeState.runsById[effectiveRunId] &&
      !storeState.runLoadingById[effectiveRunId] &&
      !storeState.runErrorById[effectiveRunId] &&
      !storeState.runDetailRetryExhaustedById[effectiveRunId] &&
      !selectIsRunDetailStaleRejected(storeState, effectiveRunId)
    ) {
      void loadRunDetail(effectiveRunId, { background: true }).catch(
        () => undefined,
      );
    }
  }, [
    effectiveRunId,
    selectedRun,
    loadingDetail,
    selectedRunError,
    selectedRunRetryExhausted,
    selectedRunStaleRejected,
    loadRunDetail,
  ]);

  const hasActiveRun = Boolean(
    summary?.currentRun && isBotRunActiveStatus(summary.currentRun.status),
  );
  const canSendToMemory =
    !profile.workspaceMissing && !profile.archived && !hasActiveRun;

  async function handleAccept(run: BotRun) {
    try {
      await acceptRun(run.id, run.revision);
      toast(t("bots.chat.acceptedToast"));
    } catch {
      // Displayed via runActionErrorById
    }
  }

  async function handleCancel(run: BotRun) {
    try {
      await cancelRun(run.id);
      toast(t("bots.chat.cancelledToast"));
    } catch {
      // Displayed via runActionErrorById
    }
  }

  const filterOptions: readonly { value: RunFilter; label: string }[] = [
    { value: "all", label: t("bots.runs.filterAll") },
    { value: "active", label: t("bots.runs.filterActive") },
    { value: "review", label: t("bots.runs.filterReview") },
    { value: "accepted", label: t("bots.runs.filterAccepted") },
    { value: "issues", label: t("bots.runs.filterIssues") },
    { value: "cancelled", label: t("bots.runs.filterCancelled") },
  ];

  const actionError = effectiveRunId
    ? (runActionErrorById[effectiveRunId] ?? null)
    : null;

  return (
    <section
      className="bots-runs-tab"
      data-detail-open={narrowDetailOpen || undefined}
      aria-label={t("bots.runs.aria")}
    >
      <section
        className="bots-runs-list-pane"
        aria-label={t("bots.runs.listAria")}
      >
        <div className="bots-runs-toolbar">
          <fieldset className="bots-runs-filters bots-fieldset-reset">
            <legend className="sr-only">{t("bots.runs.filterAria")}</legend>
            {filterOptions.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className="bots-filter-chip"
                aria-pressed={filter === opt.value}
                data-selected={filter === opt.value || undefined}
                onClick={() => setFilter(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </fieldset>
          <IconButton
            label={t("common.refresh")}
            disabled={page?.loading}
            onClick={() => void loadRuns(profile.id, true)}
          >
            <RefreshCw
              size={14}
              className={page?.loading ? "bots-spin-icon" : undefined}
              aria-hidden="true"
            />
          </IconButton>
        </div>

        <ScrollArea className="bots-runs-list-scroll">
          <div className="bots-runs-items">
            {filtered.length === 0 ? (
              <p className="bots-list-empty">{t("bots.runs.empty")}</p>
            ) : (
              filtered.map((item) => {
                const isSelected = item.id === effectiveRunId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="bots-run-list-row"
                    data-selected={isSelected || undefined}
                    aria-current={isSelected ? "true" : undefined}
                    onClick={() => {
                      onSelectRun(item.id);
                      setNarrowDetailOpen(true);
                      void loadRunDetail(item.id).catch(() => undefined);
                    }}
                  >
                    <div className="bots-run-list-row-top">
                      <BotRunStatusBadge status={item.status} />
                      <span className="bots-mini-tag" data-tone="neutral">
                        {t(modeLabelKey(item.mode))}
                      </span>
                      {item.pendingCount > 0 && (
                        <span className="bots-pending-badge">
                          {item.pendingCount}
                        </span>
                      )}
                    </div>
                    <div className="bots-run-list-goal">{item.goalPreview}</div>
                    <div className="bots-run-list-meta">
                      <span>
                        {t("bots.runs.stepsCount", {
                          done: item.completedStepCount,
                          total: item.stepCount,
                        })}
                      </span>
                      <BotVerificationBadge status={item.verificationStatus} />
                      <span>
                        {formatDateTime(
                          item.createdAt,
                          {
                            month: "short",
                            day: "numeric",
                            hour: "2-digit",
                            minute: "2-digit",
                            hourCycle: "h23",
                          },
                          locale,
                        )}
                      </span>
                    </div>
                  </button>
                );
              })
            )}

            {page?.hasMore && (
              <div className="bots-runs-load-more">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={page.loading}
                  onClick={() => void loadMoreRuns(profile.id)}
                >
                  {page.loading
                    ? t("common.loadingEllipsis")
                    : t("bots.runs.loadMore")}
                </Button>
              </div>
            )}
          </div>
        </ScrollArea>
      </section>

      <section
        className="bots-runs-detail-pane"
        aria-label={t("bots.runs.detailAria")}
      >
        {!selectedRun ? (
          <EmptyState
            icon={<ListChecks size={24} aria-hidden="true" />}
            title={
              loadingDetail
                ? t("common.loadingEllipsis")
                : selectedRunError
                  ? t("bots.chat.detailLoadErrorBanner", {
                      error: formatBotActionError(selectedRunError, t),
                    })
                  : selectedRunStaleRejected || selectedRunRetryExhausted
                    ? t("bots.chat.staleDetailExhaustedBanner")
                    : t("bots.runs.empty")
            }
          >
            {effectiveRunId &&
            (selectedRunError ||
              (!loadingDetail &&
                (selectedRunStaleRejected || selectedRunRetryExhausted))) ? (
              <div data-testid="bot-run-stale-detail-banner" role="alert">
                <Button
                  type="button"
                  variant="default"
                  disabled={loadingDetail}
                  onClick={() =>
                    void loadRunDetail(effectiveRunId).catch(() => undefined)
                  }
                >
                  <RefreshCw
                    size={12}
                    className={loadingDetail ? "bots-spin-icon" : undefined}
                    aria-hidden="true"
                  />
                  <span>{t("bots.chat.retryLoadDetail")}</span>
                </Button>
              </div>
            ) : (
              <p className="bots-empty-desc">{t("bots.runs.selectPrompt")}</p>
            )}
          </EmptyState>
        ) : (
          <ScrollArea className="bots-runs-detail-scroll">
            <div className="bots-runs-detail-content">
              <div className="bots-runs-detail-header">
                <Button
                  type="button"
                  variant="ghost"
                  className="bots-narrow-only-btn"
                  onClick={() => setNarrowDetailOpen(false)}
                >
                  <ArrowLeft size={13} aria-hidden="true" />
                  <span>{t("bots.runs.backToList")}</span>
                </Button>
                <div className="bots-runs-detail-badges">
                  <BotRunStatusBadge status={selectedRun.status} />
                  <span className="bots-mini-tag" data-tone="neutral">
                    {t(modeLabelKey(selectedRun.mode))}
                  </span>
                  <span className="bots-mono bots-muted">
                    {t("bots.chat.revisionTag", {
                      revision: selectedRun.revision,
                    })}
                  </span>
                </div>
                <div className="bots-runs-detail-actions">
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => void loadRunDetail(selectedRun.id)}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    <span>{t("common.refresh")}</span>
                  </Button>
                  {(selectedRun.status === "planning" ||
                    selectedRun.status === "executing") && (
                    <Button
                      type="button"
                      variant="danger"
                      disabled={Boolean(cancellingRunIds[selectedRun.id])}
                      onClick={() => void handleCancel(selectedRun)}
                    >
                      <OctagonX size={13} aria-hidden="true" />
                      <span>{t("bots.chat.cancelRun")}</span>
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="default"
                    onClick={() => onReopenInChat(selectedRun)}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    <span>{t("bots.chat.reopenInComposer")}</span>
                  </Button>
                </div>
              </div>

              <div className="bots-run-goal" data-selection-zone="true">
                <p>{selectedRun.goal}</p>
              </div>

              {selectedRun.status === "reconciling" && (
                <BotReconcileBanner run={selectedRun} onOpenTask={onOpenTask} />
              )}

              {showStaleDetailBanner && (
                <div
                  className="bots-banner"
                  data-tone={selectedRunError ? "danger" : "warning"}
                  data-testid="bot-run-stale-detail-banner"
                  role="alert"
                >
                  <AlertTriangle size={14} aria-hidden="true" />
                  <div className="bots-banner-body">
                    <span>
                      {selectedRunError && selectedRunIsStale
                        ? t("bots.chat.staleDetailErrorBanner", {
                            error: formatBotActionError(selectedRunError, t),
                          })
                        : selectedRunError
                          ? t("bots.chat.detailLoadErrorBanner", {
                              error: formatBotActionError(selectedRunError, t),
                            })
                          : t("bots.chat.staleDetailExhaustedBanner")}
                    </span>
                    <div>
                      <Button
                        type="button"
                        variant="default"
                        disabled={loadingDetail}
                        onClick={() =>
                          void loadRunDetail(selectedRun.id).catch(
                            () => undefined,
                          )
                        }
                      >
                        <RefreshCw
                          size={12}
                          className={
                            loadingDetail ? "bots-spin-icon" : undefined
                          }
                          aria-hidden="true"
                        />
                        <span>{t("bots.chat.retryLoadDetail")}</span>
                      </Button>
                    </div>
                  </div>
                </div>
              )}

              {actionError && (
                <div className="bots-banner" data-tone="danger" role="alert">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <div className="bots-banner-body">
                    <span>{formatBotActionError(actionError, t)}</span>
                    {actionError.reasonCode === "revisionMismatch" && (
                      <Button
                        type="button"
                        variant="default"
                        onClick={() => void loadRunDetail(selectedRun.id)}
                      >
                        <RefreshCw size={12} aria-hidden="true" />
                        <span>{t("bots.chat.refreshRun")}</span>
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {/* Metadata */}
              <div className="bots-detail-card">
                <h3>{t("bots.runs.sectionMeta")}</h3>
                <dl className="bots-kv-grid">
                  <div>
                    <dt>{t("bots.runs.requestIdLabel")}</dt>
                    <dd className="bots-mono">{selectedRun.requestId}</dd>
                  </div>
                  <div>
                    <dt>{t("bots.runs.profileRevLabel")}</dt>
                    <dd className="bots-mono">
                      r{selectedRun.profileRevision}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("bots.runs.memoryRevLabel")}</dt>
                    <dd className="bots-mono">
                      {selectedRun.memoryRevision.slice(0, 12)}
                    </dd>
                  </div>
                  <div>
                    <dt>
                      {t("bots.chat.baseCommitLabel", {
                        branch: selectedRun.baseBranch ?? "HEAD",
                        commit: shortCommit(selectedRun.baseCommit),
                      })}
                    </dt>
                    <dd>{t("bots.chat.baselineNotice")}</dd>
                  </div>
                </dl>
              </div>

              {/* Plan confirmation or snapshot */}
              {selectedRun.status === "awaitingPlan" &&
              selectedRun.plan &&
              !isSelectedPlanActionBlocked ? (
                <BotPlanConfirmCard
                  profile={profile}
                  summary={summary}
                  run={selectedRun}
                  providers={providers}
                />
              ) : selectedRun.plan ? (
                <div className="bots-detail-card">
                  <h3>{t("bots.runs.sectionPlan")}</h3>
                  {selectedRun.plan.confirmedAt != null && (
                    <p className="bots-field-hint">
                      {t("bots.plan.confirmedAt", {
                        time: formatDateTime(
                          selectedRun.plan.confirmedAt,
                          {
                            year: "numeric",
                            month: "short",
                            day: "numeric",
                            hour: "2-digit",
                            minute: "2-digit",
                            hourCycle: "h23",
                          },
                          locale,
                        ),
                      })}
                    </p>
                  )}
                  <ol className="bots-plan-snapshot-list">
                    {selectedRun.plan.items.map((item) => (
                      <li key={item.id} className="bots-plan-snapshot-item">
                        <div className="bots-plan-snapshot-head">
                          <strong>{item.title}</strong>
                          <span className="bots-muted">
                            {formatBotTarget(item.resolvedTarget, providers)}
                          </span>
                        </div>
                        <p className="bots-field-hint">{item.prompt}</p>
                      </li>
                    ))}
                  </ol>
                </div>
              ) : null}

              {/* Steps */}
              <div className="bots-detail-card">
                <h3>{t("bots.runs.sectionSteps")}</h3>
                <BotStepList
                  steps={selectedRun.steps}
                  providers={providers}
                  onOpenTask={onOpenTask}
                  onSendExcerptToMemory={onSendExcerptToMemory}
                  canSendToMemory={canSendToMemory}
                />
              </div>

              {/* Execution Result & Usage */}
              {selectedRun.result && (
                <div className="bots-detail-card">
                  <h3>{t("bots.runs.sectionResult")}</h3>
                  <dl className="bots-kv-grid">
                    <div>
                      <dt>{t("bots.runs.resultOutcomeLabel")}</dt>
                      <dd>{t(outcomeLabelKey(selectedRun.result.outcome))}</dd>
                    </div>
                    <div>
                      <dt>{t("bots.runs.verificationLabel")}</dt>
                      <dd>
                        <BotVerificationBadge
                          status={selectedRun.result.verificationStatus}
                          hasEvidence={
                            selectedRun.result.hasVerificationEvidence
                          }
                        />
                      </dd>
                    </div>
                    <div>
                      <dt>{t("bots.runs.usageLabel")}</dt>
                      <dd>
                        {t("bots.usage.tokensSummary", {
                          total: formatNumber(
                            selectedRun.result.usage.totalTokens,
                            undefined,
                            locale,
                          ),
                          input: formatNumber(
                            selectedRun.result.usage.inputTokens,
                            undefined,
                            locale,
                          ),
                          output: formatNumber(
                            selectedRun.result.usage.outputTokens,
                            undefined,
                            locale,
                          ),
                        })}{" "}
                        ·{" "}
                        {t(
                          usageCompletenessLabelKey(
                            selectedRun.result.usage.completeness,
                          ),
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt>{t("bots.runs.diffLabel")}</dt>
                      <dd className="bots-mono">
                        {t("bots.chat.diffStats", {
                          files: selectedRun.result.diffStats.files,
                          additions: selectedRun.result.diffStats.additions,
                          deletions: selectedRun.result.diffStats.deletions,
                        })}
                      </dd>
                    </div>
                  </dl>
                  <p className="bots-field-hint">
                    {selectedRun.result.verificationStatus === "unverified"
                      ? t("bots.verification.unverifiedDefaultNote")
                      : (selectedRun.result.verificationNote ?? "")}
                  </p>
                </div>
              )}

              {/* Separate Manual Acceptance Record */}
              <div className="bots-detail-card">
                <h3>{t("bots.runs.sectionAcceptance")}</h3>
                {selectedRun.acceptedAt != null ? (
                  <p className="bots-accepted-badge">
                    <CheckCheck size={14} aria-hidden="true" />
                    <span>
                      {t("bots.chat.acceptedRecord", {
                        time: formatDateTime(
                          selectedRun.acceptedAt,
                          {
                            year: "numeric",
                            month: "short",
                            day: "numeric",
                            hour: "2-digit",
                            minute: "2-digit",
                            hourCycle: "h23",
                          },
                          locale,
                        ),
                      })}
                    </span>
                  </p>
                ) : selectedRun.status === "review" ? (
                  <div className="bots-accept-group">
                    <Button
                      type="button"
                      variant="primary"
                      disabled={Boolean(acceptingRunIds[selectedRun.id])}
                      onClick={() => void handleAccept(selectedRun)}
                    >
                      <CheckCheck size={13} aria-hidden="true" />
                      <span>
                        {acceptingRunIds[selectedRun.id]
                          ? t("bots.chat.accepting")
                          : t("bots.chat.acceptRun")}
                      </span>
                    </Button>
                    <p className="bots-field-hint">
                      {t("bots.chat.acceptHint")}
                    </p>
                  </div>
                ) : (
                  <p className="bots-field-hint">
                    {t("bots.runs.notAcceptedYet")}
                  </p>
                )}
              </div>
            </div>
          </ScrollArea>
        )}
      </section>
    </section>
  );
}
