import { AlertTriangle, X } from "lucide-react";
import { Button, IconButton, ProviderDot } from "../../components/ui";
import { formatNumber, useI18n } from "../../i18n";
import type { QuotaHandoffSuggestion } from "./continuation-detect";

export interface QuotaHandoffBannerProps {
  suggestion: QuotaHandoffSuggestion;
  disabled?: boolean;
  onHandoff: (targetProviderId?: string) => void;
  onDismiss: () => void;
}

/**
 * Dismissible banner above the Composer triggered when a task hits a rate/quota
 * limit (including ACP `-32003` / `quota_exhausted`) or local quota drops to
 * `<= 2%`, offering one-click handoff to a ranked ready alternative agent.
 */
export function QuotaHandoffBanner({
  suggestion,
  disabled = false,
  onHandoff,
  onDismiss,
}: QuotaHandoffBannerProps) {
  const { locale, t } = useI18n();

  const message =
    suggestion.reason === "error"
      ? suggestion.rpcCode === -32003
        ? t("conversation.quotaHandoff.bannerErrorRpc", {
            provider: suggestion.sourceProviderName,
            code: "-32003",
          })
        : t("conversation.quotaHandoff.bannerError", {
            provider: suggestion.sourceProviderName,
          })
      : t("conversation.quotaHandoff.bannerLowQuota", {
          provider: suggestion.sourceProviderName,
          percent: formatNumber(
            suggestion.remainingPercent ?? 0,
            { maximumFractionDigits: 1 },
            locale,
          ),
        });

  const primary = suggestion.primaryTarget;

  return (
    <section
      className="composer-handoff-banner composer-handoff-banner--quota"
      role="status"
      aria-label={t("conversation.quotaHandoff.aria")}
      data-testid="quota-handoff-banner"
      data-reason={suggestion.reason}
    >
      <div className="composer-handoff-banner-body">
        <AlertTriangle
          size={14}
          className="composer-handoff-banner-icon"
          aria-hidden="true"
        />
        <span className="composer-handoff-banner-text" title={message}>
          {message}
        </span>
      </div>
      <div className="composer-handoff-banner-actions">
        {primary && (
          <Button
            type="button"
            className="composer-handoff-banner-primary"
            disabled={disabled}
            onClick={() => onHandoff(primary.id)}
          >
            <ProviderDot provider={primary.id} />
            <span>
              {t("conversation.quotaHandoff.handoffTo", {
                provider: primary.displayName,
              })}
            </span>
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          className="composer-handoff-banner-secondary"
          disabled={disabled}
          onClick={() => onHandoff(undefined)}
        >
          {t("conversation.quotaHandoff.chooseOther")}
        </Button>
        <IconButton
          label={t("conversation.quotaHandoff.dismiss")}
          onClick={onDismiss}
        >
          <X size={13} aria-hidden="true" />
        </IconButton>
      </div>
    </section>
  );
}
