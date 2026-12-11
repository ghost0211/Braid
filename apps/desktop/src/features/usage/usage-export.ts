import type {
  UsageAnalyticsReport,
  UsageCycleRecord,
} from "@braid/protocol-ts";
import {
  formatDateTime,
  formatNumber,
  type Locale,
  type MessageKey,
  t as translate,
} from "../../i18n";
import { formatLocalIsoDate } from "../../stores/usage-analytics";
import { computeCacheHitRate, formatTokens } from "./ContextWindowRing";
import { formatCycleDateTime, formatTokensFull } from "./quota-cycle-utils";
import { formatProviderName } from "./usage-shared";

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

function cell(value: string | number | null | undefined): string {
  return String(value ?? "—").replace(/\|/g, "\\|");
}

function percentText(percent: number | null | undefined): string {
  return percent === null || percent === undefined
    ? "—"
    : `${Math.round(percent)}%`;
}

function cycleMarkdownTable(
  cycles: readonly UsageCycleRecord[],
  history: boolean,
  locale: Locale,
): string[] {
  const t = (key: MessageKey) => translate(key, undefined, locale);
  const header = [
    t("usage.cycle.table.provider"),
    t("usage.cycle.table.account"),
    t("usage.cycle.table.name"),
    t("usage.cycle.table.period"),
    t("usage.cycle.table.tokens"),
    t("usage.cycle.table.effective"),
    t("usage.cycle.table.usage"),
    history ? t("usage.cycle.table.endedAt") : t("usage.cycle.table.reset"),
  ];
  if (history) header.push(t("usage.cycle.table.reason"));
  const lines = [
    `| ${header.join(" | ")} |`,
    `| --- | --- | --- | --- | ---: | ---: | ---: | ---${history ? " | ---" : ""} |`,
  ];
  for (const rec of cycles) {
    const row = [
      cell(rec.providerLabel),
      cell(rec.accountLabel),
      cell(rec.cycleLabel),
      `${formatCycleDateTime(rec.periodStartMs)} → ${formatCycleDateTime(rec.periodEndMs)}`,
      formatTokensFull(rec.tokensTotal, locale),
      rec.tokensEffective === null || rec.tokensEffective === undefined
        ? "—"
        : formatTokensFull(rec.tokensEffective, locale),
      percentText(rec.usedPercent),
      history
        ? rec.endedAtMs
          ? formatCycleDateTime(rec.endedAtMs)
          : "—"
        : formatCycleDateTime(rec.periodEndMs),
    ];
    if (history) row.push(t(`usage.cycle.status.${rec.status}`));
    lines.push(`| ${row.join(" | ")} |`);
  }
  return lines;
}

/** Builds a clean Markdown usage summary: overview, quota cycles, models, projects, sources. */
export function buildUsageSummaryMarkdown(
  report: UsageAnalyticsReport,
  cycles: readonly UsageCycleRecord[],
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
  const current = cycles.filter((rec) => rec.status === "active");
  const history = cycles.filter((rec) => rec.status !== "active");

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
    `- ${translate("usage.dashboard.kpi.tracked", undefined, locale)}: **${translate(
      "usage.dashboard.kpi.trackedDetail",
      { active: current.length, archived: history.length },
      locale,
    )}**`,
  ];

  if (current.length > 0) {
    lines.push(
      "",
      translate("usage.dashboard.export.mdCurrentCycles", undefined, locale),
      "",
      ...cycleMarkdownTable(current, false, locale),
    );
  }
  if (history.length > 0) {
    lines.push(
      "",
      translate("usage.dashboard.export.mdHistoryCycles", undefined, locale),
      "",
      ...cycleMarkdownTable(history, true, locale),
    );
  }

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

  if (report.sources.length > 0) {
    lines.push(
      "",
      translate("usage.dashboard.export.mdSources", undefined, locale),
      "",
    );
    for (const src of report.sources) {
      const base = translate(
        "usage.dashboard.source.item",
        {
          name: formatSourceLabel(src.source, locale),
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

const CSV_HEADER = [
  "section",
  "name",
  "provider_or_cycle",
  "account",
  "start",
  "end",
  "used_percent",
  "input_tokens",
  "cached_tokens",
  "output_tokens",
  "total_tokens",
  "effective_tokens",
  "turns",
  "active_days",
  "reason",
  "note",
] as const;

function csvRow(values: ReadonlyArray<string | number | null | undefined>) {
  return values.map(csvCell).join(",");
}

/** Builds a UTF-8 CSV with subscriptions, quota cycles, daily totals, models, and workspaces. */
export function buildUsageCsv(
  report: UsageAnalyticsReport,
  cycles: readonly UsageCycleRecord[] = [],
): string {
  const rows: string[] = [CSV_HEADER.join(",")];

  for (const item of report.subscriptions) {
    const s = item.subscription;
    rows.push(
      csvRow([
        "subscription",
        s.name,
        s.billingCycle,
        s.accountLabel,
        item.cycleStartDate,
        item.cycleEndDate,
        item.quotaUsedPercent,
        item.autoTotals.inputTokens,
        item.autoTotals.cachedTokens,
        item.autoTotals.outputTokens,
        item.effectiveTotalTokens,
        "",
        item.autoTotals.turnCount,
        item.autoTotals.activeDays,
        "",
        s.manualNote,
      ]),
    );
  }

  for (const rec of cycles) {
    rows.push(
      csvRow([
        rec.status === "active" ? "cycle_current" : "cycle_history",
        rec.providerLabel,
        rec.cycleLabel,
        rec.accountLabel,
        new Date(rec.periodStartMs).toISOString(),
        new Date(rec.periodEndMs).toISOString(),
        rec.usedPercent,
        rec.tokensInput,
        rec.tokensCached,
        rec.tokensOutput,
        rec.tokensTotal,
        rec.tokensEffective,
        "",
        "",
        rec.status,
        rec.note,
      ]),
    );
  }

  for (const day of report.daily) {
    rows.push(
      csvRow([
        "daily",
        day.date,
        "",
        "",
        day.date,
        day.date,
        "",
        day.inputTokens,
        day.cachedTokens,
        day.outputTokens,
        day.totalTokens,
        "",
        day.turnCount,
        day.turnCount > 0 ? 1 : 0,
        "",
        "",
      ]),
    );
  }

  for (const model of report.byModel) {
    rows.push(
      csvRow([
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
        "",
        model.totals.turnCount,
        model.totals.activeDays,
        "",
        "",
      ]),
    );
  }

  for (const ws of report.byWorkspace) {
    rows.push(
      csvRow([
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
        "",
        ws.totals.turnCount,
        ws.totals.activeDays,
        "",
        "",
      ]),
    );
  }

  return `\uFEFF${rows.join("\r\n")}`;
}

export { formatSourceLabel };
