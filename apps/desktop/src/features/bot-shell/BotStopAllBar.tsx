import { OctagonX } from "lucide-react";
import { useState } from "react";
import { Button } from "../../components/ui";
import { useT } from "../../i18n";
import { selectHasActiveBotRuns, useBotsStore } from "../../stores/bots";
import { stopAllBotsWithFeedback } from "./navigation";
import "./bot-shell.css";

export interface BotStopAllBarProps {
  /** Render a recent stop report after clicking Stop All in this mounted panel. */
  showLastReport?: boolean;
}

/**
 * Explicitly scoped "Stop All Bots" bar rendered in the unified inbox while any Bot has active runs.
 * Makes clear that stopping cancels active Bot-managed turns only and never affects ordinary sessions.
 */
export function BotStopAllBar({ showLastReport = true }: BotStopAllBarProps) {
  const t = useT();
  const hasActiveRuns = useBotsStore(selectHasActiveBotRuns);
  const stoppingAll = useBotsStore((state) => state.stoppingAll);
  const lastStopReport = useBotsStore((state) => state.lastStopReport);
  const [stoppedHere, setStoppedHere] = useState(false);

  const visibleReport = showLastReport && stoppedHere ? lastStopReport : null;

  if (!hasActiveRuns && !visibleReport) {
    return null;
  }

  async function handleStopAll() {
    setStoppedHere(true);
    await stopAllBotsWithFeedback();
  }

  return (
    <section
      className="bot-stop-all-bar"
      aria-label={t("botShell.stopAll.aria")}
      data-testid="bot-stop-all-bar"
    >
      <div className="bot-stop-all-copy">
        <span className="bot-stop-all-scope">
          {t("botShell.stopAll.scopeNote")}
        </span>
        {visibleReport && (
          <span className="bot-stop-all-report" role="status">
            {t("botShell.stopAll.reportSummary", {
              requested: visibleReport.requestedCount,
              unverified: visibleReport.unverifiedCount,
            })}
          </span>
        )}
      </div>
      {hasActiveRuns && (
        <Button
          type="button"
          variant="danger"
          className="bot-stop-all-btn"
          disabled={stoppingAll}
          onClick={() => void handleStopAll()}
        >
          <OctagonX size={12} aria-hidden="true" />
          <span>
            {stoppingAll ? t("bots.stopAllRunning") : t("bots.stopAll")}
          </span>
        </Button>
      )}
    </section>
  );
}
