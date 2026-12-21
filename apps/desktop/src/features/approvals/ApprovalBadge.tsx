import clsx from "clsx";
import { AlertOctagon, Triangle } from "lucide-react";
import { useEffect } from "react";
import { registerCommand } from "../../app/commands";
import { Popover } from "../../components/ui";
import { useT, zhCN } from "../../i18n";
import { commandSearchSynonyms } from "../../i18n/search-keywords";
import { useApprovalsStore } from "../../stores/approvals";
import { useQuestionsStore } from "../../stores/questions";
import { ApprovalInbox } from "./ApprovalInbox";
import { useAttentionInbox, usePendingInboxCount } from "./pending-count";
import "./approvals.css";

/**
 * Titlebar approval counter badge that owns the global approvals subscription
 * and opens the unified ApprovalInbox popover.
 */
export function ApprovalBadge() {
  const t = useT();
  const count = usePendingInboxCount();
  const { counts } = useAttentionInbox();
  const inboxOpen = useApprovalsStore((state) => state.inboxOpen);
  const setInboxOpen = useApprovalsStore((state) => state.setInboxOpen);

  useEffect(() => {
    const disconnectApprovals = useApprovalsStore.getState().connect();
    const disconnectQuestions = useQuestionsStore.getState().connect();
    const unregister = registerCommand({
      id: "approvals.inbox",
      title: zhCN["command.approvalsInbox"],
      titleKey: "command.approvalsInbox",
      keywords: commandSearchSynonyms.approvalsInbox,
      run: () => useApprovalsStore.getState().setInboxOpen(true),
    });
    return () => {
      unregister();
      disconnectQuestions();
      disconnectApprovals();
    };
  }, []);

  const tone =
    count > 0
      ? "approval"
      : counts.failed > 0
        ? "failed"
        : counts.all > 0
          ? "attention"
          : "empty";

  const displayCount =
    tone === "approval"
      ? count
      : tone === "failed"
        ? counts.failed
        : tone === "attention"
          ? counts.all
          : 0;

  const ariaLabel =
    tone === "approval"
      ? t("titlebar.approval.pillAria", { count })
      : tone === "failed"
        ? t("attention.badge.failedAria", { count: counts.failed })
        : tone === "attention"
          ? t("attention.badge.attentionAria", { count: counts.all })
          : t("approvals.badgeEmptyAria");

  const titleText =
    tone === "approval"
      ? t("titlebar.approval.pill", { count })
      : tone === "failed"
        ? t("attention.badge.failedAria", { count: counts.failed })
        : tone === "attention"
          ? t("attention.badge.attentionAria", { count: counts.all })
          : t("approvals.badgeEmptyTitle");

  const statusText =
    tone === "failed"
      ? t("attention.badge.failedLabel")
      : t("approvals.badgeLabel");

  return (
    <Popover.Root open={inboxOpen} onOpenChange={setInboxOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={clsx(
            "titlebar-pill approval-badge",
            tone === "approval" && "titlebar-pill-approval",
            tone === "failed" && "approval-badge--failed",
            (tone === "attention" || tone === "empty") &&
              "approval-badge--empty",
            tone === "attention" && "approval-badge--subtle",
          )}
          aria-label={ariaLabel}
          title={titleText}
          data-count={count}
          data-blocking-count={counts.blocking}
          data-total-count={counts.all}
          data-tone={tone}
          data-tauri-drag-region="false"
        >
          {tone === "failed" ? (
            <AlertOctagon size={11} aria-hidden="true" />
          ) : (
            <Triangle size={11} aria-hidden="true" />
          )}
          <span className="approval-badge-count">{displayCount}</span>
          <span className="titlebar-status-label">{statusText}</span>
          {tone === "approval" && counts.failed > 0 && (
            <span className="approval-badge-urgent-dot" aria-hidden="true" />
          )}
        </button>
      </Popover.Trigger>
      <Popover.Content
        align="end"
        sideOffset={6}
        className="approval-inbox-popover"
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <ApprovalInbox onClose={() => setInboxOpen(false)} />
      </Popover.Content>
    </Popover.Root>
  );
}
