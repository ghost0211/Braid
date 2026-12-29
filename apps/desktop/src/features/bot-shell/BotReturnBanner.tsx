import { ArrowLeft, Bot, GitCompareArrows } from "lucide-react";
import { useMemo } from "react";
import { Button } from "../../components/ui";
import { useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useSelectedTask, useUiStore } from "../../stores/ui";
import { isScratchWorkspace } from "../../stores/workspaces";
import { findBotContextForTask } from "./inbox-dedup";
import { returnToOriginBotRun } from "./navigation";
import "./bot-shell.css";

/**
 * Compact top banner shown inside a Bot-managed Braid Task conversation, giving a
 * one-click path to inspect Diff or return to the originating Bot Run.
 */
export function BotReturnBanner() {
  const t = useT();
  const task = useSelectedTask();
  const explicitContext = useUiStore((state) => state.botReturnContext);
  const openRightPanel = useUiStore((state) => state.openRightPanel);
  const summaries = useBotsStore((state) => state.summaries);
  const runsById = useBotsStore((state) => state.runsById);

  const context = useMemo(() => {
    if (!task) return null;
    if (explicitContext && explicitContext.taskId === task.id) {
      return explicitContext;
    }
    return findBotContextForTask(task.id, summaries, runsById);
  }, [task, explicitContext, summaries, runsById]);

  if (!task || !context) return null;

  const canViewDiff = !isScratchWorkspace(task.workspaceId);

  return (
    <section
      className="bot-return-banner"
      aria-label={t("botShell.return.bannerAria")}
      data-testid="bot-return-banner"
    >
      <div className="bot-return-banner-info">
        <Bot size={15} className="bot-return-banner-icon" aria-hidden="true" />
        <div className="bot-return-banner-text">
          <span className="bot-return-banner-title">
            {t("botShell.return.fromBot", { botName: context.botName })}
          </span>
          <span className="bot-return-banner-note">
            {t("bots.chat.takeoverNotice")}
          </span>
        </div>
      </div>

      <div className="bot-return-banner-actions">
        {canViewDiff && (
          <Button
            type="button"
            variant="default"
            onClick={() => openRightPanel("changes")}
          >
            <GitCompareArrows size={13} aria-hidden="true" />
            <span>{t("botShell.return.viewDiff")}</span>
          </Button>
        )}
        <Button
          type="button"
          variant="primary"
          onClick={() => returnToOriginBotRun(context)}
        >
          <ArrowLeft size={13} aria-hidden="true" />
          <span>{t("botShell.return.backToRun")}</span>
        </Button>
      </div>
    </section>
  );
}
