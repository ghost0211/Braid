import { Layers } from "lucide-react";
import { Button } from "../../components/ui";
import { useT } from "../../i18n";
import type { ContinuationSuggestion } from "./continuation-detect";

export interface ContinuationBannerProps {
  suggestion: ContinuationSuggestion;
  disabled?: boolean;
  onContinue: () => void;
  onDismiss: () => void;
}

/**
 * Lightweight dismissible banner above the Composer suggesting a clean
 * same-agent compact continuation when a session grows long, fills the context
 * window, or resumes after a long break.
 */
export function ContinuationBanner({
  suggestion,
  disabled = false,
  onContinue,
  onDismiss,
}: ContinuationBannerProps) {
  const t = useT();

  const message =
    suggestion.reason === "context"
      ? t("conversation.continuation.bannerContext", {
          percent: suggestion.contextPercent ?? 75,
        })
      : suggestion.reason === "turns"
        ? t("conversation.continuation.bannerTurns", {
            count: suggestion.turnCount,
          })
        : t("conversation.continuation.bannerStale", {
            count: suggestion.turnCount,
            hours: suggestion.idleHours ?? 12,
          });

  return (
    <section
      className="composer-handoff-banner composer-handoff-banner--continue"
      role="status"
      aria-label={t("conversation.continuation.aria")}
      data-testid="continuation-banner"
      data-reason={suggestion.reason}
    >
      <div className="composer-handoff-banner-body">
        <Layers
          size={14}
          className="composer-handoff-banner-icon"
          aria-hidden="true"
        />
        <span className="composer-handoff-banner-text" title={message}>
          {message}
        </span>
      </div>
      <div className="composer-handoff-banner-actions">
        <Button
          type="button"
          className="composer-handoff-banner-primary"
          disabled={disabled}
          onClick={onContinue}
        >
          {t("conversation.continuation.actionContinue")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          className="composer-handoff-banner-secondary"
          onClick={onDismiss}
        >
          {t("conversation.continuation.actionDismiss")}
        </Button>
      </div>
    </section>
  );
}
