import { useT } from "../../i18n";
import { selectHasActiveBotRuns, useBotsStore } from "../../stores/bots";
import { useUiStore } from "../../stores/ui";
import { BotList } from "../bots/BotList";
import "../bots/bots.css";
import {
  openBotWorkspace,
  openCreateBot,
  stopAllBotsWithFeedback,
} from "./navigation";
import "./bot-shell.css";

/** Shell secondary sidebar mounted when `view === "bots"`, wrapping WP-157 `<BotList variant="sidebar" />`. */
export function BotSidebar() {
  const t = useT();
  const summaries = useBotsStore((state) => state.summaries);
  const includeArchived = useBotsStore((state) => state.includeArchived);
  const summariesLoading = useBotsStore((state) => state.summariesLoading);
  const stoppingAll = useBotsStore((state) => state.stoppingAll);
  const hasActiveRuns = useBotsStore(selectHasActiveBotRuns);
  const loadSummaries = useBotsStore((state) => state.loadSummaries);
  const refreshSummaries = useBotsStore((state) => state.refreshSummaries);
  const selectedBotId = useUiStore((state) => state.selectedBotId);

  return (
    <div
      className="bot-shell-sidebar-host"
      title={hasActiveRuns ? t("botShell.stopAll.scopeNote") : undefined}
    >
      <BotList
        variant="sidebar"
        summaries={summaries}
        selectedBotId={selectedBotId}
        onSelectBot={(botId) => openBotWorkspace(botId)}
        onCreateBot={() => openCreateBot(null)}
        includeArchived={includeArchived}
        onToggleIncludeArchived={(include) => {
          void loadSummaries(include).catch(() => undefined);
        }}
        loading={summariesLoading}
        onRefresh={() => void refreshSummaries().catch(() => undefined)}
        onStopAll={() => void stopAllBotsWithFeedback()}
        hasActiveRuns={hasActiveRuns}
        stoppingAll={stoppingAll}
      />
    </div>
  );
}
