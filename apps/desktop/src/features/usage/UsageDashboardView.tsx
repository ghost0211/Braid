import type {
  ProviderUsage,
  UsageCycleRecord,
  UsageDailyPoint,
  UsageSubscription,
} from "@braid/protocol-ts";
import { BarChart3, Copy, Download, Plus, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  Button,
  Chip,
  Dialog,
  IconButton,
  Input,
  ProviderDot,
  Skeleton,
  Switch,
  toast,
  WorkspaceHeader,
} from "../../components/ui";
import { formatDateTime, formatNumber, useI18n } from "../../i18n";
import { useProvidersStore } from "../../stores/providers";
import {
  formatLocalIsoDate,
  type UsageRangePreset,
  useUsageAnalyticsStore,
} from "../../stores/usage-analytics";
import { computeCacheHitRate, formatTokens } from "./ContextWindowRing";
import { QualityTelemetrySection } from "./QualityTelemetrySection";
import { QuotaCycleDialog } from "./QuotaCycleDialog";
import {
  ArchiveCycleDialog,
  CurrentCyclesSection,
  HistoryCyclesSection,
  recordDisplayName,
} from "./QuotaCycleSections";
import {
  type CycleGapSuggestion,
  detectCycleGaps,
  runExclusiveCycleSync,
  type SyncCycleOutcome,
  syncCycleWithRollover,
} from "./quota-cycle-rollover";
import {
  buildNextCycle,
  draftFromSubscription,
  MS_PER_MINUTE,
} from "./quota-cycle-utils";
import {
  SubscriptionDialog,
  type SubscriptionPresetKey,
} from "./SubscriptionDialog";
import {
  buildUsageCsv,
  buildUsageSummaryMarkdown,
  formatSourceLabel,
} from "./usage-export";
import {
  cycleShortLabel,
  formatProviderName,
  providerColorVar,
  providerIdsForSubscription,
  subscriptionProviderLabel,
} from "./usage-shared";
import { useManualProviderUsageRefresh } from "./useProviderUsageRefresh";
import "./usage-dashboard.css";

function DailyStackedChart({
  daily,
  providersOrder,
}: {
  daily: readonly UsageDailyPoint[];
  providersOrder: readonly string[];
}) {
  const { locale, t } = useI18n();
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  const hasData = daily.some((point) => point.totalTokens > 0);
  const maxTokens = useMemo(
    () => Math.max(1, ...daily.map((point) => point.totalTokens)),
    [daily],
  );

  const legendProviders = useMemo(() => {
    const totals = new Map<string, number>();
    for (const day of daily) {
      for (const [provider, tokens] of Object.entries(day.byProvider)) {
        if (tokens > 0) {
          totals.set(provider, (totals.get(provider) ?? 0) + tokens);
        }
      }
    }
    const ordered = providersOrder.filter((p) => (totals.get(p) ?? 0) > 0);
    for (const p of totals.keys()) {
      if (!ordered.includes(p)) ordered.push(p);
    }
    return ordered.map((provider) => ({
      provider,
      tokens: totals.get(provider) ?? 0,
    }));
  }, [daily, providersOrder]);

  if (!hasData) {
    return (
      <div className="usage-chart-empty">
        {t("usage.dashboard.chart.empty")}
      </div>
    );
  }

  const width = 880;
  const height = 216;
  const padLeft = 56;
  const padRight = 16;
  const padTop = 14;
  const padBottom = 28;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const count = Math.max(1, daily.length);
  const slotW = plotW / count;
  const barW = Math.max(4, Math.min(28, slotW * 0.68));
  const labelStride = Math.max(1, Math.ceil(count / 10));

  const hoveredPoint =
    hoveredIndex !== null && hoveredIndex < daily.length
      ? daily[hoveredIndex]
      : null;

  return (
    <div className="usage-chart-wrap">
      <div className="usage-chart-legend">
        {legendProviders.map(({ provider, tokens }) => (
          <div key={provider} className="usage-legend-item">
            <span
              className="usage-legend-swatch"
              style={{ background: providerColorVar(provider) }}
              aria-hidden="true"
            />
            <span className="usage-legend-name">
              {formatProviderName(provider)}
            </span>
            <span className="usage-legend-val">{formatTokens(tokens)}</span>
          </div>
        ))}
      </div>

      <div className="usage-chart-stage">
        <svg
          className="usage-chart-svg"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={t("usage.dashboard.chart.aria")}
          onMouseMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            if (rect.width <= 0) return;
            const svgX = ((event.clientX - rect.left) / rect.width) * width;
            if (svgX < padLeft || svgX > width - padRight) {
              setHoveredIndex(null);
              return;
            }
            const idx = Math.min(
              daily.length - 1,
              Math.max(0, Math.floor((svgX - padLeft) / slotW)),
            );
            setHoveredIndex(idx);
          }}
          onMouseLeave={() => setHoveredIndex(null)}
        >
          {[0, 0.5, 1].map((ratio) => {
            const y = padTop + plotH * (1 - ratio);
            const value = Math.round(maxTokens * ratio);
            return (
              <g key={ratio}>
                <line
                  x1={padLeft}
                  x2={width - padRight}
                  y1={y}
                  y2={y}
                  className="usage-chart-gridline"
                />
                <text
                  x={padLeft - 8}
                  y={y + 4}
                  textAnchor="end"
                  className="usage-chart-axis-text"
                >
                  {ratio === 0 ? "0" : formatTokens(value)}
                </text>
              </g>
            );
          })}

          {daily.map((day, idx) => {
            const xCenter = padLeft + slotW * (idx + 0.5);
            const barX = xCenter - barW / 2;
            const isHovered = hoveredIndex === idx;
            let cursorY = padTop + plotH;

            const segments = legendProviders
              .map(({ provider }) => ({
                provider,
                tokens: day.byProvider[provider] ?? 0,
              }))
              .filter((seg) => seg.tokens > 0);

            return (
              <g key={day.date} className="usage-chart-col">
                <rect
                  x={padLeft + slotW * idx}
                  y={padTop}
                  width={slotW}
                  height={plotH}
                  className={
                    isHovered
                      ? "usage-chart-hit usage-chart-hit--active"
                      : "usage-chart-hit"
                  }
                />
                {segments.map((seg) => {
                  const segH = Math.max(1.5, (seg.tokens / maxTokens) * plotH);
                  const y = Math.max(padTop, cursorY - segH);
                  const actualH = Math.max(0, cursorY - y);
                  cursorY = y;
                  return (
                    <rect
                      key={seg.provider}
                      x={barX}
                      y={y}
                      width={barW}
                      height={actualH}
                      rx={1.5}
                      style={{ fill: providerColorVar(seg.provider) }}
                    />
                  );
                })}
                {(idx % labelStride === 0 || idx === daily.length - 1) && (
                  <text
                    x={xCenter}
                    y={height - 8}
                    textAnchor="middle"
                    className="usage-chart-axis-text"
                  >
                    {day.date.slice(5)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>

        {hoveredPoint && (
          <div className="usage-chart-tooltip" role="status">
            <div className="usage-chart-tooltip-head">
              <strong>{hoveredPoint.date}</strong>
              <span>
                {t("usage.dashboard.chart.tooltipTurns", {
                  turns: formatNumber(
                    hoveredPoint.turnCount,
                    undefined,
                    locale,
                  ),
                  tokens: formatTokens(hoveredPoint.totalTokens),
                })}
              </span>
            </div>
            {Object.keys(hoveredPoint.byProvider).length > 0 && (
              <div className="usage-chart-tooltip-providers">
                {Object.entries(hoveredPoint.byProvider)
                  .sort((a, b) => b[1] - a[1])
                  .map(([provider, tokens]) => (
                    <span key={provider} className="usage-chart-tooltip-chip">
                      <span
                        className="usage-legend-swatch"
                        style={{ background: providerColorVar(provider) }}
                        aria-hidden="true"
                      />
                      {formatProviderName(provider)}: {formatTokens(tokens)}
                    </span>
                  ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function errorMessage(err: unknown, fallback: string): string {
  return err && typeof err === "object" && "message" in err
    ? String((err as { message: unknown }).message)
    : fallback;
}

/** Main Usage Analytics & Quota Cycles dashboard view. */
export function UsageDashboardView() {
  const { locale, t } = useI18n();
  const {
    preset,
    customStartDate,
    customEndDate,
    includeExternalLogs,
    mergeRemoteProviders,
    report,
    subscriptions,
    cycles,
    loading,
    saving,
    error,
    loadReport,
    loadCycles,
    setPreset,
    setCustomRange,
    setIncludeExternalLogs,
    setMergeRemoteProviders,
    saveSubscription,
    deleteSubscription,
    saveCycle,
    deleteCycle,
    estimateCycleTokens,
    observedCycleQuota,
  } = useUsageAnalyticsStore();

  const usageByProvider = useProvidersStore((state) => state.usage);
  const {
    refreshing: syncingQuota,
    refreshAll,
    refreshFor,
  } = useManualProviderUsageRefresh();

  const [syncingAllCycles, setSyncingAllCycles] = useState(false);
  const [syncingCycleIds, setSyncingCycleIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const [subDialogOpen, setSubDialogOpen] = useState(false);
  const [editingSub, setEditingSub] = useState<UsageSubscription | null>(null);
  const [initialPreset, setInitialPreset] =
    useState<SubscriptionPresetKey | null>(null);
  const [cycleDialogOpen, setCycleDialogOpen] = useState(false);
  const [editingCycle, setEditingCycle] = useState<UsageCycleRecord | null>(
    null,
  );
  const [cycleDraft, setCycleDraft] = useState<UsageCycleRecord | null>(null);
  const [cycleHistoryMode, setCycleHistoryMode] = useState(false);
  const [cycleAutoFillOnOpen, setCycleAutoFillOnOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<UsageCycleRecord | null>(
    null,
  );
  const [archiveTarget, setArchiveTarget] = useState<UsageCycleRecord | null>(
    null,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    void loadReport().catch(() => undefined);
    void loadCycles().catch(() => undefined);
  }, [loadReport, loadCycles]);

  useEffect(() => {
    const timer = window.setInterval(
      () => setNowMs(Date.now()),
      MS_PER_MINUTE / 2,
    );
    return () => window.clearInterval(timer);
  }, []);

  const currentCycles = useMemo(
    () =>
      cycles
        .filter((record) => record.status === "active")
        .sort((a, b) => a.periodEndMs - b.periodEndMs),
    [cycles],
  );
  const historyCycles = useMemo(
    () => cycles.filter((record) => record.status !== "active"),
    [cycles],
  );
  const cycleGaps = useMemo(
    () => detectCycleGaps(subscriptions, cycles, locale),
    [subscriptions, cycles, locale],
  );

  function openAddSubscription(presetKey: SubscriptionPresetKey | null = null) {
    setEditingSub(null);
    setInitialPreset(presetKey);
    setSubDialogOpen(true);
  }

  function openEditSubscription(sub: UsageSubscription) {
    setEditingSub(sub);
    setInitialPreset(null);
    setSubDialogOpen(true);
  }

  function openAddCycle(sub?: UsageSubscription) {
    setEditingCycle(null);
    setCycleHistoryMode(false);
    setCycleAutoFillOnOpen(false);
    setCycleDraft(
      sub
        ? draftFromSubscription(
            sub,
            cycleShortLabel(sub, locale),
            subscriptionProviderLabel(sub),
            Date.now(),
          )
        : null,
    );
    setCycleDialogOpen(true);
  }

  function openAddHistory() {
    setEditingCycle(null);
    setCycleDraft(null);
    setCycleHistoryMode(true);
    setCycleAutoFillOnOpen(false);
    setCycleDialogOpen(true);
  }

  function openBackfillGap(gap: CycleGapSuggestion) {
    setEditingCycle(null);
    setCycleDraft(gap.draft);
    setCycleHistoryMode(true);
    setCycleAutoFillOnOpen(true);
    setCycleDialogOpen(true);
  }

  function openEditCycle(record: UsageCycleRecord) {
    setEditingCycle(record);
    setCycleDraft(null);
    setCycleHistoryMode(record.status !== "active");
    setCycleAutoFillOnOpen(false);
    setCycleDialogOpen(true);
  }

  async function handleSaveSubscription(sub: UsageSubscription) {
    await saveSubscription(sub);
    toast(t("usage.dashboard.toast.subSaved"), "info");
  }

  async function handleDeleteSubscription(sub: UsageSubscription) {
    try {
      await deleteSubscription(sub.id);
      toast(t("usage.dashboard.toast.subDeleted"), "info");
    } catch (err) {
      toast(errorMessage(err, t("common.operationFailedRetry")), "error");
    }
  }

  async function handleSaveCycle(record: UsageCycleRecord) {
    await saveCycle(record);
    toast(t("usage.cycle.toast.saved"), "info");
  }

  async function handleDeleteCycle(record: UsageCycleRecord) {
    try {
      await deleteCycle(record.id);
      setDeleteTarget(null);
      toast(t("usage.cycle.toast.deleted"), "info");
    } catch (err) {
      toast(errorMessage(err, t("common.operationFailedRetry")), "error");
    }
  }

  async function handleRefreshLiveForSubscription(
    sub: UsageSubscription,
  ): Promise<Record<string, ProviderUsage | null>> {
    const allProviders = useProvidersStore.getState().providers;
    const targetIds = providerIdsForSubscription(sub, allProviders);
    if (targetIds.length > 0) {
      await refreshFor(targetIds, `cycle-sub:${sub.id}`, {
        skipPassiveCycleSync: true,
      });
    }
    return useProvidersStore.getState().usage;
  }

  async function syncSingleCycleRecord(
    record: UsageCycleRecord,
    sub: UsageSubscription,
    usageSnapshot: Record<string, ProviderUsage | null>,
  ): Promise<SyncCycleOutcome> {
    return runExclusiveCycleSync(() =>
      syncCycleWithRollover(record, sub, usageSnapshot, {
        saveCycle,
        estimateCycleTokens,
        observedCycleQuota,
        estimateOnSameWindow: true,
        locale,
      }),
    );
  }

  async function handleSyncCycle(record: UsageCycleRecord) {
    const sub = subscriptions.find((item) => item.id === record.subscriptionId);
    if (!sub) return;
    setSyncingCycleIds((prev) => {
      const next = new Set(prev);
      next.add(record.id);
      return next;
    });
    try {
      const freshUsage = await handleRefreshLiveForSubscription(sub);
      const outcome = await syncSingleCycleRecord(record, sub, freshUsage);
      toast(
        t(
          outcome.rolledOver
            ? "usage.cycle.toast.rolledOver"
            : "usage.cycle.toast.cycleSynced",
        ),
        "info",
      );
    } catch (err) {
      toast(errorMessage(err, t("common.operationFailedRetry")), "error");
    } finally {
      setSyncingCycleIds((prev) => {
        if (!prev.has(record.id)) return prev;
        const next = new Set(prev);
        next.delete(record.id);
        return next;
      });
    }
  }

  async function syncAllCurrentCycles(announceEmptyAsQuotaOnly: boolean) {
    if (syncingAllCycles) return;
    setSyncingAllCycles(true);
    try {
      await refreshAll({ skipPassiveCycleSync: true });
      const freshUsage = useProvidersStore.getState().usage;
      const targets = currentCycles
        .map((record) => ({
          record,
          sub: subscriptions.find((item) => item.id === record.subscriptionId),
        }))
        .filter(
          (
            entry,
          ): entry is { record: UsageCycleRecord; sub: UsageSubscription } =>
            Boolean(entry.sub),
        );
      if (targets.length === 0) {
        toast(
          t(
            announceEmptyAsQuotaOnly
              ? "usage.dashboard.toast.quotaSynced"
              : "usage.cycle.toast.noLinkedCycles",
          ),
          "info",
        );
        return;
      }
      let synced = 0;
      let rolled = 0;
      for (const { record, sub } of targets) {
        try {
          const outcome = await syncSingleCycleRecord(record, sub, freshUsage);
          synced += 1;
          if (outcome.rolledOver) rolled += 1;
        } catch {
          // Continue syncing remaining cycles if one subscription fails.
        }
      }
      if (synced > 0) {
        toast(
          rolled > 0
            ? t("usage.cycle.toast.allSyncedWithRollover", {
                count: synced,
                rolled,
              })
            : t("usage.cycle.toast.allSynced", { count: synced }),
          "info",
        );
      } else {
        toast(t("common.operationFailedRetry"), "error");
      }
    } catch {
      toast(t("common.operationFailedRetry"), "error");
    } finally {
      setSyncingAllCycles(false);
    }
  }

  async function handleArchive(
    reason: "naturalRefresh" | "earlyReset" | "subscriptionEnded",
    openNext: boolean,
  ) {
    const record = archiveTarget;
    if (!record) return;
    const now = Date.now();
    const endedAtMs =
      reason === "naturalRefresh"
        ? Math.max(record.periodStartMs, Math.min(now, record.periodEndMs))
        : Math.max(record.periodStartMs, now);
    try {
      const archived = await saveCycle({
        ...record,
        status: reason,
        endedAtMs,
      });
      if (openNext) {
        const span = Math.max(
          MS_PER_MINUTE,
          record.periodEndMs - record.periodStartMs,
        );
        let nextStart =
          reason === "naturalRefresh" && record.periodEndMs <= now
            ? record.periodEndMs + 1
            : now;
        if (nextStart + span <= now) nextStart = now;
        await saveCycle(buildNextCycle(archived, nextStart));
      }
      setArchiveTarget(null);
      toast(t("usage.cycle.toast.archived"), "info");
    } catch (err) {
      toast(errorMessage(err, t("common.operationFailedRetry")), "error");
    }
  }

  async function handleSyncQuota() {
    await syncAllCurrentCycles(true);
  }

  async function handleCopyMarkdown() {
    if (!report) return;
    const md = buildUsageSummaryMarkdown(report, cycles, locale);
    try {
      if (!navigator.clipboard?.writeText) {
        toast(t("info.clipboardUnsupported"), "error");
        return;
      }
      await navigator.clipboard.writeText(md);
      toast(t("usage.dashboard.toast.markdownCopied"), "info");
    } catch {
      toast(t("common.copyFailed"), "error");
    }
  }

  function handleExportCsv() {
    if (!report) return;
    const csv = buildUsageCsv(report, cycles);
    const startDate =
      report.daily[0]?.date ?? formatLocalIsoDate(new Date(report.fromMs));
    const endDate =
      report.daily[report.daily.length - 1]?.date ??
      formatLocalIsoDate(new Date(report.toMs));
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `braid-usage-${startDate}-to-${endDate}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast(t("usage.dashboard.toast.csvExported"), "info");
  }

  const rangeButtons: ReadonlyArray<{
    id: Exclude<UsageRangePreset, "custom">;
    label: string;
  }> = [
    { id: "thisMonth", label: t("usage.dashboard.range.thisMonth") },
    { id: "lastMonth", label: t("usage.dashboard.range.lastMonth") },
    { id: "last7Days", label: t("usage.dashboard.range.last7Days") },
    { id: "last30Days", label: t("usage.dashboard.range.last30Days") },
  ];

  const reportStartDate =
    report?.daily[0]?.date ??
    (report ? formatLocalIsoDate(new Date(report.fromMs)) : customStartDate);
  const reportEndDate =
    report?.daily[report.daily.length - 1]?.date ??
    (report ? formatLocalIsoDate(new Date(report.toMs)) : customEndDate);
  const generatedLabel = report
    ? formatDateTime(
        report.generatedAt,
        {
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        },
        locale,
      )
    : "";

  const cacheHitRate = report
    ? computeCacheHitRate(report.totals.inputTokens, report.totals.cachedTokens)
    : null;
  const enabledSubCount = useMemo(
    () => subscriptions.filter((sub) => sub.enabled).length,
    [subscriptions],
  );
  const providersOrder = useMemo(
    () => (report ? report.byProvider.map((item) => item.provider) : []),
    [report],
  );
  const totalTokensForShare = Math.max(1, report?.totals.totalTokens ?? 0);

  return (
    <div className="usage-dashboard">
      <WorkspaceHeader
        className="usage-header"
        icon={<BarChart3 size={16} aria-hidden="true" />}
        title={t("usage.dashboard.title")}
        actions={
          <>
            <Button
              variant="ghost"
              disabled={syncingQuota || syncingAllCycles}
              onClick={() => void handleSyncQuota()}
            >
              <RefreshCw
                size={13}
                className={
                  syncingQuota || syncingAllCycles
                    ? "account-quota-spin"
                    : undefined
                }
                aria-hidden="true"
              />
              <span>
                {syncingQuota || syncingAllCycles
                  ? t("usage.dashboard.action.syncingQuota")
                  : t("usage.dashboard.action.syncQuota")}
              </span>
            </Button>
            <Button onClick={() => openAddSubscription(null)}>
              <Plus size={13} aria-hidden="true" />
              <span>{t("usage.dashboard.action.addSubscription")}</span>
            </Button>
            <Button variant="primary" onClick={() => openAddCycle()}>
              <Plus size={13} aria-hidden="true" />
              <span>{t("usage.dashboard.action.addCycle")}</span>
            </Button>
            <span className="usage-header-divider" aria-hidden="true" />
            <IconButton
              label={t("usage.dashboard.action.copyMarkdown")}
              disabled={!report}
              onClick={() => void handleCopyMarkdown()}
            >
              <Copy size={14} aria-hidden="true" />
            </IconButton>
            <IconButton
              label={t("usage.dashboard.action.exportCsv")}
              disabled={!report}
              onClick={handleExportCsv}
            >
              <Download size={14} aria-hidden="true" />
            </IconButton>
          </>
        }
      />

      <div className="usage-scroll">
        <div className="usage-body">
          <p className="usage-subtitle">{t("usage.dashboard.subtitle")}</p>

          <div className="usage-toolbar">
            <fieldset
              className="usage-range-group"
              aria-label={t("usage.dashboard.rangeAria")}
            >
              {rangeButtons.map((btn) => (
                <button
                  key={btn.id}
                  type="button"
                  className="usage-range-btn"
                  aria-pressed={preset === btn.id}
                  data-active={preset === btn.id || undefined}
                  onClick={() => void setPreset(btn.id)}
                >
                  {btn.label}
                </button>
              ))}
              <button
                type="button"
                className="usage-range-btn"
                aria-pressed={preset === "custom"}
                data-active={preset === "custom" || undefined}
                onClick={() =>
                  void setCustomRange(customStartDate, customEndDate)
                }
              >
                {t("usage.dashboard.range.custom")}
              </button>
            </fieldset>

            {preset === "custom" && (
              <div className="usage-custom-dates">
                <Input
                  type="date"
                  aria-label={t("usage.dashboard.range.startDate")}
                  value={customStartDate}
                  onChange={(event) =>
                    void setCustomRange(event.target.value, customEndDate)
                  }
                />
                <span className="usage-date-sep" aria-hidden="true">
                  ~
                </span>
                <Input
                  type="date"
                  aria-label={t("usage.dashboard.range.endDate")}
                  value={customEndDate}
                  onChange={(event) =>
                    void setCustomRange(customStartDate, event.target.value)
                  }
                />
              </div>
            )}

            <div className="usage-toggles">
              <div className="usage-toggle-item">
                <Switch
                  id="usage-toggle-external"
                  checked={includeExternalLogs}
                  aria-label={t("usage.dashboard.toggle.externalLogs")}
                  onCheckedChange={(checked) =>
                    void setIncludeExternalLogs(checked)
                  }
                />
                <label htmlFor="usage-toggle-external">
                  {t("usage.dashboard.toggle.externalLogs")}
                </label>
              </div>
              <div className="usage-toggle-item">
                <Switch
                  id="usage-toggle-merge"
                  checked={mergeRemoteProviders}
                  aria-label={t("usage.dashboard.toggle.mergeRemote")}
                  onCheckedChange={(checked) =>
                    void setMergeRemoteProviders(checked)
                  }
                />
                <label htmlFor="usage-toggle-merge">
                  {t("usage.dashboard.toggle.mergeRemote")}
                </label>
              </div>
            </div>
          </div>

          {error && !loading && (
            <div className="usage-error-banner" role="alert">
              <span>{t("usage.dashboard.errorLoad", { error })}</span>
              <Button onClick={() => void loadReport()}>
                {t("common.retry")}
              </Button>
            </div>
          )}

          {loading && !report ? (
            <div
              className="usage-loading"
              role="status"
              aria-label={t("common.loading")}
            >
              <Skeleton />
              <Skeleton />
              <Skeleton />
            </div>
          ) : (
            <div className="usage-content">
              {report && (
                <>
                  <section className="usage-meta">
                    <span>
                      {t("usage.dashboard.meta.period", {
                        start: reportStartDate,
                        end: reportEndDate,
                      })}
                    </span>
                    <span className="usage-meta-dot" aria-hidden="true">
                      ·
                    </span>
                    <span>
                      {t("usage.dashboard.meta.generatedAt", {
                        time: generatedLabel,
                      })}
                    </span>
                    <span className="usage-meta-method">
                      {t("usage.dashboard.meta.methodology")}
                    </span>
                  </section>

                  <section
                    className="usage-kpi-grid"
                    aria-label={t("usage.dashboard.title")}
                  >
                    <article className="usage-kpi-card">
                      <span className="usage-kpi-label">
                        {t("usage.dashboard.kpi.totalTokens")}
                      </span>
                      <strong className="usage-kpi-value">
                        {formatTokens(report.totals.totalTokens)}
                      </strong>
                      <span className="usage-kpi-sub">
                        {t("usage.dashboard.kpi.tokenBreakdown", {
                          input: formatTokens(report.totals.inputTokens),
                          cached: formatTokens(report.totals.cachedTokens),
                          output: formatTokens(report.totals.outputTokens),
                        })}
                      </span>
                    </article>

                    <article className="usage-kpi-card">
                      <span className="usage-kpi-label">
                        {t("usage.dashboard.kpi.cacheHitRate")}
                      </span>
                      <strong className="usage-kpi-value">
                        {cacheHitRate !== null
                          ? `${cacheHitRate.toFixed(1)}%`
                          : "—"}
                      </strong>
                      <span className="usage-kpi-sub">
                        {t("usage.dashboard.kpi.cacheHitDetail", {
                          cached: formatTokens(report.totals.cachedTokens),
                          input: formatTokens(report.totals.inputTokens),
                        })}
                      </span>
                    </article>

                    <article className="usage-kpi-card">
                      <span className="usage-kpi-label">
                        {t("usage.dashboard.kpi.turnsAndDays")}
                      </span>
                      <strong className="usage-kpi-value">
                        {formatNumber(
                          report.totals.turnCount,
                          undefined,
                          locale,
                        )}
                      </strong>
                      <span className="usage-kpi-sub">
                        {t("usage.dashboard.kpi.turnsDetail", {
                          turns: formatNumber(
                            report.totals.turnCount,
                            undefined,
                            locale,
                          ),
                          tasks: formatNumber(
                            report.totals.taskCount,
                            undefined,
                            locale,
                          ),
                          days: formatNumber(
                            report.totals.activeDays,
                            undefined,
                            locale,
                          ),
                        })}
                      </span>
                    </article>

                    <article className="usage-kpi-card">
                      <span className="usage-kpi-label">
                        {t("usage.dashboard.kpi.tracked")}
                      </span>
                      <strong className="usage-kpi-value">
                        {formatNumber(enabledSubCount, undefined, locale)}
                      </strong>
                      <span className="usage-kpi-sub">
                        {t("usage.dashboard.kpi.trackedDetail", {
                          active: currentCycles.length,
                          archived: historyCycles.length,
                        })}
                      </span>
                    </article>
                  </section>
                </>
              )}

              <CurrentCyclesSection
                cycles={currentCycles}
                subscriptions={subscriptions}
                liveUsage={usageByProvider}
                nowMs={nowMs}
                syncingAll={syncingQuota || syncingAllCycles}
                syncingCycleIds={syncingCycleIds}
                onAddCycle={openAddCycle}
                onAddSubscription={() => openAddSubscription(null)}
                onEditSubscription={openEditSubscription}
                onDeleteSubscription={(sub) =>
                  void handleDeleteSubscription(sub)
                }
                onEditCycle={openEditCycle}
                onArchiveCycle={setArchiveTarget}
                onDeleteCycle={setDeleteTarget}
                onSyncCycle={(record) => void handleSyncCycle(record)}
                onSyncAllCycles={() => void syncAllCurrentCycles(false)}
              />

              <HistoryCyclesSection
                cycles={historyCycles}
                subscriptions={subscriptions}
                gaps={cycleGaps}
                onBackfillGap={openBackfillGap}
                onAddHistory={openAddHistory}
                onEditCycle={openEditCycle}
                onDeleteCycle={setDeleteTarget}
              />

              {report && (
                <>
                  <section className="usage-section">
                    <div className="usage-section-head">
                      <div>
                        <h2>{t("usage.dashboard.section.dailyTrend")}</h2>
                        <p>{t("usage.dashboard.section.dailyTrendHint")}</p>
                      </div>
                    </div>
                    <div className="usage-panel-card">
                      <DailyStackedChart
                        daily={report.daily}
                        providersOrder={providersOrder}
                      />
                    </div>
                  </section>

                  <div className="usage-tables-grid">
                    <section className="usage-section">
                      <div className="usage-section-head">
                        <h2>{t("usage.dashboard.section.models")}</h2>
                      </div>
                      <div className="usage-panel-card usage-table-scroll">
                        {report.byModel.length === 0 ? (
                          <div className="usage-table-empty">
                            {t("usage.dashboard.table.empty")}
                          </div>
                        ) : (
                          <table className="usage-table">
                            <thead>
                              <tr>
                                <th scope="col">
                                  {t("usage.dashboard.table.model")}
                                </th>
                                <th scope="col">
                                  {t("usage.dashboard.table.provider")}
                                </th>
                                <th scope="col">
                                  {t("usage.dashboard.table.share")}
                                </th>
                                <th scope="col" className="usage-num">
                                  {t("usage.dashboard.table.input")}
                                </th>
                                <th scope="col" className="usage-num">
                                  {t("usage.dashboard.table.cached")}
                                </th>
                                <th scope="col" className="usage-num">
                                  {t("usage.dashboard.table.output")}
                                </th>
                                <th scope="col" className="usage-num">
                                  {t("usage.dashboard.table.total")}
                                </th>
                                <th scope="col" className="usage-num">
                                  {t("usage.dashboard.table.cacheHit")}
                                </th>
                                <th scope="col" className="usage-num">
                                  {t("usage.dashboard.table.turns")}
                                </th>
                              </tr>
                            </thead>
                            <tbody>
                              {report.byModel.map((row) => {
                                const share =
                                  (row.totals.totalTokens /
                                    totalTokensForShare) *
                                  100;
                                const hit = computeCacheHitRate(
                                  row.totals.inputTokens,
                                  row.totals.cachedTokens,
                                );
                                return (
                                  <tr key={`${row.provider}:${row.model}`}>
                                    <td
                                      className="usage-cell-model"
                                      title={row.model}
                                    >
                                      {row.model}
                                    </td>
                                    <td className="usage-cell-provider">
                                      <ProviderDot provider={row.provider} />
                                      <span>
                                        {formatProviderName(row.provider)}
                                      </span>
                                    </td>
                                    <td className="usage-cell-share">
                                      <div className="usage-share-bar">
                                        <span
                                          className="usage-share-fill"
                                          style={{
                                            width: `${Math.min(100, Math.max(2, share))}%`,
                                            background: providerColorVar(
                                              row.provider,
                                            ),
                                          }}
                                        />
                                      </div>
                                      <span className="usage-share-pct">
                                        {share.toFixed(1)}%
                                      </span>
                                    </td>
                                    <td className="usage-num">
                                      {formatTokens(row.totals.inputTokens)}
                                    </td>
                                    <td className="usage-num">
                                      {formatTokens(row.totals.cachedTokens)}
                                    </td>
                                    <td className="usage-num">
                                      {formatTokens(row.totals.outputTokens)}
                                    </td>
                                    <td className="usage-num usage-num--strong">
                                      {formatTokens(row.totals.totalTokens)}
                                    </td>
                                    <td className="usage-num">
                                      {hit !== null
                                        ? `${hit.toFixed(0)}%`
                                        : "—"}
                                    </td>
                                    <td className="usage-num">
                                      {formatNumber(
                                        row.totals.turnCount,
                                        undefined,
                                        locale,
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        )}
                      </div>
                    </section>

                    <section className="usage-section">
                      <div className="usage-section-head">
                        <h2>{t("usage.dashboard.section.workspaces")}</h2>
                      </div>
                      <div className="usage-panel-card usage-table-scroll">
                        {report.byWorkspace.length === 0 ? (
                          <div className="usage-table-empty">
                            {t("usage.dashboard.table.empty")}
                          </div>
                        ) : (
                          <table className="usage-table">
                            <thead>
                              <tr>
                                <th scope="col">
                                  {t("usage.dashboard.table.workspace")}
                                </th>
                                <th scope="col">
                                  {t("usage.dashboard.table.share")}
                                </th>
                                <th scope="col" className="usage-num">
                                  {t("usage.dashboard.table.input")}
                                </th>
                                <th scope="col" className="usage-num">
                                  {t("usage.dashboard.table.output")}
                                </th>
                                <th scope="col" className="usage-num">
                                  {t("usage.dashboard.table.total")}
                                </th>
                                <th scope="col" className="usage-num">
                                  {t("usage.dashboard.table.turns")}
                                </th>
                              </tr>
                            </thead>
                            <tbody>
                              {report.byWorkspace.map((row) => {
                                const share =
                                  (row.totals.totalTokens /
                                    totalTokensForShare) *
                                  100;
                                return (
                                  <tr key={row.workspaceId}>
                                    <td
                                      className="usage-cell-workspace"
                                      title={row.workspaceName}
                                    >
                                      {row.workspaceName}
                                    </td>
                                    <td className="usage-cell-share">
                                      <div className="usage-share-bar">
                                        <span
                                          className="usage-share-fill"
                                          style={{
                                            width: `${Math.min(100, Math.max(2, share))}%`,
                                          }}
                                        />
                                      </div>
                                      <span className="usage-share-pct">
                                        {share.toFixed(1)}%
                                      </span>
                                    </td>
                                    <td className="usage-num">
                                      {formatTokens(row.totals.inputTokens)}
                                    </td>
                                    <td className="usage-num">
                                      {formatTokens(row.totals.outputTokens)}
                                    </td>
                                    <td className="usage-num usage-num--strong">
                                      {formatTokens(row.totals.totalTokens)}
                                    </td>
                                    <td className="usage-num">
                                      {formatNumber(
                                        row.totals.turnCount,
                                        undefined,
                                        locale,
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        )}
                      </div>
                    </section>
                  </div>

                  <footer className="usage-sources-footer">
                    <span className="usage-sources-title">
                      {t("usage.dashboard.section.sources")}
                    </span>
                    <ul className="usage-sources-list">
                      {report.sources.map((src) => (
                        <li key={src.source} className="usage-source-item">
                          <span>
                            {t("usage.dashboard.source.item", {
                              name: formatSourceLabel(src.source, locale),
                              turns: formatNumber(
                                src.turnCount,
                                undefined,
                                locale,
                              ),
                              sessions: formatNumber(
                                src.sessionCount,
                                undefined,
                                locale,
                              ),
                              tokens: formatTokens(src.totalTokens),
                            })}
                          </span>
                          {src.deduplicatedSessions > 0 && (
                            <Chip className="usage-dedup-chip">
                              {t("usage.dashboard.source.dedup", {
                                count: src.deduplicatedSessions,
                              })}
                            </Chip>
                          )}
                        </li>
                      ))}
                    </ul>
                  </footer>
                </>
              )}

              <QualityTelemetrySection />
            </div>
          )}
        </div>
      </div>

      <SubscriptionDialog
        open={subDialogOpen}
        editing={editingSub}
        initialPreset={initialPreset}
        saving={saving}
        onOpenChange={setSubDialogOpen}
        onSave={handleSaveSubscription}
      />

      <QuotaCycleDialog
        open={cycleDialogOpen}
        editing={editingCycle}
        draft={cycleDraft}
        historyMode={cycleHistoryMode}
        autoFillOnOpen={cycleAutoFillOnOpen}
        subscriptions={subscriptions}
        liveUsage={usageByProvider}
        saving={saving}
        onOpenChange={setCycleDialogOpen}
        onSave={handleSaveCycle}
        onEstimate={estimateCycleTokens}
        onObservedQuota={observedCycleQuota}
        onRefreshLive={handleRefreshLiveForSubscription}
        onSyncRollover={handleSyncCycle}
      />

      <Dialog.Root
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <Dialog.Content className="usage-sub-dialog quota-archive-dialog">
          <Dialog.Title className="usage-sub-dialog-title">
            {t("usage.cycle.confirmTitle")}
          </Dialog.Title>
          <Dialog.Description className="usage-sub-dialog-desc">
            {t("usage.cycle.confirmDelete", {
              name: deleteTarget ? recordDisplayName(deleteTarget) : "",
              date: deleteTarget
                ? formatDateTime(deleteTarget.periodStartMs, undefined, locale)
                : "",
            })}
          </Dialog.Description>
          <div className="usage-sub-dialog-footer">
            <Button onClick={() => setDeleteTarget(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="danger"
              disabled={saving || !deleteTarget}
              onClick={() =>
                deleteTarget && void handleDeleteCycle(deleteTarget)
              }
            >
              {t("common.delete")}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
      <ArchiveCycleDialog
        open={archiveTarget !== null}
        record={archiveTarget}
        saving={saving}
        onOpenChange={(open) => {
          if (!open) setArchiveTarget(null);
        }}
        onConfirm={handleArchive}
      />
    </div>
  );
}
