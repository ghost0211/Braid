import type { BotStep, ProviderInfo, TaskId } from "@braid/protocol-ts";
import {
  AlertTriangle,
  BookmarkPlus,
  ExternalLink,
  GitBranch,
  Info,
} from "lucide-react";
import { Button, ProviderDot } from "../../components/ui";
import { formatNumber, useI18n } from "../../i18n";
import { BotStepStatusBadge } from "./BotAvatarIcon";
import {
  formatBotTarget,
  reasonCodeLabelKey,
  stopReasonLabelKey,
} from "./helpers";

export interface BotStepListProps {
  steps: readonly BotStep[];
  providers?: readonly ProviderInfo[];
  onOpenTask: (taskId: TaskId) => void;
  onSendExcerptToMemory?: (excerpt: string) => void;
  canSendToMemory?: boolean;
}

/** Shared structured display of Coordinator & Worker steps across Chat and Runs tabs. */
export function BotStepList({
  steps,
  providers,
  onOpenTask,
  onSendExcerptToMemory,
  canSendToMemory = true,
}: BotStepListProps) {
  const { locale, t } = useI18n();

  if (steps.length === 0) return null;

  return (
    <ol className="bots-step-list">
      {steps.map((step) => {
        const roleLabel =
          step.kind === "coordinator"
            ? t("bots.chat.stepCoordinator")
            : t("bots.chat.stepWorker", { ordinal: step.ordinal });
        const showStopReason =
          step.stopReason != null && step.stopReason !== "endTurn";
        const reasonText = step.reasonCode
          ? t(reasonCodeLabelKey(step.reasonCode))
          : null;
        const totalTokens =
          step.usageKnown && step.usage
            ? step.usage.input + step.usage.output
            : null;
        const hasExecuted =
          step.startedAt != null ||
          step.status === "completed" ||
          step.status === "incomplete" ||
          step.status === "failed" ||
          step.status === "interrupted";

        return (
          <li
            key={step.id}
            className="bots-step-card"
            data-step-kind={step.kind}
            data-step-status={step.status}
          >
            <div className="bots-step-head">
              <div className="bots-step-head-left">
                <span className="bots-step-role">{roleLabel}</span>
                <span className="bots-step-title">{step.title}</span>
              </div>
              <div className="bots-step-head-right">
                <BotStepStatusBadge status={step.status} />
                {showStopReason && step.stopReason && (
                  <span
                    className="bots-mini-tag"
                    data-tone={
                      step.stopReason === "error" ||
                      step.stopReason === "refusal"
                        ? "danger"
                        : "warning"
                    }
                  >
                    {t(stopReasonLabelKey(step.stopReason))}
                  </span>
                )}
              </div>
            </div>

            <div className="bots-step-meta">
              <span className="bots-step-target">
                <ProviderDot provider={step.target.provider} />
                <span>{formatBotTarget(step.target, providers)}</span>
              </span>
              {step.worktreeBranch && (
                <span
                  className="bots-step-meta-item bots-mono"
                  title={step.worktreePath ?? step.worktreeBranch}
                >
                  <GitBranch size={11} aria-hidden="true" />
                  <span>
                    {t("bots.chat.worktreeLabel", {
                      branch: step.worktreeBranch,
                    })}
                  </span>
                </span>
              )}
              {step.diffStats && step.diffStats.files > 0 && (
                <span className="bots-step-meta-item bots-mono">
                  {t("bots.chat.diffStats", {
                    files: step.diffStats.files,
                    additions: step.diffStats.additions,
                    deletions: step.diffStats.deletions,
                  })}
                </span>
              )}
              {totalTokens !== null ? (
                <span className="bots-step-meta-item">
                  {t("bots.usage.tokensSummary", {
                    total: formatNumber(totalTokens, undefined, locale),
                    input: formatNumber(
                      step.usage?.input ?? 0,
                      undefined,
                      locale,
                    ),
                    output: formatNumber(
                      step.usage?.output ?? 0,
                      undefined,
                      locale,
                    ),
                  })}
                </span>
              ) : hasExecuted ? (
                <span className="bots-step-meta-item bots-muted">
                  {t("bots.usage.stepUnknown")}
                </span>
              ) : null}
            </div>

            {step.status === "waitingApproval" && (
              <div className="bots-banner" data-tone="warning" role="status">
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{t("bots.chat.waitingApprovalHint")}</span>
              </div>
            )}

            {step.status === "waitingQuestion" && (
              <div className="bots-banner" data-tone="warning" role="status">
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{t("bots.chat.waitingQuestionHint")}</span>
              </div>
            )}

            {reasonText && (
              <div
                className="bots-banner"
                data-tone={
                  step.status === "failed" || step.status === "blocked"
                    ? "danger"
                    : "warning"
                }
                role="status"
              >
                <Info size={13} aria-hidden="true" />
                <span>{reasonText}</span>
              </div>
            )}

            {step.summary && (
              <div className="bots-step-summary" data-selection-zone="true">
                <p>{step.summary}</p>
              </div>
            )}

            {step.error && !reasonText && (
              <p className="bots-step-error" role="alert">
                {step.error}
              </p>
            )}

            <div className="bots-step-actions">
              {step.taskMissing ? (
                <span className="bots-step-missing-note" role="status">
                  <AlertTriangle size={12} aria-hidden="true" />
                  <span>{t("bots.chat.taskMissingNotice")}</span>
                </span>
              ) : step.taskId ? (
                <div className="bots-step-session-group">
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => onOpenTask(step.taskId as TaskId)}
                  >
                    <ExternalLink size={12} aria-hidden="true" />
                    <span>{t("bots.chat.openOriginalSession")}</span>
                  </Button>
                  <span className="bots-step-takeover-note">
                    {t("bots.chat.takeoverNotice")}
                  </span>
                </div>
              ) : null}

              {step.summary && onSendExcerptToMemory && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={!canSendToMemory}
                  onClick={() => onSendExcerptToMemory(step.summary as string)}
                >
                  <BookmarkPlus size={12} aria-hidden="true" />
                  <span>{t("bots.chat.sendToMemoryDraft")}</span>
                </Button>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
