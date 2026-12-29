import { ChevronDown, ChevronRight, Plus } from "lucide-react";
import { useMemo } from "react";
import { IconButton, StatusIcon } from "../../components/ui";
import { useT } from "../../i18n";
import {
  isBotRunActiveStatus,
  selectActiveBotCount,
  selectTotalPendingCount,
  useBotsStore,
} from "../../stores/bots";
import { useUiStore } from "../../stores/ui";
import { BotAvatarIcon } from "../bots/BotAvatarIcon";
import { openBotWorkspace, openCreateBot } from "./navigation";
import { refreshBotShellSync } from "./sync";
import "./bot-shell.css";

/** Persisted group ID stored in `useUiStore.collapsedGroups` (layout-prefs). */
export const BOTS_SIDEBAR_GROUP_ID = "section:bots";

const MAX_INLINE_BOTS = 5;

/**
 * Compact collapsible "My Bots" section mounted in the main task Sidebar.
 * Shows active/running status, pending badge count, and quick "New Bot" creation without
 * crowding the existing project list or bottom scratch-chat dock.
 */
export function SidebarBotsSection() {
  const t = useT();
  const summaries = useBotsStore((state) => state.summaries);
  const summariesError = useBotsStore((state) => state.summariesError);
  const activeBotCount = useBotsStore(selectActiveBotCount);
  const totalPendingCount = useBotsStore(selectTotalPendingCount);

  const view = useUiStore((state) => state.view);
  const selectedBotId = useUiStore((state) => state.selectedBotId);
  const collapsedGroups = useUiStore((state) => state.collapsedGroups);
  const toggleGroup = useUiStore((state) => state.toggleGroup);

  const expanded = !collapsedGroups.includes(BOTS_SIDEBAR_GROUP_ID);

  const visibleBots = useMemo(() => {
    const nonArchived = summaries.filter((item) => !item.archived);
    // Prioritize bots with pending items or active runs, then recently updated.
    return [...nonArchived].sort((a, b) => {
      const aActive =
        a.currentRun && isBotRunActiveStatus(a.currentRun.status) ? 1 : 0;
      const bActive =
        b.currentRun && isBotRunActiveStatus(b.currentRun.status) ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      if (a.pendingCount !== b.pendingCount)
        return b.pendingCount - a.pendingCount;
      return b.updatedAt - a.updatedAt;
    });
  }, [summaries]);

  const inlineBots = visibleBots.slice(0, MAX_INLINE_BOTS);
  const overflowCount = Math.max(0, visibleBots.length - inlineBots.length);

  return (
    <section
      className="sidebar-bots-section"
      aria-label={t("botShell.sidebar.sectionAria")}
      data-expanded={expanded}
      data-empty={visibleBots.length === 0 || undefined}
      data-testid="sidebar-bots-section"
    >
      <div className="sidebar-bots-header">
        <button
          type="button"
          className="sidebar-bots-toggle"
          aria-expanded={expanded}
          aria-label={t("botShell.sidebar.toggleAria", {
            count: visibleBots.length,
          })}
          onClick={() => toggleGroup(BOTS_SIDEBAR_GROUP_ID)}
        >
          {expanded ? (
            <ChevronDown size={13} aria-hidden="true" />
          ) : (
            <ChevronRight size={13} aria-hidden="true" />
          )}
          <span className="sidebar-bots-title">{t("bots.title")}</span>
          <span className="sidebar-bots-indicators">
            {activeBotCount > 0 && (
              <span
                className="sidebar-bots-running-pill"
                data-testid="sidebar-bots-running"
                title={t("botShell.sidebar.runningBadge", {
                  count: activeBotCount,
                })}
              >
                <StatusIcon status="running" />
                <span>{activeBotCount}</span>
              </span>
            )}
            {totalPendingCount > 0 && (
              <span
                className="sidebar-bots-pending-pill"
                data-testid="sidebar-bots-pending"
                title={t("botShell.sidebar.pendingBadge", {
                  count: totalPendingCount,
                })}
              >
                {totalPendingCount}
              </span>
            )}
          </span>
        </button>

        <IconButton
          label={t("bots.newBot")}
          className="sidebar-section-icon"
          onClick={() => openCreateBot(null)}
        >
          <Plus size={14} aria-hidden="true" />
        </IconButton>
      </div>

      {expanded && (
        <div className="sidebar-bots-list">
          {summariesError && (
            <div className="sidebar-bots-error-row" role="status">
              <span>{t("botShell.sidebar.loadFailed")}</span>
              <button
                type="button"
                className="sidebar-bots-retry-btn"
                onClick={() => refreshBotShellSync()}
              >
                {t("common.retry")}
              </button>
            </div>
          )}

          {visibleBots.length === 0 ? (
            <button
              type="button"
              className="sidebar-bots-empty-btn"
              onClick={() => openCreateBot(null)}
            >
              <Plus size={12} aria-hidden="true" />
              <span>{t("botShell.sidebar.emptyAction")}</span>
            </button>
          ) : (
            <>
              {inlineBots.map((bot) => {
                const isActive = Boolean(
                  bot.currentRun && isBotRunActiveStatus(bot.currentRun.status),
                );
                const selected = view === "bots" && selectedBotId === bot.id;
                return (
                  <button
                    key={bot.id}
                    type="button"
                    className="sidebar-bots-row"
                    data-active={selected || undefined}
                    data-running={isActive || undefined}
                    data-disabled={!bot.enabled || undefined}
                    aria-current={selected ? "page" : undefined}
                    onClick={() =>
                      openBotWorkspace(bot.id, bot.currentRun?.id ?? null)
                    }
                  >
                    <span
                      className="sidebar-bots-row-avatar"
                      aria-hidden="true"
                    >
                      <BotAvatarIcon avatar={bot.avatar} size={14} />
                    </span>
                    <span className="sidebar-bots-row-name" title={bot.name}>
                      {bot.name}
                    </span>
                    <span className="sidebar-bots-row-badges">
                      {isActive && (
                        <span className="sidebar-bots-row-running">
                          <StatusIcon status="running" />
                        </span>
                      )}
                      {bot.pendingCount > 0 && (
                        <span
                          className="sidebar-bots-pending-pill"
                          title={t("bots.list.pendingCount", {
                            count: bot.pendingCount,
                          })}
                        >
                          <span aria-hidden="true">{bot.pendingCount}</span>
                          <span className="sr-only">
                            {t("bots.list.pendingCount", {
                              count: bot.pendingCount,
                            })}
                          </span>
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}

              {overflowCount > 0 && (
                <button
                  type="button"
                  className="sidebar-bots-more-btn"
                  onClick={() => openBotWorkspace()}
                >
                  <span>
                    {t("botShell.sidebar.viewAllCount", {
                      count: visibleBots.length,
                    })}
                  </span>
                </button>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
