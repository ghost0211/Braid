import type {
  AgentQualityReport,
  AgentRecommendation,
  TaskCategoryTag,
} from "@braid/protocol-ts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, ProviderDot, Skeleton } from "../../components/ui";
import { formatNumber, type MessageKey, useI18n } from "../../i18n";
import { api } from "../../lib/ipc";
import { formatProviderName } from "./usage-shared";
import "./quality-telemetry.css";

const WINDOW_OPTIONS: readonly { days: number; labelKey: MessageKey }[] = [
  { days: 7, labelKey: "telemetry.window.7d" },
  { days: 30, labelKey: "telemetry.window.30d" },
  { days: 90, labelKey: "telemetry.window.90d" },
  { days: 0, labelKey: "telemetry.window.all" },
];

const CATEGORY_OPTIONS: readonly {
  tag: TaskCategoryTag;
  labelKey: MessageKey;
}[] = [
  { tag: "all", labelKey: "telemetry.category.all" },
  { tag: "rust", labelKey: "telemetry.category.rust" },
  { tag: "frontend", labelKey: "telemetry.category.frontend" },
  { tag: "backend", labelKey: "telemetry.category.backend" },
  { tag: "docs", labelKey: "telemetry.category.docs" },
  { tag: "general", labelKey: "telemetry.category.general" },
];

export function categoryLabelKey(category: TaskCategoryTag): MessageKey {
  switch (category) {
    case "rust":
      return "telemetry.category.rust";
    case "frontend":
      return "telemetry.category.frontend";
    case "backend":
      return "telemetry.category.backend";
    case "docs":
      return "telemetry.category.docs";
    case "general":
      return "telemetry.category.general";
    default:
      return "telemetry.category.all";
  }
}

export function headlineMetricLabelKey(metric: string): MessageKey {
  switch (metric) {
    case "firstPassCheckRate":
      return "telemetry.metric.firstPassCheckRate";
    case "compareAdoptionRate":
      return "telemetry.metric.compareAdoptionRate";
    default:
      return "telemetry.metric.taskSuccessRate";
  }
}

function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const remSecs = Math.round(seconds % 60);
  return remSecs > 0 ? `${mins}m ${remSecs}s` : `${mins}m`;
}

function formatPercent(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "—";
  return `${Math.round(Math.max(0, Math.min(1, rate)) * 100)}%`;
}

function errorMessage(err: unknown, fallback: string): string {
  return err && typeof err === "object" && "message" in err
    ? String((err as { message: unknown }).message)
    : fallback;
}

function RecommendationSummary({
  recommendation,
  totalTasks,
}: {
  recommendation: AgentRecommendation | null | undefined;
  totalTasks: number;
}) {
  const { locale, t } = useI18n();

  if (totalTasks === 0) {
    return null;
  }

  if (
    !recommendation ||
    recommendation.lowConfidence ||
    recommendation.sampleTasks < 3
  ) {
    return (
      <div
        className="quality-rec-card quality-rec-card--muted"
        data-testid="quality-recommendation-card"
      >
        <span>{t("telemetry.recommendation.insufficient")}</span>
      </div>
    );
  }

  const providerName = formatProviderName(recommendation.provider);
  const metricLabel = t(headlineMetricLabelKey(recommendation.headlineMetric));
  const samples = formatNumber(recommendation.sampleTasks, undefined, locale);
  const summaryText =
    recommendation.category === "all"
      ? t("telemetry.recommendation.summaryAll", {
          samples,
          provider: providerName,
          metric: metricLabel,
          value: recommendation.headlineValue,
        })
      : t("telemetry.recommendation.summaryCategory", {
          samples,
          category: t(categoryLabelKey(recommendation.category)),
          provider: providerName,
          metric: metricLabel,
          value: recommendation.headlineValue,
        });

  return (
    <div className="quality-rec-card" data-testid="quality-recommendation-card">
      <div className="quality-rec-main">
        <span className="quality-rec-label">
          {t("telemetry.recommendation.title")}
        </span>
        <ProviderDot provider={recommendation.provider} />
        <span className="quality-rec-text">{summaryText}</span>
      </div>
      {recommendation.quotaHealthy === true && (
        <span className="quality-rec-quota quality-rec-quota--healthy">
          {t("telemetry.recommendation.quotaHealthy")}
        </span>
      )}
      {recommendation.quotaHealthy === false && (
        <span className="quality-rec-quota quality-rec-quota--tight">
          {t("telemetry.recommendation.quotaTight")}
        </span>
      )}
    </div>
  );
}

/** Read-only Agent quality telemetry panel mounted at the bottom of UsageDashboardView. */
export function QualityTelemetrySection() {
  const { locale, t } = useI18n();
  const [days, setDays] = useState<number>(30);
  const [category, setCategory] = useState<TaskCategoryTag>("all");
  const [report, setReport] = useState<AgentQualityReport | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const fetchReport = useCallback(
    async (nextDays: number, nextCategory: TaskCategoryTag) => {
      setLoading(true);
      setError(null);
      try {
        const result = await api.agentQualityReport({
          workspaceId: null,
          days: nextDays,
          category: nextCategory,
        });
        setReport(result);
      } catch (err) {
        setError(errorMessage(err, t("common.operationFailedRetry")));
      } finally {
        setLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void api
      .agentQualityReport({
        workspaceId: null,
        days,
        category,
      })
      .then((result) => {
        if (cancelled) return;
        setReport(result);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(errorMessage(err, t("common.operationFailedRetry")));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [days, category, t]);

  const categoryCounts = useMemo(() => {
    const counts = new Map<TaskCategoryTag, number>();
    let total = 0;
    for (const entry of report?.categoryBreakdown ?? []) {
      counts.set(entry.category, entry.totalTasks);
      total += entry.totalTasks;
    }
    counts.set("all", total);
    return counts;
  }, [report?.categoryBreakdown]);

  return (
    <section
      className="quality-telemetry-section"
      aria-labelledby="quality-telemetry-heading"
      data-testid="quality-telemetry-section"
    >
      <div className="usage-section-head">
        <div>
          <h2 id="quality-telemetry-heading">{t("telemetry.sectionTitle")}</h2>
          <p>{t("telemetry.sectionSubtitle")}</p>
        </div>
      </div>

      <div className="quality-telemetry-filters">
        <fieldset
          className="quality-filter-group"
          aria-label={t("telemetry.windowAria")}
        >
          {WINDOW_OPTIONS.map((opt) => (
            <button
              key={opt.days}
              type="button"
              className="quality-filter-btn"
              aria-pressed={days === opt.days}
              data-active={days === opt.days || undefined}
              onClick={() => setDays(opt.days)}
            >
              {t(opt.labelKey)}
            </button>
          ))}
        </fieldset>

        <fieldset
          className="quality-filter-group"
          aria-label={t("telemetry.categoryAria")}
        >
          {CATEGORY_OPTIONS.map((opt) => {
            const count = categoryCounts.get(opt.tag);
            return (
              <button
                key={opt.tag}
                type="button"
                className="quality-filter-btn"
                aria-pressed={category === opt.tag}
                data-active={category === opt.tag || undefined}
                onClick={() => setCategory(opt.tag)}
              >
                <span>{t(opt.labelKey)}</span>
                {count !== undefined && count > 0 && (
                  <span className="quality-filter-count">
                    {formatNumber(count, undefined, locale)}
                  </span>
                )}
              </button>
            );
          })}
        </fieldset>
      </div>

      {error && (
        <div className="usage-error-banner" role="alert">
          <span>{t("telemetry.errorLoad", { error })}</span>
          <Button onClick={() => void fetchReport(days, category)}>
            {t("common.retry")}
          </Button>
        </div>
      )}

      {loading && !report ? (
        <div
          className="quality-loading"
          role="status"
          aria-label={t("common.loading")}
        >
          <Skeleton />
          <Skeleton />
        </div>
      ) : report ? (
        <>
          <RecommendationSummary
            recommendation={report.recommendation}
            totalTasks={report.totalTasks}
          />

          <div className="usage-panel-card usage-table-scroll">
            {report.metrics.length === 0 ? (
              <div className="usage-table-empty">{t("telemetry.empty")}</div>
            ) : (
              <table
                className="usage-table quality-telemetry-table"
                aria-label={t("telemetry.tableAria")}
              >
                <thead>
                  <tr>
                    <th scope="col">{t("telemetry.col.agent")}</th>
                    <th scope="col">{t("telemetry.col.samples")}</th>
                    <th scope="col" className="usage-num">
                      {t("telemetry.col.firstResponse")}
                    </th>
                    <th scope="col" className="usage-num">
                      {t("telemetry.col.turnDuration")}
                    </th>
                    <th scope="col" className="usage-num">
                      {t("telemetry.col.failureRate")}
                    </th>
                    <th scope="col" className="usage-num">
                      {t("telemetry.col.corrections")}
                    </th>
                    <th scope="col" className="usage-num">
                      {t("telemetry.col.compareAdoption")}
                    </th>
                    <th scope="col" className="usage-num">
                      {t("telemetry.col.firstPassCheck")}
                    </th>
                    <th scope="col" className="usage-num">
                      {t("telemetry.col.compactionRate")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {report.metrics.map((row) => {
                    const isLow = row.lowConfidence || row.sampleTasks < 3;
                    return (
                      <tr
                        key={row.provider}
                        data-testid={`quality-row-${row.provider}`}
                        data-low-confidence={isLow || undefined}
                        className={
                          isLow ? "quality-telemetry-row--low" : undefined
                        }
                      >
                        <td className="usage-cell-provider">
                          <ProviderDot provider={row.provider} />
                          <span>{formatProviderName(row.provider)}</span>
                        </td>
                        <td>
                          <span className="quality-cell-samples">
                            <span>
                              {t("telemetry.samplesCount", {
                                tasks: formatNumber(
                                  row.sampleTasks,
                                  undefined,
                                  locale,
                                ),
                                turns: formatNumber(
                                  row.sampleTurns,
                                  undefined,
                                  locale,
                                ),
                              })}
                            </span>
                            {isLow && (
                              <span
                                className="quality-low-confidence-badge"
                                title={t("telemetry.lowConfidenceHint")}
                              >
                                {t("telemetry.lowConfidenceBadge")}
                              </span>
                            )}
                          </span>
                        </td>
                        <td className="usage-num">
                          {formatDurationMs(row.medianFirstResponseMs)}
                        </td>
                        <td className="usage-num">
                          {formatDurationMs(row.medianTurnDurationMs)}
                        </td>
                        <td className="usage-num">
                          {formatPercent(row.taskFailureRate)}
                        </td>
                        <td className="usage-num">
                          {row.avgCorrectionTurns.toFixed(1)}
                        </td>
                        <td className="usage-num">
                          {row.compareSampleCount > 0 ? (
                            <>
                              {formatPercent(row.compareAdoptionRate)}
                              <span className="quality-sample-sub">
                                ({row.compareSampleCount})
                              </span>
                            </>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="usage-num">
                          {row.checkSampleCount > 0 ? (
                            <>
                              {formatPercent(row.firstPassCheckRate)}
                              <span className="quality-sample-sub">
                                ({row.checkSampleCount})
                              </span>
                            </>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="usage-num">
                          {formatPercent(row.compactionRate)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}
