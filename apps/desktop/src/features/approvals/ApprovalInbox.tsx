import type { PendingApproval, PendingQuestion } from "@braid/protocol-ts";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileDiff,
  HelpCircle,
  LoaderCircle,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button, IconButton, Kbd, ProviderDot } from "../../components/ui";
import { formatClockTime, useI18n, useT } from "../../i18n";
import { approvalKey, useApprovalsStore } from "../../stores/approvals";
import { questionKey, useQuestionsStore } from "../../stores/questions";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { parseApprovalDetail } from "./detail";
import {
  fallbackOptionLabel,
  matchApprovalShortcutEvent,
  shortcutHintsForOptions,
} from "./shortcuts";
import "./approvals.css";

export interface ApprovalInboxProps {
  onClose?: () => void;
  autoFocus?: boolean;
}

function InboxItemRow({
  item,
  active,
  taskTitle,
  provider,
  submittingOptionId,
  onSelect,
  onOpenTask,
  onRespond,
  registerRef,
}: {
  item: PendingApproval;
  active: boolean;
  taskTitle: string;
  provider: string;
  submittingOptionId: string | null;
  onSelect: () => void;
  onOpenTask: () => void;
  onRespond: (optionId: string) => void;
  registerRef: (node: HTMLLIElement | null) => void;
}) {
  const { locale, t } = useI18n();
  const [showDiff, setShowDiff] = useState(false);
  const parsed = useMemo(
    () => parseApprovalDetail({ title: item.title, detail: item.detail }),
    [item.title, item.detail],
  );
  const shortcutHints = useMemo(
    () => shortcutHintsForOptions(item.options),
    [item.options],
  );

  return (
    <li
      ref={registerRef}
      className="approval-inbox-item"
      data-active={active ? "true" : undefined}
      aria-current={active ? "true" : undefined}
      onMouseDown={onSelect}
    >
      <div className="approval-inbox-meta">
        <ProviderDot provider={provider} />
        <span className="approval-inbox-provider">{provider}</span>
        <button
          type="button"
          className="approval-inbox-task"
          title={t("approvals.switchTaskTitle", { title: taskTitle })}
          onClick={onOpenTask}
        >
          {taskTitle}
        </button>
        <time className="approval-inbox-time">
          {formatClockTime(item.requestedAt, locale)}
        </time>
      </div>

      <div className="approval-inbox-title">{item.title}</div>

      {parsed.command && (
        <pre className="approval-command approval-command--compact">
          <code>{parsed.command}</code>
        </pre>
      )}

      {parsed.diff && (
        <div className="approval-diff-box">
          <div className="approval-diff-summary">
            <FileDiff size={12} aria-hidden="true" />
            {parsed.diff.path && (
              <span className="approval-diff-path" title={parsed.diff.path}>
                {parsed.diff.path}
              </span>
            )}
            <span className="approval-diff-stats">
              <span className="diff-add">+{parsed.diff.additions}</span>
              <span className="diff-del">−{parsed.diff.deletions}</span>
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
              {parsed.diff.unified}
            </pre>
          )}
        </div>
      )}

      {parsed.description && (
        <p className="approval-description">{parsed.description}</p>
      )}

      {parsed.rawCode && (
        <pre className="approval-command approval-command--compact">
          <code>{parsed.rawCode}</code>
        </pre>
      )}

      <div className="approval-actions">
        {item.options.map((option) => {
          const shortcut = shortcutHints.get(option.id);
          const isPrimary = option.kind === "allowOnce";
          const isPendingThis = submittingOptionId === option.id;
          const label = option.label.trim() || fallbackOptionLabel(option.kind);
          return (
            <Button
              key={option.id}
              variant={isPrimary ? "primary" : "default"}
              className="approval-option-button"
              disabled={Boolean(submittingOptionId)}
              data-option-kind={option.kind}
              onClick={() => onRespond(option.id)}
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
      </div>
    </li>
  );
}

function BlockingQuestionInboxRow({
  item,
  taskTitle,
  provider,
  submitting,
  onOpenTask,
  onSkip,
}: {
  item: PendingQuestion;
  taskTitle: string;
  provider: string;
  submitting: boolean;
  onOpenTask: () => void;
  onSkip: () => void;
}) {
  const { locale, t } = useI18n();
  const summaryTitle =
    item.title?.trim() ||
    item.questions[0]?.prompt?.trim() ||
    t("question.card.defaultTitle");
  const countLabel =
    item.questions.length === 1
      ? t("question.card.singleQuestionCount")
      : t("question.card.countBadge", { count: item.questions.length });

  return (
    <li className="approval-inbox-item approval-inbox-item--question">
      <div className="approval-inbox-meta">
        <HelpCircle
          size={12}
          className="approval-inbox-question-icon"
          aria-hidden="true"
        />
        <ProviderDot provider={provider} />
        <span className="approval-inbox-provider">{provider}</span>
        <button
          type="button"
          className="approval-inbox-task"
          title={t("approvals.switchTaskTitle", { title: taskTitle })}
          onClick={onOpenTask}
        >
          {taskTitle}
        </button>
        <time className="approval-inbox-time">
          {formatClockTime(item.requestedAt, locale)}
        </time>
      </div>
      <div className="approval-inbox-title">
        {summaryTitle} · {countLabel}
      </div>
      <div className="approval-actions">
        <Button
          variant="primary"
          className="approval-option-button"
          disabled={submitting}
          onClick={onOpenTask}
        >
          {t("question.inbox.openAction")}
        </Button>
        <Button
          variant="default"
          className="approval-option-button"
          disabled={submitting}
          onClick={onSkip}
        >
          {submitting && (
            <LoaderCircle
              size={12}
              className="approval-spin"
              aria-hidden="true"
            />
          )}
          {t("question.inbox.skipAction")}
        </Button>
      </div>
    </li>
  );
}

/** Global approval inbox listing pending requests across all tasks. */
export function ApprovalInbox({
  onClose,
  autoFocus = true,
}: ApprovalInboxProps = {}) {
  const t = useT();
  const pending = useApprovalsStore((state) => state.pending);
  const responding = useApprovalsStore((state) => state.responding);
  const respond = useApprovalsStore((state) => state.respond);
  const allPendingQuestions = useQuestionsStore((state) => state.pending);
  const submittingQuestions = useQuestionsStore((state) => state.submitting);
  const respondQuestion = useQuestionsStore((state) => state.respond);
  const blockingQuestions = useMemo(
    () => allPendingQuestions.filter((item) => item.mode === "blockingRpc"),
    [allPendingQuestions],
  );
  const totalCount = pending.length + blockingQuestions.length;
  const tasks = useTasksStore((state) => state.tasks);

  const [activeIndex, setActiveIndex] = useState(0);
  const containerRef = useRef<HTMLElement>(null);
  const itemRefs = useRef<Map<string, HTMLLIElement>>(new Map());

  const safeIndex =
    pending.length === 0 ? -1 : Math.min(activeIndex, pending.length - 1);
  const prevCountRef = useRef(pending.length);

  useEffect(() => {
    if (autoFocus) {
      containerRef.current?.focus();
    }
  }, [autoFocus]);

  useEffect(() => {
    const previousCount = prevCountRef.current;
    prevCountRef.current = pending.length;
    if (!autoFocus || pending.length >= previousCount) return;
    const container = containerRef.current;
    if (!container) return;
    if (
      document.activeElement === document.body ||
      document.activeElement === null ||
      !container.contains(document.activeElement)
    ) {
      container.focus();
    }
  }, [autoFocus, pending.length]);

  useEffect(() => {
    if (safeIndex < 0) return;
    const active = pending[safeIndex];
    if (!active) return;
    const node = itemRefs.current.get(
      approvalKey(active.taskId, active.requestId),
    );
    node?.scrollIntoView?.({ block: "nearest" });
  }, [pending, safeIndex]);

  const tasksById = useMemo(
    () => new Map(tasks.map((task) => [task.id, task])),
    [tasks],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "ArrowDown" && pending.length > 0) {
      event.preventDefault();
      setActiveIndex((current) => Math.min(pending.length - 1, current + 1));
      return;
    }
    if (event.key === "ArrowUp" && pending.length > 0) {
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
    const activeItem = pending[safeIndex];
    if (!activeItem) return;
    const key = approvalKey(activeItem.taskId, activeItem.requestId);
    if (responding[key]) return;

    const matched = matchApprovalShortcutEvent(
      event.nativeEvent,
      activeItem.options,
    );
    if (!matched) return;
    event.preventDefault();
    event.stopPropagation();
    void respond(activeItem.taskId, activeItem.requestId, matched.id).catch(
      () => undefined,
    );
  };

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
          <span className="approval-inbox-count">{totalCount}</span>
        </div>
        {onClose && (
          <IconButton label={t("approvals.closeInbox")} onClick={onClose}>
            <X size={14} aria-hidden="true" />
          </IconButton>
        )}
      </div>

      {totalCount === 0 ? (
        <div className="approval-inbox-empty" role="status">
          <CheckCircle2
            size={20}
            className="approval-inbox-empty-icon"
            aria-hidden="true"
          />
          <p>{t("approvals.badgeEmptyTitle")}</p>
        </div>
      ) : (
        <ul
          className="approval-inbox-list"
          aria-label={t("approvals.listAria")}
        >
          {pending.map((item, index) => {
            const key = approvalKey(item.taskId, item.requestId);
            const task = tasksById.get(item.taskId);
            const taskTitle = task?.title ?? item.taskTitle;
            const provider = task?.provider ?? item.provider;
            return (
              <InboxItemRow
                key={key}
                item={item}
                active={index === safeIndex}
                taskTitle={taskTitle}
                provider={provider}
                submittingOptionId={responding[key] ?? null}
                onSelect={() => setActiveIndex(index)}
                onOpenTask={() => {
                  useUiStore.getState().selectTask(item.taskId);
                  onClose?.();
                }}
                onRespond={(optionId) => {
                  void respond(item.taskId, item.requestId, optionId).catch(
                    () => undefined,
                  );
                }}
                registerRef={(node) => {
                  if (node) itemRefs.current.set(key, node);
                  else itemRefs.current.delete(key);
                }}
              />
            );
          })}
          {blockingQuestions.map((item) => {
            const key = questionKey(item.taskId, item.requestId);
            const task = tasksById.get(item.taskId);
            const taskTitle = task?.title ?? item.taskTitle;
            const provider = task?.provider ?? item.provider;
            return (
              <BlockingQuestionInboxRow
                key={`q:${key}`}
                item={item}
                taskTitle={taskTitle}
                provider={provider}
                submitting={Boolean(submittingQuestions[key])}
                onOpenTask={() => {
                  useUiStore.getState().selectTask(item.taskId);
                  onClose?.();
                }}
                onSkip={() => {
                  void respondQuestion(
                    item.taskId,
                    item.requestId,
                    [],
                    true,
                  ).catch(() => undefined);
                }}
              />
            );
          })}
        </ul>
      )}

      <div className="approval-inbox-footer">
        <span>
          <Kbd>↑</Kbd> <Kbd>↓</Kbd> {t("approvals.footer.switch")}
        </span>
        <span>
          <Kbd>Y</Kbd> / <Kbd>A</Kbd> / <Kbd>N</Kbd>{" "}
          {t("approvals.footer.decide")}
        </span>
        <span>
          <Kbd>Esc</Kbd> {t("approvals.footer.close")}
        </span>
      </div>
    </section>
  );
}
