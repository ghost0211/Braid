import clsx from "clsx";
import { Triangle } from "lucide-react";
import { useEffect } from "react";
import { registerCommand } from "../../app/commands";
import { Popover } from "../../components/ui";
import { useT, zhCN } from "../../i18n";
import { commandSearchSynonyms } from "../../i18n/search-keywords";
import { useApprovalsStore } from "../../stores/approvals";
import { ApprovalInbox } from "./ApprovalInbox";
import "./approvals.css";

/**
 * Titlebar approval counter badge that owns the global approvals subscription
 * and opens the ApprovalInbox popover.
 */
export function ApprovalBadge() {
  const t = useT();
  const count = useApprovalsStore((state) => state.pending.length);
  const inboxOpen = useApprovalsStore((state) => state.inboxOpen);
  const setInboxOpen = useApprovalsStore((state) => state.setInboxOpen);

  useEffect(() => {
    const disconnect = useApprovalsStore.getState().connect();
    const unregister = registerCommand({
      id: "approvals.inbox",
      title: zhCN["command.approvalsInbox"],
      titleKey: "command.approvalsInbox",
      keywords: commandSearchSynonyms.approvalsInbox,
      run: () => useApprovalsStore.getState().setInboxOpen(true),
    });
    return () => {
      unregister();
      disconnect();
    };
  }, []);

  const label =
    count > 0
      ? t("titlebar.approval.pillAria", { count })
      : t("approvals.badgeEmptyAria");

  return (
    <Popover.Root open={inboxOpen} onOpenChange={setInboxOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={clsx(
            "titlebar-pill approval-badge",
            count > 0 ? "titlebar-pill-approval" : "approval-badge--empty",
          )}
          aria-label={label}
          title={
            count > 0
              ? t("titlebar.approval.pill", { count })
              : t("approvals.badgeEmptyTitle")
          }
          data-count={count}
          data-tauri-drag-region="false"
        >
          <Triangle size={11} aria-hidden="true" />
          <span className="approval-badge-count">{count}</span>
          <span className="titlebar-status-label">
            {t("approvals.badgeLabel")}
          </span>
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
