import type {
  ProviderUsage,
  SubscriptionUsageSummary,
  UsageAnalyticsReport,
  UsageDailyPoint,
  UsageSubscription,
} from "@braid/protocol-ts";
import {
  BarChart3,
  Calendar,
  Camera,
  CheckCircle2,
  Copy,
  Download,
  Pencil,
  Plus,
  ReceiptText,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  Button,
  Chip,
  EmptyState,
  IconButton,
  Input,
  ProviderDot,
  Skeleton,
  Switch,
  toast,
} from "../../components/ui";
import {
  formatDateTime,
  formatNumber,
  type Locale,
  t as translate,
  useI18n,
} from "../../i18n";
import { useProvidersStore } from "../../stores/providers";
import {
  formatLocalIsoDate,
  type UsageRangePreset,
  useUsageAnalyticsStore,
} from "../../stores/usage-analytics";
import { computeCacheHitRate, formatTokens } from "./ContextWindowRing";
import {
  availableQuotaLevel,
  computeAvailablePercent,
} from "./ProviderUsageIndicator";
import {
  SubscriptionDialog,
  type SubscriptionPresetKey,
} from "./SubscriptionDialog";
import { useManualProviderUsageRefresh } from "./useProviderUsageRefresh";
import "./usage-dashboard.css";

const VOUCHER_NOTE_STORAGE_KEY = "braid:usage:voucher-note";

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: "$",
  CNY: "¥",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
};

function canonicalProviderId(provider: string): string {
  const trimmed = provider.trim();
  if (trimmed.startsWith("ssh:")) {
    const rest = trimmed.slice(4);
    const sep = rest.indexOf(":");
    if (sep > 0 && sep + 1 < rest.length) {
      return rest.slice(sep + 1);
    }
  }
  return trimmed;
}

function providerColorVar(provider: string): string {
  const canon = canonicalProviderId(provider);
  if (canon === "agy") return "var(--p-agy)";
  if (canon === "codex") return "var(--p-codex)";
  if (canon === "claude") return "var(--p-claude)";
  if (canon === "opencode") return "var(--p-opencode)";
  if (canon === "pi") return "var(--p-pi)";
  return "var(--p-acp)";
}

function formatProviderName(provider: string): string {
  const canon = canonicalProviderId(provider);
  const baseLabel =
    canon === "agy"
      ? "Antigravity"
      : canon === "codex"
        ? "Codex"
        : canon === "claude"
          ? "Claude Code"
          : canon === "opencode"
            ? "OpenCode"
            : canon === "pi"
              ? "Pi Agent"
              : canon;
  if (provider.startsWith("ssh:")) {
    const rest = provider.slice(4);
    const sep = rest.indexOf(":");
    if (sep > 0) {
      const host = rest.slice(0, sep);
      return `${baseLabel} · ${host}`;
    }
  }
  return baseLabel;
}

function formatMoney(amount: number, currency: string, locale: Locale): string {
  const code = (currency || "USD").toUpperCase();
  const symbol = CURRENCY_SYMBOLS[code];
  const digits = code === "JPY" ? 0 : 2;
  const formatted = formatNumber(
    amount,
    { minimumFractionDigits: digits, maximumFractionDigits: digits },
    locale,
  );
  return symbol ? `${symbol}${formatted} ${code}` : `${formatted} ${code}`;
}

function formatCycleLabel(sub: UsageSubscription, locale: Locale): string {
  switch (sub.billingCycle) {
    case "monthly":
      return translate("usage.dashboard.sub.cycle.monthly", undefined, locale);
    case "quarterly":
      return translate(
        "usage.dashboard.sub.cycle.quarterly",
        undefined,
        locale,
      );
    case "yearly":
      return translate("usage.dashboard.sub.cycle.yearly", undefined, locale);
    case "weekly":
      return translate("usage.dashboard.sub.cycle.weekly", undefined, locale);
    case "customDays":
      return translate(
        "usage.dashboard.sub.cycle.customDays",
        { days: sub.customCycleDays ?? 30 },
        locale,
      );
  }
}

function formatSourceLabel(source: string, locale: Locale): string {
  if (source === "braid") {
    return translate("usage.dashboard.source.braid", undefined, locale);
  }
  if (source === "external:codex") {
    return translate("usage.dashboard.source.externalCodex", undefined, locale);
  }
  if (source === "external:opencode") {
    return translate(
      "usage.dashboard.source.externalOpencode",
      undefined,
      locale,
    );
  }
  if (source === "external:pi") {
    return translate("usage.dashboard.source.externalPi", undefined, locale);
  }
  return source;
}

/** Builds a clean Markdown summary tailored for reimbursement submissions. */
export function buildReimbursementMarkdown(
  report: UsageAnalyticsReport,
  voucherNote: string,
  locale: Locale,
): string {
  const startDate =
    report.daily[0]?.date ?? formatLocalIsoDate(new Date(report.fromMs));
  const endDate =
    report.daily[report.daily.length - 1]?.date ??
    formatLocalIsoDate(new Date(report.toMs));
  const generatedText = formatDateTime(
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
  );
  const hitRate = computeCacheHitRate(
    report.totals.inputTokens,
    report.totals.cachedTokens,
  );

  const lines: string[] = [
    translate("usage.dashboard.export.mdTitle", undefined, locale),
    "",
    translate(
      "usage.dashboard.export.mdPeriod",
      { start: startDate, end: endDate },
      locale,
    ),
    translate(
      "usage.dashboard.export.mdGenerated",
      { time: generatedText },
      locale,
    ),
  ];
  if (voucherNote.trim()) {
    lines.push(
      translate(
        "usage.dashboard.export.mdNote",
        { note: voucherNote.trim() },
        locale,
      ),
    );
  }

  // Overview
  const feeByCurrency = summarizeFeesByCurrency(report.subscriptions);
  const feeText =
    feeByCurrency.length > 0
      ? feeByCurrency
          .map(([curr, amt]) => formatMoney(amt, curr, locale))
          .join(" + ")
      : translate("usage.dashboard.kpi.noFeeConfigured", undefined, locale);

  lines.push(
    "",
    translate("usage.dashboard.export.mdOverview", undefined, locale),
    "",
    `- ${translate("usage.dashboard.kpi.totalTokens", undefined, locale)}: **${formatTokens(report.totals.totalTokens)}** (${translate(
      "usage.dashboard.kpi.tokenBreakdown",
      {
        input: formatTokens(report.totals.inputTokens),
        cached: formatTokens(report.totals.cachedTokens),
        output: formatTokens(report.totals.outputTokens),
      },
      locale,
    )})`,
    `- ${translate("usage.dashboard.kpi.cacheHitRate", undefined, locale)}: **${hitRate !== null ? `${hitRate.toFixed(1)}%` : "—"}**`,
    `- ${translate("usage.dashboard.kpi.turnsAndDays", undefined, locale)}: **${translate(
      "usage.dashboard.kpi.turnsDetail",
      {
        turns: formatNumber(report.totals.turnCount, undefined, locale),
        tasks: formatNumber(report.totals.taskCount, undefined, locale),
        days: formatNumber(report.totals.activeDays, undefined, locale),
      },
      locale,
    )}**`,
    `- ${translate("usage.dashboard.kpi.subscriptionFee", undefined, locale)}: **${feeText}**`,
  );

  // Subscriptions
  if (report.subscriptions.length > 0) {
    lines.push(
      "",
      translate("usage.dashboard.export.mdSubscriptions", undefined, locale),
      "",
      "| Subscription | Billing Cycle | Fee | Tracked Tokens | Turns / Active Days | Quota / Note |",
      "| --- | --- | --- | ---: | ---: | --- |",
    );
    for (const item of report.subscriptions) {
      const sub = item.subscription;
      const feeCell =
        sub.feeAmount !== null && sub.feeAmount !== undefined
          ? formatMoney(sub.feeAmount, sub.currency, locale)
          : "—";
      const quotaParts: string[] = [];
      if (
        item.quotaUsedPercent !== null &&
        item.quotaUsedPercent !== undefined
      ) {
        quotaParts.push(`${item.quotaUsedPercent.toFixed(1)}%`);
      }
      if (sub.manualUsedTokens) {
        quotaParts.push(`+${formatTokens(sub.manualUsedTokens)} manual`);
      }
      if (sub.manualNote) {
        quotaParts.push(sub.manualNote);
      }
      lines.push(
        `| ${sub.name} | ${item.cycleStartDate} ~ ${item.cycleEndDate} | ${feeCell} | ${formatTokens(item.effectiveTotalTokens)} | ${item.autoTotals.turnCount} / ${item.autoTotals.activeDays}d | ${quotaParts.join(" · ") || "—"} |`,
      );
    }
  }

  // Models
  if (report.byModel.length > 0) {
    lines.push(
      "",
      translate("usage.dashboard.export.mdModels", undefined, locale),
      "",
      "| Model | Agent | Input | Cached | Output | Total | Turns |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const row of report.byModel) {
      lines.push(
        `| ${row.model} | ${formatProviderName(row.provider)} | ${formatTokens(row.totals.inputTokens)} | ${formatTokens(row.totals.cachedTokens)} | ${formatTokens(row.totals.outputTokens)} | ${formatTokens(row.totals.totalTokens)} | ${row.totals.turnCount} |`,
      );
    }
  }

  // Workspaces
  if (report.byWorkspace.length > 0) {
    lines.push(
      "",
      translate("usage.dashboard.export.mdWorkspaces", undefined, locale),
      "",
      "| Workspace | Input | Output | Total | Turns |",
      "| --- | ---: | ---: | ---: | ---: |",
    );
    for (const row of report.byWorkspace) {
      lines.push(
        `| ${row.workspaceName} | ${formatTokens(row.totals.inputTokens)} | ${formatTokens(row.totals.outputTokens)} | ${formatTokens(row.totals.totalTokens)} | ${row.totals.turnCount} |`,
      );
    }
  }

  // Sources
  if (report.sources.length > 0) {
    lines.push(
      "",
      translate("usage.dashboard.export.mdSources", undefined, locale),
      "",
    );
    for (const src of report.sources) {
      const label = formatSourceLabel(src.source, locale);
      const base = translate(
        "usage.dashboard.source.item",
        {
          name: label,
          turns: formatNumber(src.turnCount, undefined, locale),
          sessions: formatNumber(src.sessionCount, undefined, locale),
          tokens: formatTokens(src.totalTokens),
        },
        locale,
      );
      const dedup =
        src.deduplicatedSessions > 0
          ? ` (${translate(
              "usage.dashboard.source.dedup",
              { count: src.deduplicatedSessions },
              locale,
            )})`
          : "";
      lines.push(`- ${base}${dedup}`);
    }
  }

  return lines.join("\n");
}

function csvCell(value: string | number | null | undefined): string {
  const raw = value === null || value === undefined ? "" : String(value);
  if (/[",\r\n]/.test(raw)) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

/** Builds a UTF-8 CSV export containing subscription cycles, daily totals, models, and workspaces. */
export function buildUsageCsv(report: UsageAnalyticsReport): string {
  const rows: string[] = [];
  rows.push(
    [
      "section",
      "name",
      "provider_or_cycle",
      "start_date",
      "end_date",
      "fee",
      "currency",
      "input_tokens",
      "cached_tokens",
      "output_tokens",
      "total_tokens",
      "turns",
      "active_days",
      "note",
    ].join(","),
  );

  for (const item of report.subscriptions) {
    const s = item.subscription;
    rows.push(
      [
        "subscription",
        s.name,
        s.billingCycle,
        item.cycleStartDate,
        item.cycleEndDate,
        s.feeAmount ?? "",
        s.currency,
        item.autoTotals.inputTokens,
        item.autoTotals.cachedTokens,
        item.autoTotals.outputTokens,
        item.effectiveTotalTokens,
        item.autoTotals.turnCount,
        item.autoTotals.activeDays,
        s.manualNote ?? "",
      ]
        .map(csvCell)
        .join(","),
    );
  }

  for (const day of report.daily) {
    rows.push(
      [
        "daily",
        day.date,
        "",
        day.date,
        day.date,
        "",
        "",
        day.inputTokens,
        day.cachedTokens,
        day.outputTokens,
        day.totalTokens,
        day.turnCount,
        day.turnCount > 0 ? 1 : 0,
        "",
      ]
        .map(csvCell)
        .join(","),
    );
  }

  for (const model of report.byModel) {
    rows.push(
      [
        "model",
        model.model,
        model.provider,
        "",
        "",
        "",
        "",
        model.totals.inputTokens,
        model.totals.cachedTokens,
        model.totals.outputTokens,
        model.totals.totalTokens,
        model.totals.turnCount,
        model.totals.activeDays,
        "",
      ]
        .map(csvCell)
        .join(","),
    );
  }

  for (const ws of report.byWorkspace) {
    rows.push(
      [
        "workspace",
        ws.workspaceName,
        ws.workspaceId,
        "",
        "",
        "",
        "",
        ws.totals.inputTokens,
        ws.totals.cachedTokens,
        ws.totals.outputTokens,
        ws.totals.totalTokens,
        ws.totals.turnCount,
        ws.totals.activeDays,
        "",
      ]
        .map(csvCell)
        .join(","),
    );
  }

  return `\uFEFF${rows.join("\r\n")}`;
}

function summarizeFeesByCurrency(
  subscriptions: readonly SubscriptionUsageSummary[],
): Array<[string, number]> {
  const totals = new Map<string, number>();
  for (const item of subscriptions) {
    const sub = item.subscription;
    if (!sub.enabled || sub.feeAmount === null || sub.feeAmount === undefined) {
      continue;
    }
    const curr = (sub.currency || "USD").toUpperCase();
    totals.set(curr, (totals.get(curr) ?? 0) + sub.feeAmount);
  }
  return [...totals.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

function findMatchingLiveQuotas(
  sub: UsageSubscription,
  usageByProvider: Record<string, ProviderUsage | null>,
): Array<{ providerId: string; usage: ProviderUsage }> {
  const matched: Array<{ providerId: string; usage: ProviderUsage }> = [];
  for (const [providerId, snapshot] of Object.entries(usageByProvider)) {
    if (!snapshot || snapshot.items.length === 0) continue;
    if (sub.providers.length === 0) {
      matched.push({ providerId, usage: snapshot });
      continue;
    }
    const canon = canonicalProviderId(providerId);
    const hits = sub.providers.some(
      (p) =>
        p === providerId ||
        (sub.includeRemote && canon === canonicalProviderId(p)),
    );
    if (hits) {
      matched.push({ providerId, usage: snapshot });
    }
  }
  return matched;
}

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

function SubscriptionCard({
  summary,
  snapshotMode,
  liveQuotas,
  onEdit,
  onDelete,
}: {
  summary: SubscriptionUsageSummary;
  snapshotMode: boolean;
  liveQuotas: ReadonlyArray<{ providerId: string; usage: ProviderUsage }>;
  onEdit: (sub: UsageSubscription) => void;
  onDelete: (sub: UsageSubscription) => void;
}) {
  const { locale, t } = useI18n();
  const sub = summary.subscription;
  const pct = summary.quotaUsedPercent ?? null;
  const pctLevel =
    pct !== null
      ? pct >= 90
        ? "error"
        : pct >= 75
          ? "approval"
          : undefined
      : undefined;

  const hasManual =
    Boolean(sub.manualUsedTokens) ||
    (sub.manualUsedPercent !== null && sub.manualUsedPercent !== undefined) ||
    Boolean(sub.manualNote);

  const unitCost =
    sub.feeAmount !== null &&
    sub.feeAmount !== undefined &&
    sub.feeAmount > 0 &&
    summary.effectiveTotalTokens > 0
      ? (sub.feeAmount / summary.effectiveTotalTokens) * 1_000_000
      : null;

  return (
    <article
      className="usage-sub-card"
      data-disabled={!sub.enabled || undefined}
    >
      <div className="usage-sub-card-head">
        <div className="usage-sub-card-title-row">
          <div className="usage-sub-dots" aria-hidden="true">
            {(sub.providers.length > 0 ? sub.providers : ["acp:all"]).map(
              (provider) => (
                <ProviderDot key={provider} provider={provider} />
              ),
            )}
          </div>
          <h3 className="usage-sub-card-name" title={sub.name}>
            {sub.name}
          </h3>
        </div>

        <div className="usage-sub-card-right">
          {sub.feeAmount !== null && sub.feeAmount !== undefined && (
            <span className="usage-sub-fee">
              {formatMoney(sub.feeAmount, sub.currency, locale)}
            </span>
          )}
          {!snapshotMode && (
            <div className="usage-sub-actions">
              <IconButton
                label={t("usage.dashboard.sub.editAria", { name: sub.name })}
                onClick={() => onEdit(sub)}
              >
                <Pencil size={13} aria-hidden="true" />
              </IconButton>
              <IconButton
                label={t("usage.dashboard.sub.deleteAria", { name: sub.name })}
                onClick={() => onDelete(sub)}
              >
                <Trash2 size={13} aria-hidden="true" />
              </IconButton>
            </div>
          )}
        </div>
      </div>

      <div className="usage-sub-window">
        <Chip className="usage-cycle-chip">
          {formatCycleLabel(sub, locale)}
        </Chip>
        {!sub.enabled && (
          <Chip className="usage-paused-chip">
            {t("usage.dashboard.sub.disabledTag")}
          </Chip>
        )}
        <Calendar size={12} aria-hidden="true" />
        <span>
          {t("usage.dashboard.sub.cycleWindow", {
            start: summary.cycleStartDate,
            end: summary.cycleEndDate,
          })}
        </span>
      </div>

      <div className="usage-sub-metrics">
        <div className="usage-sub-primary-stat">
          <strong className="usage-sub-tokens">
            {formatTokens(summary.effectiveTotalTokens)}
          </strong>
          <span className="usage-sub-tokens-sub">
            {t("usage.dashboard.sub.turnsActive", {
              turns: formatNumber(
                summary.autoTotals.turnCount,
                undefined,
                locale,
              ),
              days: formatNumber(
                summary.autoTotals.activeDays,
                undefined,
                locale,
              ),
            })}
          </span>
        </div>
        {unitCost !== null && (
          <span className="usage-sub-unit-cost">
            {t("usage.dashboard.sub.unitCost", {
              cost: formatMoney(unitCost, sub.currency, locale),
            })}
          </span>
        )}
      </div>

      {pct !== null && (
        <div className="usage-sub-progress">
          <div className="usage-sub-progress-head">
            <span data-level={pctLevel}>
              {t("usage.dashboard.sub.quotaUsed", {
                percent: formatNumber(
                  pct,
                  { maximumFractionDigits: 1 },
                  locale,
                ),
              })}
            </span>
            <span className="usage-sub-progress-detail">
              {sub.tokenQuota
                ? t("usage.dashboard.sub.quotaTokenDetail", {
                    used: formatTokens(summary.effectiveTotalTokens),
                    quota: formatTokens(sub.tokenQuota),
                  })
                : sub.turnQuota
                  ? t("usage.dashboard.sub.quotaTurnDetail", {
                      used: formatNumber(
                        summary.autoTotals.turnCount,
                        undefined,
                        locale,
                      ),
                      quota: formatNumber(sub.turnQuota, undefined, locale),
                    })
                  : t("usage.dashboard.sub.manualPercent", {
                      percent: formatNumber(
                        pct,
                        { maximumFractionDigits: 1 },
                        locale,
                      ),
                    })}
            </span>
          </div>
          <progress
            max={100}
            value={Math.min(100, Math.max(0, pct))}
            data-level={pctLevel}
            aria-label={t("usage.dashboard.sub.quotaUsed", {
              percent: formatNumber(pct, { maximumFractionDigits: 1 }, locale),
            })}
          />
        </div>
      )}

      {hasManual && (
        <div className="usage-sub-manual">
          <Chip className="usage-manual-chip">
            {t("usage.dashboard.sub.manualBadge")}
          </Chip>
          {sub.manualUsedTokens ? (
            <span className="usage-manual-meta">
              {t("usage.dashboard.sub.manualTokens", {
                tokens: formatTokens(sub.manualUsedTokens),
              })}
            </span>
          ) : null}
          {sub.manualUsedPercent !== null &&
          sub.manualUsedPercent !== undefined &&
          (sub.tokenQuota || sub.turnQuota) ? (
            <span className="usage-manual-meta">
              {t("usage.dashboard.sub.manualPercent", {
                percent: formatNumber(
                  sub.manualUsedPercent,
                  { maximumFractionDigits: 1 },
                  locale,
                ),
              })}
            </span>
          ) : null}
          {sub.manualNote && (
            <span className="usage-manual-note">{sub.manualNote}</span>
          )}
        </div>
      )}

      {summary.matchedModels.length > 0 && (
        <div className="usage-sub-models">
          {summary.matchedModels.slice(0, 4).map((model) => (
            <span key={model} className="usage-model-tag" title={model}>
              {model}
            </span>
          ))}
        </div>
      )}

      {liveQuotas.length > 0 && (
        <div className="usage-sub-live-quotas">
          <div className="usage-sub-live-title">
            <CheckCircle2 size={12} aria-hidden="true" />
            <span>{t("usage.dashboard.sub.liveQuotaTitle")}</span>
          </div>
          <div className="usage-sub-live-items">
            {liveQuotas.flatMap(({ providerId, usage }) =>
              usage.items
                .filter(
                  (item) =>
                    item.usedPercent !== null && item.usedPercent !== undefined,
                )
                .slice(0, 2)
                .map((item) => {
                  const avail = computeAvailablePercent(item.usedPercent ?? 0);
                  const level = availableQuotaLevel(avail);
                  return (
                    <div
                      key={`${providerId}:${item.label}`}
                      className="usage-live-item"
                    >
                      <div className="usage-live-item-head">
                        <span className="usage-live-label" title={item.label}>
                          {item.label}
                        </span>
                        <span
                          className="usage-live-pct"
                          data-quota-level={level}
                        >
                          {t("usage.quota.available", {
                            percent: formatNumber(
                              avail,
                              { maximumFractionDigits: 1 },
                              locale,
                            ),
                          })}
                        </span>
                      </div>
                      <progress
                        max={100}
                        value={avail}
                        data-quota-level={level}
                        aria-label={t("usage.quota.progressAria", {
                          label: item.label,
                        })}
                      />
                    </div>
                  );
                }),
            )}
          </div>
        </div>
      )}
    </article>
  );
}

/** Main Usage Analytics & Subscription Reimbursement Dashboard view. */
export function UsageDashboardView() {
  const { locale, t } = useI18n();
  const {
    preset,
    customStartDate,
    customEndDate,
    includeExternalLogs,
    mergeRemoteProviders,
    report,
    loading,
    saving,
    error,
    loadReport,
    setPreset,
    setCustomRange,
    setIncludeExternalLogs,
    setMergeRemoteProviders,
    saveSubscription,
    deleteSubscription,
  } = useUsageAnalyticsStore();

  const usageByProvider = useProvidersStore((state) => state.usage);
  const { refreshing: syncingQuota, refreshAll } =
    useManualProviderUsageRefresh();

  const [snapshotMode, setSnapshotMode] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingSub, setEditingSub] = useState<UsageSubscription | null>(null);
  const [initialPreset, setInitialPreset] =
    useState<SubscriptionPresetKey | null>(null);
  const [voucherNote, setVoucherNote] = useState(() => {
    try {
      return localStorage.getItem(VOUCHER_NOTE_STORAGE_KEY) ?? "";
    } catch {
      return "";
    }
  });

  useEffect(() => {
    void loadReport().catch(() => undefined);
  }, [loadReport]);

  function handleVoucherNoteChange(value: string) {
    setVoucherNote(value);
    try {
      localStorage.setItem(VOUCHER_NOTE_STORAGE_KEY, value);
    } catch {
      // Ignore storage errors in restricted environments.
    }
  }

  function openAddDialog(presetKey: SubscriptionPresetKey | null = null) {
    setEditingSub(null);
    setInitialPreset(presetKey);
    setDialogOpen(true);
  }

  function openEditDialog(sub: UsageSubscription) {
    setEditingSub(sub);
    setInitialPreset(null);
    setDialogOpen(true);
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
      toast(
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : t("common.operationFailedRetry"),
        "error",
      );
    }
  }

  async function handleSyncQuota() {
    try {
      await refreshAll();
      toast(t("usage.dashboard.toast.quotaSynced"), "info");
    } catch {
      toast(t("common.operationFailedRetry"), "error");
    }
  }

  async function handleCopyMarkdown() {
    if (!report) return;
    const md = buildReimbursementMarkdown(report, voucherNote, locale);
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
    const csv = buildUsageCsv(report);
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

  const feeSummary = useMemo(
    () => (report ? summarizeFeesByCurrency(report.subscriptions) : []),
    [report],
  );
  const enabledSubCount = useMemo(
    () =>
      report
        ? report.subscriptions.filter((item) => item.subscription.enabled)
            .length
        : 0,
    [report],
  );

  const providersOrder = useMemo(
    () => (report ? report.byProvider.map((item) => item.provider) : []),
    [report],
  );

  const totalTokensForShare = Math.max(1, report?.totals.totalTokens ?? 0);

  return (
    <div className="usage-dashboard" data-snapshot={snapshotMode || undefined}>
      {snapshotMode ? (
        <div className="usage-snapshot-exit-bar">
          <Button variant="default" onClick={() => setSnapshotMode(false)}>
            <Camera size={14} aria-hidden="true" />
            <span>{t("usage.dashboard.action.snapshotExit")}</span>
          </Button>
        </div>
      ) : (
        <header className="usage-header">
          <div className="usage-header-top">
            <div className="usage-header-title">
              <div className="usage-title-row">
                <BarChart3 size={20} aria-hidden="true" />
                <h1>{t("usage.dashboard.title")}</h1>
              </div>
              <p className="usage-subtitle">{t("usage.dashboard.subtitle")}</p>
            </div>

            <div className="usage-header-actions">
              <Button
                disabled={syncingQuota}
                onClick={() => void handleSyncQuota()}
              >
                <RefreshCw
                  size={13}
                  className={syncingQuota ? "account-quota-spin" : undefined}
                  aria-hidden="true"
                />
                <span>
                  {syncingQuota
                    ? t("usage.dashboard.action.syncingQuota")
                    : t("usage.dashboard.action.syncQuota")}
                </span>
              </Button>
              <Button onClick={() => openAddDialog(null)}>
                <Plus size={14} aria-hidden="true" />
                <span>{t("usage.dashboard.action.addSubscription")}</span>
              </Button>
              <Button
                disabled={!report}
                onClick={() => void handleCopyMarkdown()}
              >
                <Copy size={13} aria-hidden="true" />
                <span>{t("usage.dashboard.action.copyMarkdown")}</span>
              </Button>
              <Button disabled={!report} onClick={handleExportCsv}>
                <Download size={13} aria-hidden="true" />
                <span>{t("usage.dashboard.action.exportCsv")}</span>
              </Button>
              <Button
                variant="primary"
                disabled={!report}
                onClick={() => setSnapshotMode(true)}
              >
                <Camera size={14} aria-hidden="true" />
                <span>{t("usage.dashboard.action.snapshotEnter")}</span>
              </Button>
            </div>
          </div>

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
        </header>
      )}

      {error && !loading && (
        <div className="usage-error-banner" role="alert">
          <span>{t("usage.dashboard.errorLoad", { error })}</span>
          <Button onClick={() => void loadReport()}>{t("common.retry")}</Button>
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
      ) : report ? (
        <div className="usage-voucher-frame">
          <section className="usage-voucher-header">
            <div className="usage-voucher-meta">
              <div className="usage-voucher-badge">
                <ReceiptText size={14} aria-hidden="true" />
                <span>{t("usage.dashboard.voucher.badge")}</span>
              </div>
              <div className="usage-voucher-lines">
                <span className="usage-voucher-period">
                  {t("usage.dashboard.voucher.period", {
                    start: reportStartDate,
                    end: reportEndDate,
                  })}
                </span>
                <span className="usage-voucher-dot" aria-hidden="true">
                  ·
                </span>
                <span className="usage-voucher-time">
                  {t("usage.dashboard.voucher.generatedAt", {
                    time: generatedLabel,
                  })}
                </span>
              </div>
              <div className="usage-voucher-method">
                {t("usage.dashboard.voucher.methodology")}
              </div>
            </div>

            {snapshotMode ? (
              voucherNote.trim() ? (
                <div className="usage-voucher-note-display">
                  {voucherNote.trim()}
                </div>
              ) : null
            ) : (
              <div className="usage-voucher-note-input">
                <label
                  htmlFor="usage-voucher-note"
                  className="usage-voucher-note-label"
                >
                  {t("usage.dashboard.voucher.noteLabel")}
                </label>
                <Input
                  id="usage-voucher-note"
                  value={voucherNote}
                  placeholder={t("usage.dashboard.voucher.notePlaceholder")}
                  onChange={(event) =>
                    handleVoucherNoteChange(event.target.value)
                  }
                />
              </div>
            )}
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
                {cacheHitRate !== null ? `${cacheHitRate.toFixed(1)}%` : "—"}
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
                {formatNumber(report.totals.turnCount, undefined, locale)}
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
                {t("usage.dashboard.kpi.subscriptionFee")}
              </span>
              <div className="usage-kpi-fees">
                {feeSummary.length > 0 ? (
                  feeSummary.map(([curr, amt]) => (
                    <strong key={curr} className="usage-kpi-fee-line">
                      {formatMoney(amt, curr, locale)}
                    </strong>
                  ))
                ) : (
                  <strong className="usage-kpi-value">—</strong>
                )}
              </div>
              <span className="usage-kpi-sub">
                {feeSummary.length > 0
                  ? t("usage.dashboard.kpi.subscriptionFeeCount", {
                      count: enabledSubCount,
                    })
                  : t("usage.dashboard.kpi.noFeeConfigured")}
              </span>
            </article>
          </section>

          <section className="usage-section">
            <div className="usage-section-head">
              <div>
                <h2>{t("usage.dashboard.section.subscriptions")}</h2>
                <p>{t("usage.dashboard.section.subscriptionsHint")}</p>
              </div>
            </div>

            {report.subscriptions.length === 0 ? (
              <div className="usage-sub-empty">
                <EmptyState
                  icon={<ReceiptText size={24} aria-hidden="true" />}
                  title={t("usage.dashboard.sub.emptyTitle")}
                >
                  <p>{t("usage.dashboard.sub.emptyDesc")}</p>
                  {!snapshotMode && (
                    <div className="usage-sub-empty-presets">
                      <span>{t("usage.dashboard.sub.quickPresetLabel")}</span>
                      {(
                        ["agy", "codex", "opencode", "pi", "custom"] as const
                      ).map((key) => (
                        <Button key={key} onClick={() => openAddDialog(key)}>
                          {t(`usage.dashboard.dialog.preset.${key}`)}
                        </Button>
                      ))}
                    </div>
                  )}
                </EmptyState>
              </div>
            ) : (
              <div className="usage-sub-grid">
                {report.subscriptions.map((summary) => (
                  <SubscriptionCard
                    key={summary.subscription.id}
                    summary={summary}
                    snapshotMode={snapshotMode}
                    liveQuotas={findMatchingLiveQuotas(
                      summary.subscription,
                      usageByProvider,
                    )}
                    onEdit={openEditDialog}
                    onDelete={(sub) => void handleDeleteSubscription(sub)}
                  />
                ))}
              </div>
            )}
          </section>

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
                        <th scope="col">{t("usage.dashboard.table.model")}</th>
                        <th scope="col">
                          {t("usage.dashboard.table.provider")}
                        </th>
                        <th scope="col">{t("usage.dashboard.table.share")}</th>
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
                          (row.totals.totalTokens / totalTokensForShare) * 100;
                        const hit = computeCacheHitRate(
                          row.totals.inputTokens,
                          row.totals.cachedTokens,
                        );
                        return (
                          <tr key={`${row.provider}:${row.model}`}>
                            <td className="usage-cell-model" title={row.model}>
                              {row.model}
                            </td>
                            <td className="usage-cell-provider">
                              <ProviderDot provider={row.provider} />
                              <span>{formatProviderName(row.provider)}</span>
                            </td>
                            <td className="usage-cell-share">
                              <div className="usage-share-bar">
                                <span
                                  className="usage-share-fill"
                                  style={{
                                    width: `${Math.min(100, Math.max(2, share))}%`,
                                    background: providerColorVar(row.provider),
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
                              {hit !== null ? `${hit.toFixed(0)}%` : "—"}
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
                        <th scope="col">{t("usage.dashboard.table.share")}</th>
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
                          (row.totals.totalTokens / totalTokensForShare) * 100;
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
                      turns: formatNumber(src.turnCount, undefined, locale),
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
        </div>
      ) : null}

      <SubscriptionDialog
        open={dialogOpen}
        editing={editingSub}
        initialPreset={initialPreset}
        saving={saving}
        onOpenChange={setDialogOpen}
        onSave={handleSaveSubscription}
      />
    </div>
  );
}
