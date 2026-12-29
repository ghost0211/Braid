import type { BotId, BotSummary } from "@braid/protocol-ts";
import clsx from "clsx";
import {
  AlertTriangle,
  Archive,
  OctagonX,
  Plus,
  RefreshCw,
  Search,
  Server,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import {
  Button,
  IconButton,
  ScrollArea,
  SecondarySidebar,
} from "../../components/ui";
import { useT } from "../../i18n";
import { isBotRunActiveStatus } from "../../stores/bots";
import { BotAvatarIcon, BotRunStatusBadge } from "./BotAvatarIcon";
import { formatHostLabel, pendingKindLabelKey } from "./helpers";

export interface BotListProps {
  summaries: readonly BotSummary[];
  selectedBotId: BotId | null;
  onSelectBot: (botId: BotId | null) => void;
  onCreateBot: () => void;
  onCreateTemplate?: () => void;
  includeArchived: boolean;
  onToggleIncludeArchived: (include: boolean) => void;
  loading?: boolean;
  onRefresh?: () => void;
  onStopAll?: () => void;
  hasActiveRuns?: boolean;
  stoppingAll?: boolean;
  /** `"sidebar"` mounts inside SecondarySidebar (ideal for WP-160 shell sidebar); `"panel"` renders embedded pane inside BotsView. */
  variant?: "panel" | "sidebar";
  className?: string;
}

function BotSummaryRow({
  summary,
  selected,
  onSelect,
}: {
  summary: BotSummary;
  selected: boolean;
  onSelect: () => void;
}) {
  const t = useT();
  const isActive = Boolean(
    summary.currentRun && isBotRunActiveStatus(summary.currentRun.status),
  );
  const hostText = formatHostLabel(summary.sshHostId, t);

  return (
    <button
      type="button"
      className="bots-list-row"
      data-selected={selected || undefined}
      data-enabled={summary.enabled}
      data-archived={summary.archived || undefined}
      data-missing={summary.workspaceMissing || undefined}
      aria-current={selected ? "true" : undefined}
      onClick={onSelect}
    >
      <div className="bots-list-row-top">
        <span className="bots-list-avatar" aria-hidden="true">
          <BotAvatarIcon avatar={summary.avatar} size={15} />
        </span>
        <span className="bots-list-name" title={summary.name}>
          {summary.name}
        </span>
        {summary.pendingCount > 0 && (
          <span
            className="bots-pending-badge"
            data-kind={summary.pendingKind}
            title={
              summary.pendingKind
                ? `${t(pendingKindLabelKey(summary.pendingKind))}: ${t("bots.list.pendingCount", { count: summary.pendingCount })}`
                : t("bots.list.pendingCount", { count: summary.pendingCount })
            }
          >
            <span aria-hidden="true">{summary.pendingCount}</span>
            <span className="sr-only">
              {summary.pendingKind
                ? `${t(pendingKindLabelKey(summary.pendingKind))}: ${t("bots.list.pendingCount", { count: summary.pendingCount })}`
                : t("bots.list.pendingCount", { count: summary.pendingCount })}
            </span>
          </span>
        )}
      </div>

      <div className="bots-list-row-meta">
        <span className="bots-list-workspace">
          {summary.workspaceName ?? summary.workspaceId}
        </span>
        <span className="bots-list-dot" aria-hidden="true">
          ·
        </span>
        <span className="bots-list-host">
          {summary.sshHostId && <Server size={11} aria-hidden="true" />}
          {hostText}
        </span>
      </div>

      <div className="bots-list-row-badges">
        {summary.currentRun && (
          <BotRunStatusBadge status={summary.currentRun.status} />
        )}
        {!summary.enabled && !summary.archived && (
          <span className="bots-mini-tag" data-tone="muted">
            {t("bots.badge.disabled")}
          </span>
        )}
        {summary.archived && (
          <span className="bots-mini-tag" data-tone="muted">
            <Archive size={11} aria-hidden="true" />
            {t("bots.badge.archived")}
          </span>
        )}
        {summary.workspaceMissing && (
          <span className="bots-mini-tag" data-tone="danger">
            <AlertTriangle size={11} aria-hidden="true" />
            {t("bots.badge.workspaceMissing")}
          </span>
        )}
        {isActive && !summary.currentRun && (
          <span className="bots-mini-tag" data-tone="running">
            {t("bots.badge.activeRun")}
          </span>
        )}
      </div>

      <div className="bots-list-row-foot">
        <span>
          {t("bots.list.dailyQuota", {
            used: summary.dailyUsage.stepsUsed,
            limit: summary.dailyUsage.stepsLimit,
          })}
        </span>
        <span>
          {t("bots.list.workersCount", { count: summary.workerCount })}
        </span>
      </div>
    </button>
  );
}

/** Reusable Bot summary list supporting both embedded BotsView pane and WP-160 SecondarySidebar integration. */
export function BotList({
  summaries,
  selectedBotId,
  onSelectBot,
  onCreateBot,
  includeArchived,
  onToggleIncludeArchived,
  loading = false,
  onRefresh,
  onStopAll,
  hasActiveRuns = false,
  stoppingAll = false,
  variant = "panel",
  className,
}: BotListProps) {
  const t = useT();
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase();
    if (!keyword) return summaries;
    return summaries.filter((item) => {
      return (
        item.name.toLocaleLowerCase().includes(keyword) ||
        item.purpose.toLocaleLowerCase().includes(keyword) ||
        (item.workspaceName?.toLocaleLowerCase().includes(keyword) ?? false) ||
        item.coordinatorProvider.toLocaleLowerCase().includes(keyword)
      );
    });
  }, [summaries, query]);

  const rows = filtered.map((summary) => (
    <BotSummaryRow
      key={summary.id}
      summary={summary}
      selected={summary.id === selectedBotId}
      onSelect={() => onSelectBot(summary.id)}
    />
  ));

  const archivedToggleBtn = (
    <button
      type="button"
      className="bots-list-archive-toggle"
      aria-pressed={includeArchived}
      onClick={() => onToggleIncludeArchived(!includeArchived)}
    >
      <Archive size={13} aria-hidden="true" />
      <span>
        {includeArchived ? t("bots.hideArchived") : t("bots.showArchived")}
      </span>
    </button>
  );

  const stopAllBanner =
    hasActiveRuns && onStopAll ? (
      <div className="bots-list-stop-all">
        <Button
          variant="danger"
          className="bots-list-stop-all-btn"
          disabled={stoppingAll}
          onClick={onStopAll}
        >
          <OctagonX size={13} aria-hidden="true" />
          <span>
            {stoppingAll ? t("bots.stopAllRunning") : t("bots.stopAll")}
          </span>
        </Button>
      </div>
    ) : null;

  if (variant === "sidebar") {
    return (
      <SecondarySidebar
        id="braid-bots-sidebar"
        className={clsx("bots-sidebar", className)}
        ariaLabel={t("bots.listAria")}
        title={t("bots.title")}
        onTitleClick={() => onSelectBot(null)}
        headerActions={
          onRefresh ? (
            <IconButton
              label={t("common.refresh")}
              className="ui-secondary-sidebar-icon-btn"
              disabled={loading}
              onClick={onRefresh}
            >
              <RefreshCw
                size={14}
                className={loading ? "bots-spin-icon" : undefined}
                aria-hidden="true"
              />
            </IconButton>
          ) : undefined
        }
        search={{
          query,
          onQueryChange: setQuery,
          toggleLabel: t("bots.searchAria"),
          inputLabel: t("bots.searchAria"),
          placeholder: t("bots.searchPlaceholder"),
          clearLabel: t("common.clearSearch"),
        }}
        primaryAction={{
          label: t("bots.newBot"),
          icon: <Plus size={15} aria-hidden="true" />,
          onClick: onCreateBot,
        }}
        banner={stopAllBanner}
        isEmpty={filtered.length === 0}
        emptyMessage={
          summaries.length === 0
            ? t("bots.emptyTitle")
            : t("bots.emptyFiltered")
        }
        footer={archivedToggleBtn}
      >
        {rows}
      </SecondarySidebar>
    );
  }

  return (
    <aside
      className={clsx("bots-list-panel", className)}
      aria-label={t("bots.listAria")}
    >
      <div className="bots-list-head">
        <h2 className="bots-list-title">{t("bots.title")}</h2>
        <div className="bots-list-head-actions">
          {onRefresh && (
            <IconButton
              label={t("common.refresh")}
              disabled={loading}
              onClick={onRefresh}
            >
              <RefreshCw
                size={14}
                className={loading ? "bots-spin-icon" : undefined}
                aria-hidden="true"
              />
            </IconButton>
          )}
          <Button
            variant="primary"
            className="bots-list-new-btn"
            onClick={onCreateBot}
          >
            <Plus size={14} aria-hidden="true" />
            <span>{t("bots.newBot")}</span>
          </Button>
        </div>
      </div>

      <div className="bots-list-search-row">
        <div className="bots-list-search">
          <Search size={13} aria-hidden="true" />
          <input
            type="search"
            className="bots-list-search-input"
            aria-label={t("bots.searchAria")}
            placeholder={t("bots.searchPlaceholder")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                setQuery("");
              }
            }}
          />
          {query && (
            <IconButton
              label={t("common.clearSearch")}
              className="bots-list-search-clear"
              onClick={() => setQuery("")}
            >
              <X size={12} aria-hidden="true" />
            </IconButton>
          )}
        </div>
      </div>

      {stopAllBanner}

      <ScrollArea className="bots-list-scroll">
        <div className="bots-list-items">
          {filtered.length === 0 ? (
            <p className="bots-list-empty">
              {summaries.length === 0
                ? t("bots.emptyTitle")
                : t("bots.emptyFiltered")}
            </p>
          ) : (
            rows
          )}
        </div>
      </ScrollArea>

      <div className="bots-list-footer">{archivedToggleBtn}</div>
    </aside>
  );
}
