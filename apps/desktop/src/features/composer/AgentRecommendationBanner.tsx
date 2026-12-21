import type { AgentRecommendation, ProviderInfo } from "@braid/protocol-ts";
import { X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { IconButton, ProviderDot } from "../../components/ui";
import { formatNumber, useI18n } from "../../i18n";
import { api } from "../../lib/ipc";
import { SCRATCH_WORKSPACE_ID } from "../../stores/workspaces";
import {
  categoryLabelKey,
  headlineMetricLabelKey,
} from "../usage/QualityTelemetrySection";
import { canonicalProviderId, formatProviderName } from "../usage/usage-shared";
import "../usage/quality-telemetry.css";

export interface AgentRecommendationBannerProps {
  workspaceId: string | null;
  availableProviders: readonly ProviderInfo[];
  currentProviderId?: string;
  disabled?: boolean;
  onSelectProvider: (providerId: string) => void;
}

/**
 * Restrained one-line recommendation banner for NewTaskView.
 *
 * Strictly renders ONLY when:
 * - A concrete project workspace is selected (not scratch/free chat);
 * - Backend returns a high-confidence recommendation (`sampleTasks >= 3 && !lowConfidence`);
 * - The recommended provider is currently ready/available in this environment;
 * - The user is not already using that provider and has not dismissed the banner.
 */
export function AgentRecommendationBanner({
  workspaceId,
  availableProviders,
  currentProviderId,
  disabled = false,
  onSelectProvider,
}: AgentRecommendationBannerProps) {
  const { locale, t } = useI18n();
  const [recommendation, setRecommendation] =
    useState<AgentRecommendation | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  const effectiveWorkspaceId =
    workspaceId && workspaceId !== SCRATCH_WORKSPACE_ID ? workspaceId : null;

  useEffect(() => {
    if (!effectiveWorkspaceId) {
      setRecommendation(null);
      return;
    }
    let cancelled = false;
    setRecommendation(null);
    void api
      .agentQualityReport({
        workspaceId: effectiveWorkspaceId,
        days: 30,
        category: "all",
      })
      .then((report) => {
        if (cancelled) return;
        const rec = report.recommendation ?? null;
        if (rec && !rec.lowConfidence && rec.sampleTasks >= 3) {
          setRecommendation(rec);
        } else {
          setRecommendation(null);
        }
      })
      .catch(() => {
        if (!cancelled) setRecommendation(null);
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveWorkspaceId]);

  const targetProvider = useMemo(() => {
    if (!recommendation) return null;
    const recCanon = canonicalProviderId(recommendation.provider);
    return (
      availableProviders.find(
        (p) =>
          p.status === "ready" &&
          (p.id === recommendation.provider ||
            canonicalProviderId(p.id) === recCanon),
      ) ?? null
    );
  }, [availableProviders, recommendation]);

  if (
    !effectiveWorkspaceId ||
    !recommendation ||
    recommendation.lowConfidence ||
    recommendation.sampleTasks < 3 ||
    !targetProvider ||
    currentProviderId === targetProvider.id
  ) {
    return null;
  }

  const key = `${effectiveWorkspaceId}:${targetProvider.id}`;
  if (dismissedKey === key) {
    return null;
  }

  const providerName = formatProviderName(recommendation.provider);
  const metricLabel = t(headlineMetricLabelKey(recommendation.headlineMetric));
  const samples = formatNumber(recommendation.sampleTasks, undefined, locale);
  const message =
    recommendation.category === "all"
      ? t("telemetry.banner.projectAll", {
          samples,
          provider: providerName,
          metric: metricLabel,
          value: recommendation.headlineValue,
        })
      : t("telemetry.banner.projectCategory", {
          samples,
          category: t(categoryLabelKey(recommendation.category)),
          provider: providerName,
          metric: metricLabel,
          value: recommendation.headlineValue,
        });

  return (
    <section
      className="agent-rec-banner"
      aria-label={t("telemetry.banner.aria")}
      data-testid="agent-recommendation-banner"
    >
      <div className="agent-rec-banner-body">
        <ProviderDot provider={recommendation.provider} />
        <span className="agent-rec-banner-text">{message}</span>
        {recommendation.quotaHealthy === false && (
          <span className="agent-rec-banner-quota">
            {t("telemetry.banner.quotaTight")}
          </span>
        )}
      </div>
      <div className="agent-rec-banner-actions">
        <button
          type="button"
          className="agent-rec-banner-use"
          disabled={disabled}
          onClick={() => onSelectProvider(targetProvider.id)}
        >
          {t("telemetry.banner.useProvider")}
        </button>
        <IconButton
          label={t("telemetry.banner.dismiss")}
          onClick={() => setDismissedKey(key)}
        >
          <X size={13} aria-hidden="true" />
        </IconButton>
      </div>
    </section>
  );
}
