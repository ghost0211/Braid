import clsx from "clsx";
import {
  AlertOctagon,
  AlertTriangle,
  BellOff,
  Bot,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Clock3,
  CornerDownRight,
  FileDiff,
  HelpCircle,
  LoaderCircle,
  MoreHorizontal,
  Triangle,
  WifiOff,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Button,
  DropdownMenu,
  IconButton,
  Kbd,
  ProviderDot,
  toast,
} from "../../components/ui";
import {
  formatClockTime,
  formatElapsedCompact,
  type Locale,
  type MessageKey,
  useI18n,
  useT,
} from "../../i18n";
import { platformShortcut, shortcutLabel } from "../../lib/platform";
import { approvalKey, useApprovalsStore } from "../../stores/approvals";
import {
  SNOOZE_1H_MS,
  SNOOZE_15M_MS,
  useAttentionPrefsStore,
} from "../../stores/attention-prefs";
import { questionKey, useQuestionsStore } from "../../stores/questions";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { BotStopAllBar } from "../bot-shell/BotStopAllBar";
import { openBotWorkspace } from "../bot-shell/navigation";
import { parseApprovalDetail } from "./detail";
import {
  filterInboxItems,
  INBOX_FILTER_ORDER,
  type InboxFilter,
  type InboxItemKind,
  isBotInboxKind,
  jumpToNextAttentionTask,
  type UnifiedInboxItem,
} from "./inbox-items";
import { useAttentionInbox } from "./pending-count";
import {
  localizeOptionLabel,
  matchApprovalShortcutEvent,
  matchNextAttentionShortcutEvent,
  NEXT_ATTENTION_SHORTCUT,
  shortcutHintsForOptions,
} from "./shortcuts";
import "./approvals.css";

export interface ApprovalInboxProps {
  onClose?: () => void;
  autoFocus?: boolean;
}

const FILTER_LABEL_KEYS: Readonly<Record<InboxFilter, MessageKey>> = {
  all: "attention.filter.all",
  action: "attention.filter.action",
  problem: "attention.filter.problem",
  completed: "attention.filter.completed",
  muted: "attention.filter.muted",
};

const EMPTY_FILTER_KEYS: Readonly<Record<InboxFilter, MessageKey>> = {
  all: "approvals.badgeEmptyTitle",
  action: "attention.empty.action",
  problem: "attention.empty.problem",
  completed: "attention.empty.completed",
  muted: "attention.empty.muted",
};

function KindBadge({
  kind,
  disconnected,
}: {
  kind: InboxItemKind;
  disconnected: boolean;
}) {
  const t = useT();
  let labelKey: MessageKey;
  let icon = <Triangle size={10} aria-hidden="true" />;
  switch (kind) {
    case "approval":
      labelKey = "attention.kind.approval";
      icon = <Triangle size={10} aria-hidden="true" />;
      break;
    case "question":
      labelKey = "attention.kind.question";
      icon = <HelpCircle size={11} aria-hidden="true" />;
      break;
    case "botPlanConfirm":
      labelKey = "attention.kind.botPlanConfirm";
      icon = <ClipboardCheck size={11} aria-hidden="true" />;
      break;
    case "botReconcile":
      labelKey = "attention.kind.botReconcile";
      icon = <AlertTriangle size={11} aria-hidden="true" />;
      break;
    case "botReviewAccept":
      labelKey = "attention.kind.botReviewAccept";
      icon = <CheckCheck size={11} aria-hidden="true" />;
      break;
    case "failed":
      labelKey = disconnected
        ? "attention.kind.disconnected"
        : "attention.kind.failed";
      icon = disconnected ? (
        <WifiOff size={11} aria-hidden="true" />
      ) : (
        <AlertOctagon size={11} aria-hidden="true" />
      );
      break;
    case "stalled":
      labelKey = "attention.kind.stalled";
      icon = <Clock3 size={11} aria-hidden="true" />;
      break;
    case "completed":
      labelKey = "attention.kind.completed";
      icon = <CheckCircle2 size={11} aria-hidden="true" />;
      break;
  }

  return (
    <span
      className={clsx("attention-kind-badge", `attention-kind-badge--${kind}`)}
      data-kind={kind}
    >
      {icon}
      <span>{t(labelKey)}</span>
    </span>
  );
}

function AttentionItemControls({
  item,
  isTaskDirectlyMuted,
  isWorkspaceMuted,
  onSnooze,
  onMarkRead,
  onMarkUnread,
  onToggleMuteTask,
  onToggleMuteWorkspace,
}: {
  item: UnifiedInboxItem;
  isTaskDirectlyMuted: boolean;
  isWorkspaceMuted: boolean;
  onSnooze: (durationMs: number) => void;
  onMarkRead: () => void;
  onMarkUnread: () => void;
  onToggleMuteTask: () => void;
  onToggleMuteWorkspace: () => void;
}) {
  const t = useT();
  return (
    <div className="attention-item-controls">
      {!item.muted && (
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <Button
              variant="ghost"
              className="ui-icon-button attention-row-icon-btn"
              aria-label={t("attention.action.snooze")}
              title={t("attention.action.snooze")}
            >
              <Clock3 size={13} aria-hidden="true" />
            </Button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end">
            <DropdownMenu.Item onSelect={() => onSnooze(SNOOZE_15M_MS)}>
              {t("attention.action.snooze15m")}
            </DropdownMenu.Item>
            <DropdownMenu.Item onSelect={() => onSnooze(SNOOZE_1H_MS)}>
              {t("attention.action.snooze1h")}
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      )}

      {(item.task ||
        !isBotInboxKind(item.kind) ||
        (item.workspaceId && item.workspaceName)) && (
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <Button
              variant="ghost"
              className="ui-icon-button attention-row-icon-btn"
              aria-label={t("attention.action.muteOptions")}
              title={t("attention.action.muteOptions")}
            >
              <MoreHorizontal size={13} aria-hidden="true" />
            </Button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end">
            {item.task &&
              (item.unread ? (
                <DropdownMenu.Item onSelect={onMarkRead}>
                  {t("attention.action.markRead")}
                </DropdownMenu.Item>
              ) : (
                <DropdownMenu.Item onSelect={onMarkUnread}>
                  {t("attention.action.markUnread")}
                </DropdownMenu.Item>
              ))}
            {!isBotInboxKind(item.kind) && item.taskId && (
              <DropdownMenu.Item onSelect={onToggleMuteTask}>
                {isTaskDirectlyMuted
                  ? t("attention.action.unmuteTask")
                  : t("attention.action.muteTask")}
              </DropdownMenu.Item>
            )}
            {item.workspaceId && item.workspaceName && (
              <DropdownMenu.Item onSelect={onToggleMuteWorkspace}>
                {isWorkspaceMuted
                  ? t("attention.action.unmuteWorkspace", {
                      name: item.workspaceName,
                    })
                  : t("attention.action.muteWorkspace", {
                      name: item.workspaceName,
                    })}
              </DropdownMenu.Item>
            )}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      )}
    </div>
  );
}

function formatWaitLabel(
  waitingSince: number,
  nowMs: number,
  locale: Locale,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
): string {
  const duration = formatElapsedCompact(waitingSince, nowMs, locale);
  return t("attention.waitingFor", { duration });
}

interface UnifiedRowProps {
  item: UnifiedInboxItem;
  active: boolean;
  nowMs: number;
  submittingOptionId: string | null;
  submittingQuestion: boolean;
  isTaskDirectlyMuted: boolean;
  isWorkspaceMuted: boolean;
  onSelect: () => void;
  onOpenTask: () => void;
  onOpenBotRun?: (botId: string, runId: string) => void;
  onRespondApproval: (optionId: string) => void;
  onSkipQuestion: () => void;
  onMarkRead: () => void;
  onMarkUnread: () => void;
  onSnooze: (durationMs: number) => void;
  onToggleMuteTask: () => void;
  onToggleMuteWorkspace: () => void;
  onUnmutePrimary: () => void;
  registerRef: (node: HTMLLIElement | null) => void;
}

function UnifiedInboxRow({
  item,
  active,
  nowMs,
  submittingOptionId,
  submittingQuestion,
  isTaskDirectlyMuted,
  isWorkspaceMuted,
  onSelect,
  onOpenTask,
  onOpenBotRun,
  onRespondApproval,
  onSkipQuestion,
  onMarkRead,
  onMarkUnread,
  onSnooze,
  onToggleMuteTask,
  onToggleMuteWorkspace,
  onUnmutePrimary,
  registerRef,
}: UnifiedRowProps) {
  const { locale, t } = useI18n();
  const [showDiff, setShowDiff] = useState(false);

  const parsedApproval = useMemo(
    () =>
      item.approval
        ? parseApprovalDetail({
            title: item.approval.title,
            detail: item.approval.detail,
          })
        : null,
    [item.approval],
  );
  const shortcutHints = useMemo(
    () =>
      item.approval
        ? shortcutHintsForOptions(item.approval.options)
        : new Map<string, string>(),
    [item.approval],
  );

  const elapsedDuration = formatElapsedCompact(
    item.waitingSince,
    nowMs,
    locale,
  );
  const waitLabel = formatWaitLabel(item.waitingSince, nowMs, locale, t);
  const exactClock = formatClockTime(item.waitingSince, locale);

  let headline = item.title;
  if (item.kind === "question" && item.question) {
    const summaryTitle =
      item.question.title?.trim() ||
      item.question.questions[0]?.prompt?.trim() ||
      t("question.card.defaultTitle");
    const countLabel =
      item.question.questions.length === 1
        ? t("question.card.singleQuestionCount")
        : t("question.card.countBadge", {
            count: item.question.questions.length,
          });
    headline = `${summaryTitle} · ${countLabel}`;
  } else if (item.kind === "botPlanConfirm") {
    headline = item.botRunGoal
      ? t("attention.bot.planConfirmTitle", { goal: item.botRunGoal })
      : t("attention.bot.planConfirmFallback");
  } else if (item.kind === "botReviewAccept") {
    headline = item.botRunGoal
      ? t("attention.bot.reviewAcceptTitle", { goal: item.botRunGoal })
      : t("attention.bot.reviewAcceptFallback");
  } else if (item.kind === "botReconcile") {
    headline = item.botRunGoal
      ? t("attention.bot.reconcileTitle", { goal: item.botRunGoal })
      : t("attention.bot.reconcileFallback");
  } else if (item.kind === "failed") {
    headline = item.disconnected
      ? t("attention.disconnected.title")
      : t("attention.failed.title");
  } else if (item.kind === "stalled") {
    headline = t("attention.stalled.title", { duration: elapsedDuration });
  } else if (item.kind === "completed") {
    headline = t("attention.completed.title");
  }

  return (
    <li
      ref={registerRef}
      className={clsx(
        "approval-inbox-item",
        `approval-inbox-item--${item.kind}`,
        item.muted && "approval-inbox-item--muted",
      )}
      data-kind={item.kind}
      data-active={active ? "true" : undefined}
      aria-current={active ? "true" : undefined}
      onMouseDown={onSelect}
    >
      <div className="approval-inbox-meta">
        <KindBadge kind={item.kind} disconnected={item.disconnected} />
        {isBotInboxKind(item.kind) ? (
          <Bot
            size={12}
            className="attention-bot-meta-icon"
            aria-hidden="true"
          />
        ) : (
          <ProviderDot provider={item.provider} />
        )}
        <span className="approval-inbox-provider">{item.provider}</span>
        {item.workspaceName && (
          <span className="attention-workspace-tag" title={item.workspaceName}>
            {item.workspaceName}
          </span>
        )}
        {item.botLink && onOpenBotRun && (
          <button
            type="button"
            className="attention-bot-origin-tag"
            title={t("attention.bot.openRunLink")}
            onClick={() => {
              const link = item.botLink;
              if (link) onOpenBotRun(link.botId, link.runId);
            }}
          >
            <Bot size={10} aria-hidden="true" />
            <span>
              {t("attention.bot.originBadge", { name: item.botLink.botName })}
            </span>
          </button>
        )}
        <button
          type="button"
          className="approval-inbox-task"
          title={
            isBotInboxKind(item.kind)
              ? t("attention.bot.openRunLink")
              : t("approvals.switchTaskTitle", { title: item.taskTitle })
          }
          onClick={onOpenTask}
        >
          {item.taskTitle}
        </button>
        <time className="approval-inbox-time" title={exactClock}>
          {waitLabel}
        </time>
      </div>

      <div className="approval-inbox-title">{headline}</div>

      {item.kind === "botPlanConfirm" && (
        <p className="attention-bot-guard-note">
          {t("attention.bot.planShortcutGuardNote")}
        </p>
      )}

      {item.muted && item.mutedBy && (
        <div className="attention-muted-pill">
          <BellOff size={11} aria-hidden="true" />
          <span>
            {item.mutedBy === "workspace"
              ? t("attention.mutedBy.workspace")
              : t("attention.mutedBy.task")}
          </span>
        </div>
      )}

      {item.kind === "completed" &&
        (item.diffFiles > 0 || item.planTotal > 0) && (
          <div className="attention-completed-metrics">
            {item.diffFiles > 0 && (
              <span className="attention-metric-chip">
                {t("attention.completed.filesSummary", {
                  files: item.diffFiles,
                  additions: item.diffAdditions,
                  deletions: item.diffDeletions,
                })}
              </span>
            )}
            {item.planTotal > 0 && (
              <span className="attention-metric-chip">
                {t("attention.completed.planSummary", {
                  done: item.planDone,
                  total: item.planTotal,
                })}
              </span>
            )}
          </div>
        )}

      {parsedApproval?.command && (
        <pre className="approval-command approval-command--compact">
          <code>{parsedApproval.command}</code>
        </pre>
      )}

      {parsedApproval?.diff && (
        <div className="approval-diff-box">
          <div className="approval-diff-summary">
            <FileDiff size={12} aria-hidden="true" />
            {parsedApproval.diff.path && (
              <span
                className="approval-diff-path"
                title={parsedApproval.diff.path}
              >
                {parsedApproval.diff.path}
              </span>
            )}
            <span className="approval-diff-stats">
              <span className="diff-add">+{parsedApproval.diff.additions}</span>
              <span className="diff-del">−{parsedApproval.diff.deletions}</span>
            </span>
            <button
              type="button"
              className="approval-diff-toggle"
              aria-expanded={showDiff}
              onClick={() => setShowDiff((value) => !value)}
            >
              {showDiff ? (
                <ChevronDown size={12} aria-hidden="true" />
              ) : (
                <ChevronRight size={12} aria-hidden="true" />
              )}
              {t("approvals.viewDiff")}
            </button>
          </div>
          {showDiff && (
            <pre className="approval-diff-preview approval-diff-preview--compact">
              {parsedApproval.diff.unified}
            </pre>
          )}
        </div>
      )}

      {parsedApproval?.description && (
        <p className="approval-description">{parsedApproval.description}</p>
      )}

      {parsedApproval?.rawCode && (
        <pre className="approval-command approval-command--compact">
          <code>{parsedApproval.rawCode}</code>
        </pre>
      )}

      {item.lastActivityText && (
        <p className="attention-activity-summary" title={item.lastActivityText}>
          <span className="attention-activity-label">
            {t("approvals.inbox.activityLabel")}
          </span>
          <span className="attention-activity-text">
            {item.lastActivityText}
          </span>
        </p>
      )}

      <div className="approval-actions">
        {item.kind === "approval" &&
          item.approval?.options.map((option) => {
            const shortcut = shortcutHints.get(option.id);
            const isPrimary = option.kind === "allowOnce";
            const isPendingThis = submittingOptionId === option.id;
            const label = localizeOptionLabel(option, locale);
            return (
              <Button
                key={option.id}
                variant={isPrimary ? "primary" : "default"}
                className="approval-option-button"
                disabled={Boolean(submittingOptionId)}
                data-option-kind={option.kind}
                onClick={() => onRespondApproval(option.id)}
              >
                {isPendingThis && (
                  <LoaderCircle
                    size={12}
                    className="approval-spin"
                    aria-hidden="true"
                  />
                )}
                <span>{label}</span>
                {shortcut && active && (
                  <Kbd
                    className={
                      isPrimary
                        ? "approval-kbd approval-kbd--primary"
                        : "approval-kbd"
                    }
                  >
                    {shortcut}
                  </Kbd>
                )}
              </Button>
            );
          })}

        {item.kind === "question" && (
          <>
            <Button
              variant="primary"
              className="approval-option-button"
              disabled={submittingQuestion}
              onClick={onOpenTask}
            >
              {t("question.inbox.openAction")}
            </Button>
            <Button
              variant="default"
              className="approval-option-button"
              disabled={submittingQuestion}
              onClick={onSkipQuestion}
            >
              {submittingQuestion && (
                <LoaderCircle
                  size={12}
                  className="approval-spin"
                  aria-hidden="true"
                />
              )}
              {t("question.inbox.skipAction")}
            </Button>
          </>
        )}

        {item.kind === "botPlanConfirm" && (
          <Button
            variant="primary"
            className="approval-option-button"
            onClick={onOpenTask}
          >
            {t("attention.bot.openPlanAction")}
          </Button>
        )}

        {item.kind === "botReviewAccept" && (
          <Button
            variant="primary"
            className="approval-option-button"
            onClick={onOpenTask}
          >
            {t("attention.bot.openReviewAction")}
          </Button>
        )}

        {item.kind === "botReconcile" && (
          <Button
            variant="primary"
            className="approval-option-button"
            onClick={onOpenTask}
          >
            {t("attention.bot.openReconcileAction")}
          </Button>
        )}

        {(item.kind === "failed" || item.kind === "stalled") && (
          <>
            <Button
              variant="primary"
              className="approval-option-button"
              onClick={onOpenTask}
            >
              {t("attention.action.openTask")}
            </Button>
            <Button
              variant="default"
              className="approval-option-button"
              onClick={onMarkRead}
            >
              {item.unread
                ? t("attention.action.markRead")
                : t("attention.action.dismiss")}
            </Button>
            {!item.unread && (
              <Button
                variant="ghost"
                className="approval-option-button"
                onClick={onMarkUnread}
              >
                {t("attention.action.markUnread")}
              </Button>
            )}
          </>
        )}

        {item.kind === "completed" && (
          <>
            <Button
              variant="primary"
              className="approval-option-button"
              onClick={onOpenTask}
            >
              {t("attention.action.reviewTask")}
            </Button>
            <Button
              variant="default"
              className="approval-option-button"
              onClick={onMarkRead}
            >
              {t("attention.action.markRead")}
            </Button>
          </>
        )}

        {item.muted && (
          <Button
            variant="default"
            className="approval-option-button"
            onClick={onUnmutePrimary}
          >
            {t("attention.action.unmute")}
          </Button>
        )}

        <AttentionItemControls
          item={item}
          isTaskDirectlyMuted={isTaskDirectlyMuted}
          isWorkspaceMuted={isWorkspaceMuted}
          onSnooze={onSnooze}
          onMarkRead={onMarkRead}
          onMarkUnread={onMarkUnread}
          onToggleMuteTask={onToggleMuteTask}
          onToggleMuteWorkspace={onToggleMuteWorkspace}
        />
      </div>
    </li>
  );
}

/** Unified global action inbox & attention center listing all 5 prioritized categories. */
export function ApprovalInbox({
  onClose,
  autoFocus = true,
}: ApprovalInboxProps = {}) {
  const { locale, t } = useI18n();
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [snoozedOpen, setSnoozedOpen] = useState(false);
  const [clockTick, setClockTick] = useState(0);

  const responding = useApprovalsStore((state) => state.responding);
  const respond = useApprovalsStore((state) => state.respond);
  const submittingQuestions = useQuestionsStore((state) => state.submitting);
  const respondQuestion = useQuestionsStore((state) => state.respond);
  const mutedTaskIds = useAttentionPrefsStore((state) => state.mutedTaskIds);
  const mutedWorkspaceIds = useAttentionPrefsStore(
    (state) => state.mutedWorkspaceIds,
  );

  // Pure local wall-clock refresh for waiting duration, stall detection, and snooze expiry.
  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = Date.now();
      useAttentionPrefsStore.getState().pruneExpired(now);
      setClockTick((value) => value + 1);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const aggregation = useAttentionInbox(undefined, clockTick);
  const { counts, snoozedItems } = aggregation;
  const visibleItems = useMemo(
    () => filterInboxItems(aggregation, filter),
    [aggregation, filter],
  );
  const nowMs = Date.now();

  const [activeIndex, setActiveIndex] = useState(0);
  const containerRef = useRef<HTMLElement>(null);
  const tabRefs = useRef<
    Partial<Record<InboxFilter, HTMLButtonElement | null>>
  >({});
  const itemRefs = useRef<Map<string, HTMLLIElement>>(new Map());

  const safeIndex =
    visibleItems.length === 0
      ? -1
      : Math.min(activeIndex, visibleItems.length - 1);
  const prevCountRef = useRef(visibleItems.length);

  useEffect(() => {
    if (autoFocus) {
      containerRef.current?.focus();
    }
  }, [autoFocus]);

  useEffect(() => {
    const previousCount = prevCountRef.current;
    prevCountRef.current = visibleItems.length;
    if (!autoFocus || visibleItems.length >= previousCount) return;
    const container = containerRef.current;
    if (!container) return;
    if (
      document.activeElement === document.body ||
      document.activeElement === null ||
      !container.contains(document.activeElement)
    ) {
      container.focus();
    }
  }, [autoFocus, visibleItems.length]);

  useEffect(() => {
    if (safeIndex < 0) return;
    const active = visibleItems[safeIndex];
    if (!active) return;
    const node = itemRefs.current.get(active.id);
    node?.scrollIntoView?.({ block: "nearest" });
  }, [visibleItems, safeIndex]);

  const handleMarkRead = (item: UnifiedInboxItem) => {
    useAttentionPrefsStore
      .getState()
      .dismissTask(item.taskId, item.lastEventSeq);
    if (item.task?.unread) {
      void useTasksStore
        .getState()
        .update(item.taskId, { unread: false })
        .catch(() => toast(t("store.ui.markReadFailed"), "error"));
    }
  };

  const handleMarkUnread = (item: UnifiedInboxItem) => {
    useAttentionPrefsStore.getState().undismissTask(item.taskId);
    if (item.task && !item.task.unread) {
      void useTasksStore
        .getState()
        .update(item.taskId, { unread: true })
        .catch(() => toast(t("store.ui.markReadFailed"), "error"));
    }
  };

  const handleFilterTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    current: InboxFilter,
  ) => {
    const idx = INBOX_FILTER_ORDER.indexOf(current);
    let nextFilter: InboxFilter | null = null;
    if (event.key === "ArrowRight") {
      nextFilter = INBOX_FILTER_ORDER[(idx + 1) % INBOX_FILTER_ORDER.length];
    } else if (event.key === "ArrowLeft") {
      nextFilter =
        INBOX_FILTER_ORDER[
          (idx - 1 + INBOX_FILTER_ORDER.length) % INBOX_FILTER_ORDER.length
        ];
    } else if (event.key === "Home") {
      nextFilter = INBOX_FILTER_ORDER[0];
    } else if (event.key === "End") {
      nextFilter = INBOX_FILTER_ORDER[INBOX_FILTER_ORDER.length - 1];
    }
    if (!nextFilter) return;
    event.preventDefault();
    event.stopPropagation();
    setFilter(nextFilter);
    setActiveIndex(0);
    tabRefs.current[nextFilter]?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (matchNextAttentionShortcutEvent(event.nativeEvent)) {
      event.preventDefault();
      event.stopPropagation();
      const target = jumpToNextAttentionTask({ closeInbox: Boolean(onClose) });
      if (target) onClose?.();
      return;
    }
    if (event.key === "ArrowDown" && visibleItems.length > 0) {
      event.preventDefault();
      setActiveIndex((current) =>
        Math.min(visibleItems.length - 1, current + 1),
      );
      return;
    }
    if (event.key === "ArrowUp" && visibleItems.length > 0) {
      event.preventDefault();
      setActiveIndex((current) => Math.max(0, current - 1));
      return;
    }
    if (event.key === "Escape" && onClose) {
      event.preventDefault();
      onClose();
      return;
    }
    if (safeIndex < 0) return;
    const activeItem = visibleItems[safeIndex];
    if (!activeItem) return;

    if (
      event.key === "Enter" &&
      event.target === containerRef.current &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      event.preventDefault();
      if (activeItem.botAction) {
        openBotWorkspace(
          activeItem.botAction.botId,
          activeItem.botAction.runId,
          "chat",
        );
      } else {
        if (activeItem.botLink) {
          useUiStore.getState().setBotReturnContext({
            botId: activeItem.botLink.botId,
            botName: activeItem.botLink.botName,
            runId: activeItem.botLink.runId,
            taskId: activeItem.taskId,
            tab: "chat",
          });
        }
        useUiStore.getState().selectTask(activeItem.taskId);
      }
      onClose?.();
      return;
    }

    // Strict safety guard: Y / A / N approval shortcuts ONLY apply to individual tool approvals.
    // Never approve Bot plans, accept Bot runs, or resolve Bot reconcile items via Y / A / N.
    if (activeItem.kind !== "approval" || !activeItem.approval) return;
    const key = approvalKey(
      activeItem.approval.taskId,
      activeItem.approval.requestId,
    );
    if (responding[key]) return;

    const matched = matchApprovalShortcutEvent(
      event.nativeEvent,
      activeItem.approval.options,
    );
    if (!matched) return;
    event.preventDefault();
    event.stopPropagation();
    void respond(
      activeItem.approval.taskId,
      activeItem.approval.requestId,
      matched.id,
    ).catch(() => undefined);
  };

  const nextShortcutText = shortcutLabel(
    platformShortcut(NEXT_ATTENTION_SHORTCUT),
  );

  return (
    <section
      ref={containerRef}
      className="approval-inbox"
      tabIndex={-1}
      aria-label={t("approvals.inboxTitle")}
      onKeyDown={handleKeyDown}
    >
      <div className="approval-inbox-header">
        <div className="approval-inbox-heading">
          <h2>{t("approvals.inboxTitle")}</h2>
          {counts.blocking > 0 ? (
            <span
              className="approval-inbox-count approval-inbox-count--urgent"
              data-blocking-count={counts.blocking}
              title={t("approvals.inbox.urgentCount", {
                count: counts.blocking,
              })}
            >
              {counts.blocking}
            </span>
          ) : (
            <span
              className="approval-inbox-count approval-inbox-count--calm"
              data-blocking-count={0}
            >
              {counts.all}
            </span>
          )}
          {counts.all > counts.blocking && counts.blocking > 0 && (
            <span
              className="approval-inbox-total"
              data-total-count={counts.all}
            >
              {t("approvals.inbox.totalCount", { count: counts.all })}
            </span>
          )}
        </div>
        <div className="approval-inbox-header-actions">
          <Button
            variant="ghost"
            className="attention-jump-btn"
            disabled={counts.all === 0}
            title={t("attention.jump.tooltip", { shortcut: nextShortcutText })}
            aria-label={t("attention.command.next")}
            onClick={() => {
              const target = jumpToNextAttentionTask({
                closeInbox: Boolean(onClose),
              });
              if (target) onClose?.();
            }}
          >
            <CornerDownRight size={13} aria-hidden="true" />
            <span>{t("attention.jump.short")}</span>
          </Button>
          {onClose && (
            <IconButton label={t("approvals.closeInbox")} onClick={onClose}>
              <X size={14} aria-hidden="true" />
            </IconButton>
          )}
        </div>
      </div>

      <div
        className="attention-filter-bar"
        role="tablist"
        aria-label={t("attention.filter.aria")}
      >
        {INBOX_FILTER_ORDER.map((tab) => {
          const selected = filter === tab;
          const tabCount = counts[tab];
          return (
            <button
              key={tab}
              ref={(node) => {
                tabRefs.current[tab] = node;
              }}
              id={`attention-tab-${tab}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls="attention-inbox-panel"
              tabIndex={selected ? 0 : -1}
              className="attention-filter-pill"
              data-filter={tab}
              data-active={selected ? "true" : undefined}
              onClick={() => {
                setFilter(tab);
                setActiveIndex(0);
              }}
              onKeyDown={(event) => handleFilterTabKeyDown(event, tab)}
            >
              <span>{t(FILTER_LABEL_KEYS[tab])}</span>
              {(tabCount > 0 || tab === "all") && (
                <span className="attention-filter-count">{tabCount}</span>
              )}
            </button>
          );
        })}
      </div>

      <BotStopAllBar />

      <div
        id="attention-inbox-panel"
        role="tabpanel"
        aria-labelledby={`attention-tab-${filter}`}
        className="approval-inbox-body"
      >
        {visibleItems.length === 0 ? (
          <div className="approval-inbox-empty" role="status">
            <CheckCircle2
              size={20}
              className="approval-inbox-empty-icon"
              aria-hidden="true"
            />
            <p>{t(EMPTY_FILTER_KEYS[filter])}</p>
            {filter === "all" && (counts.snoozed > 0 || counts.muted > 0) && (
              <div className="attention-empty-hints">
                {counts.snoozed > 0 && (
                  <span>
                    {t("attention.snoozed.hint", { count: counts.snoozed })}
                  </span>
                )}
                {counts.muted > 0 && (
                  <button
                    type="button"
                    className="attention-empty-link"
                    onClick={() => {
                      setFilter("muted");
                      setActiveIndex(0);
                    }}
                  >
                    {t("attention.muted.hint", { count: counts.muted })}
                  </button>
                )}
              </div>
            )}
          </div>
        ) : (
          <ul
            className="approval-inbox-list"
            aria-label={t("approvals.listAria")}
          >
            {visibleItems.map((item, index) => {
              const appKey = item.approval
                ? approvalKey(item.approval.taskId, item.approval.requestId)
                : "";
              const qKey = item.question
                ? questionKey(item.question.taskId, item.question.requestId)
                : "";
              const isTaskDirectlyMuted = mutedTaskIds.includes(item.taskId);
              const isWorkspaceMuted = Boolean(
                item.workspaceId &&
                  mutedWorkspaceIds.includes(item.workspaceId),
              );
              return (
                <UnifiedInboxRow
                  key={item.id}
                  item={item}
                  active={index === safeIndex}
                  nowMs={nowMs}
                  submittingOptionId={
                    appKey ? (responding[appKey] ?? null) : null
                  }
                  submittingQuestion={Boolean(
                    qKey && submittingQuestions[qKey],
                  )}
                  isTaskDirectlyMuted={isTaskDirectlyMuted}
                  isWorkspaceMuted={isWorkspaceMuted}
                  onSelect={() => setActiveIndex(index)}
                  onOpenTask={() => {
                    if (item.botAction) {
                      openBotWorkspace(
                        item.botAction.botId,
                        item.botAction.runId,
                        "chat",
                      );
                    } else {
                      useUiStore.getState().selectTask(item.taskId);
                      if (item.botLink) {
                        useUiStore.getState().setBotReturnContext({
                          botId: item.botLink.botId,
                          botName: item.botLink.botName,
                          runId: item.botLink.runId,
                          taskId: item.taskId,
                          tab: "chat",
                        });
                      }
                    }
                    onClose?.();
                  }}
                  onOpenBotRun={(botId, runId) => {
                    openBotWorkspace(botId, runId, "chat");
                    onClose?.();
                  }}
                  onRespondApproval={(optionId) => {
                    if (!item.approval) return;
                    void respond(
                      item.approval.taskId,
                      item.approval.requestId,
                      optionId,
                    ).catch(() => undefined);
                  }}
                  onSkipQuestion={() => {
                    if (!item.question) return;
                    void respondQuestion(
                      item.question.taskId,
                      item.question.requestId,
                      [],
                      true,
                    ).catch(() => undefined);
                  }}
                  onMarkRead={() => handleMarkRead(item)}
                  onMarkUnread={() => handleMarkUnread(item)}
                  onSnooze={(durationMs) => {
                    useAttentionPrefsStore
                      .getState()
                      .snoozeItem(item.id, durationMs);
                  }}
                  onToggleMuteTask={() => {
                    useAttentionPrefsStore
                      .getState()
                      .toggleMuteTask(item.taskId);
                  }}
                  onToggleMuteWorkspace={() => {
                    if (!item.workspaceId) return;
                    useAttentionPrefsStore
                      .getState()
                      .toggleMuteWorkspace(item.workspaceId);
                  }}
                  onUnmutePrimary={() => {
                    const prefs = useAttentionPrefsStore.getState();
                    if (isTaskDirectlyMuted) {
                      prefs.unmuteTask(item.taskId);
                    } else if (item.workspaceId && isWorkspaceMuted) {
                      prefs.unmuteWorkspace(item.workspaceId);
                    }
                  }}
                  registerRef={(node) => {
                    if (node) itemRefs.current.set(item.id, node);
                    else itemRefs.current.delete(item.id);
                  }}
                />
              );
            })}
          </ul>
        )}

        {filter !== "muted" && snoozedItems.length > 0 && (
          <div className="attention-snoozed-section">
            <button
              type="button"
              className="attention-snoozed-toggle"
              aria-expanded={snoozedOpen}
              onClick={() => setSnoozedOpen((open) => !open)}
            >
              {snoozedOpen ? (
                <ChevronDown size={12} aria-hidden="true" />
              ) : (
                <ChevronRight size={12} aria-hidden="true" />
              )}
              <Clock3 size={12} aria-hidden="true" />
              <span>
                {t("attention.snoozed.heading", { count: snoozedItems.length })}
              </span>
            </button>
            {snoozedOpen && (
              <ul
                className="attention-snoozed-list"
                aria-label={t("attention.snoozed.heading", {
                  count: snoozedItems.length,
                })}
              >
                {snoozedItems.map((item) => {
                  const remaining = item.snoozedUntil
                    ? formatElapsedCompact(nowMs, item.snoozedUntil, locale)
                    : "";
                  return (
                    <li key={item.id} className="attention-snoozed-row">
                      <KindBadge
                        kind={item.kind}
                        disconnected={item.disconnected}
                      />
                      <button
                        type="button"
                        className="approval-inbox-task"
                        title={t("approvals.switchTaskTitle", {
                          title: item.taskTitle,
                        })}
                        onClick={() => {
                          if (item.botAction) {
                            openBotWorkspace(
                              item.botAction.botId,
                              item.botAction.runId,
                              "chat",
                            );
                          } else {
                            useUiStore.getState().selectTask(item.taskId);
                          }
                          onClose?.();
                        }}
                      >
                        {item.taskTitle}
                      </button>
                      {remaining && (
                        <span className="attention-snoozed-remaining">
                          {t("attention.snoozed.remaining", {
                            duration: remaining,
                          })}
                        </span>
                      )}
                      <Button
                        variant="ghost"
                        className="attention-wake-btn"
                        onClick={() => {
                          useAttentionPrefsStore
                            .getState()
                            .unsnoozeItem(item.id, item.taskId);
                        }}
                      >
                        {t("attention.action.wake")}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>

      <div className="approval-inbox-footer">
        <span>
          <Kbd>↑</Kbd> <Kbd>↓</Kbd> {t("approvals.footer.switch")}
        </span>
        <span>
          <Kbd>Y</Kbd> / <Kbd>A</Kbd> / <Kbd>N</Kbd>{" "}
          {t("approvals.footer.decide")}
        </span>
        <span>
          <Kbd>{NEXT_ATTENTION_SHORTCUT}</Kbd> {t("attention.footer.next")}
        </span>
        <span>
          <Kbd>Esc</Kbd> {t("approvals.footer.close")}
        </span>
      </div>
    </section>
  );
}
