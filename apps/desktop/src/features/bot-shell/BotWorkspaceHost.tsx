import type { BotId, BotRunId, TaskId } from "@braid/protocol-ts";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { Button } from "../../components/ui";
import { useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useUiStore } from "../../stores/ui";
import { BotsView } from "../bots/BotsView";
import { openTaskFromBotRun } from "./navigation";
import "./bot-shell.css";

/**
 * Mounts WP-157 `<BotsView />` inside AppShell with controlled bot/run/tab routing,
 * single-owner global sync (`enableAutoPolling={false}`), no duplicate list pane
 * (`showListPane={false}`), and graceful missing-task fallback feedback.
 */
export function BotWorkspaceHost() {
  const t = useT();
  const selectedBotId = useUiStore((state) => state.selectedBotId);
  const selectedBotRunId = useUiStore((state) => state.selectedBotRunId);
  const selectedBotTab = useUiStore((state) => state.selectedBotTab);
  const missingBotTaskNotice = useUiStore(
    (state) => state.missingBotTaskNotice,
  );
  const selectBot = useUiStore((state) => state.selectBot);
  const selectBotRun = useUiStore((state) => state.selectBotRun);
  const setSelectedBotTab = useUiStore((state) => state.setSelectedBotTab);
  const setMissingBotTaskNotice = useUiStore(
    (state) => state.setMissingBotTaskNotice,
  );

  function handleSelectBot(botId: BotId | null) {
    selectBot(botId);
  }

  function handleSelectRun(runId: BotRunId | null) {
    selectBotRun(runId);
  }

  function handleOpenTask(taskId: TaskId) {
    const bots = useBotsStore.getState();
    const botId = selectedBotId ?? bots.selectedBotId;
    if (!botId) return;
    const summary = bots.summaries.find((item) => item.id === botId);
    const runId = selectedBotRunId ?? summary?.currentRun?.id ?? null;
    void openTaskFromBotRun({
      taskId,
      botId,
      botName: summary?.name ?? bots.profilesById[botId]?.name ?? botId,
      runId,
      runGoalPreview: summary?.currentRun?.goalPreview,
      tab: selectedBotTab,
    });
  }

  return (
    <div className="bot-shell-workspace-wrap">
      {missingBotTaskNotice && (
        <div
          className="bot-shell-missing-banner"
          role="alert"
          data-testid="bot-missing-task-banner"
        >
          <div className="bot-shell-missing-body">
            <AlertTriangle size={15} aria-hidden="true" />
            <div className="bot-shell-missing-copy">
              <strong>
                {t("botShell.missingTask.bannerTitle", {
                  taskId: missingBotTaskNotice.taskId,
                })}
              </strong>
              <span>{t("botShell.missingTask.bannerDesc")}</span>
            </div>
          </div>
          <div className="bot-shell-missing-actions">
            {missingBotTaskNotice.runId && (
              <Button
                type="button"
                variant="default"
                onClick={() => {
                  const runId = missingBotTaskNotice.runId;
                  if (runId) {
                    void useBotsStore
                      .getState()
                      .loadRunDetail(runId)
                      .catch(() => undefined);
                  }
                  void useBotsStore
                    .getState()
                    .refreshSummaries()
                    .catch(() => undefined);
                }}
              >
                <RefreshCw size={12} aria-hidden="true" />
                <span>{t("bots.chat.refreshRun")}</span>
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              onClick={() => setMissingBotTaskNotice(null)}
            >
              {t("botShell.missingTask.dismiss")}
            </Button>
          </div>
        </div>
      )}

      <BotsView
        botId={selectedBotId}
        runId={selectedBotRunId}
        tab={selectedBotTab}
        onSelectBot={handleSelectBot}
        onSelectRun={handleSelectRun}
        onTabChange={setSelectedBotTab}
        onOpenTask={handleOpenTask}
        showListPane={false}
        enableAutoPolling={false}
      />
    </div>
  );
}
