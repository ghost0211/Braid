import type { PermissionOption } from "@braid/protocol-ts";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileDiff,
  LoaderCircle,
  Triangle,
  XCircle,
} from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button, Kbd, ProviderDot } from "../../components/ui";
import { useI18n, useT } from "../../i18n";
import { approvalKey, useApprovalsStore } from "../../stores/approvals";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { type ApprovalDiffInfo, parseApprovalDetail } from "./detail";
import {
  formatResolutionLabel,
  localizeOptionLabel,
  matchApprovalShortcutEvent,
  shortcutHintsForOptions,
} from "./shortcuts";
import "./approvals.css";

/** Props contract expected by ConversationView and downstream callers. */
export interface ApprovalCardProps {
  taskId: string;
  taskTitle: string;
  provider: string;
  requestId: string;
  itemId: string | null;
  title: string;
  detail: string | null;
  options: PermissionOption[];
  requestedAt: number;
  resolution: { optionId: string; byPolicy: boolean } | null;
}

function isBlockingFocusElement(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (element.isContentEditable) return true;
  if (element.tagName === "TEXTAREA" || element.tagName === "INPUT") {
    const value = (element as HTMLInputElement | HTMLTextAreaElement).value;
    if (element.matches("[data-braid-composer-input]") && value.length === 0) {
      return false;
    }
    return true;
  }
  return element.tagName === "SELECT";
}

function hasOpenOverlay(): boolean {
  return Boolean(
    document.querySelector(
      '[role="dialog"][data-state="open"], [role="menu"][data-state="open"]',
    ),
  );
}

function UnifiedDiffPreview({ diff }: { diff: ApprovalDiffInfo }) {
  const t = useT();
  const lines = useMemo(() => {
    let offset = 0;
    return diff.unified.split(/\r?\n/).map((line) => {
      const key = `${offset}:${line.slice(0, 24)}`;
      offset += line.length + 1;
      const lineType = line.startsWith("@@")
        ? "hunk"
        : line.startsWith("+") && !line.startsWith("+++")
          ? "add"
          : line.startsWith("-") && !line.startsWith("---")
            ? "del"
            : "ctx";
      return { key, line, lineType };
    });
  }, [diff.unified]);
  return (
    <section
      className="approval-diff-preview"
      aria-label={t("approvals.diffPreviewAria")}
    >
      {lines.map(({ key, line, lineType }) => (
        <div key={key} className="approval-diff-line" data-line={lineType}>
          {line || " "}
        </div>
      ))}
    </section>
  );
}

/** Inline approval card embedded in ConversationView or standalone containers. */
export function ApprovalCard({
  taskId,
  provider,
  requestId,
  itemId,
  title,
  detail,
  options,
  resolution,
}: ApprovalCardProps) {
  const { locale, t } = useI18n();
  const cardRef = useRef<HTMLElement>(null);
  const autoFocusedTokenRef = useRef<string | null>(null);
  const [showDiff, setShowDiff] = useState(false);

  const key = approvalKey(taskId, requestId);
  const submittingOptionId = useApprovalsStore(
    (state) => state.responding[key] ?? null,
  );
  const inboxOpen = useApprovalsStore((state) => state.inboxOpen);
  const respond = useApprovalsStore((state) => state.respond);

  const selectedTaskId = useUiStore((state) => state.selectedTaskId);
  const view = useUiStore((state) => state.view);
  const paletteOpen = useUiStore((state) => state.paletteOpen);

  const toolItem = useTranscriptStore((state) => {
    if (!itemId) return undefined;
    const taskState = state.tasks[taskId];
    if (!taskState) return undefined;
    const permIndex = taskState.index[`permission:${requestId}`];
    const permTurnId =
      permIndex === undefined
        ? null
        : (taskState.items[permIndex]?.turnId ?? null);
    if (permTurnId) {
      const scopedIndex = taskState.index[`tool:${permTurnId}:${itemId}`];
      const scoped =
        scopedIndex === undefined ? undefined : taskState.items[scopedIndex];
      if (scoped?.kind === "tool") return scoped;
    }
    const index = taskState.index[`tool:${itemId}`];
    const candidate = index === undefined ? undefined : taskState.items[index];
    if (candidate?.kind === "tool") return candidate;
    for (let i = taskState.items.length - 1; i >= 0; i -= 1) {
      const item = taskState.items[i];
      if (item.kind === "tool" && item.itemId === itemId) return item;
    }
    return undefined;
  });

  const earliestTranscriptRequestId = useTranscriptStore(
    (state) => state.tasks[taskId]?.pendingPermissions[0]?.requestId,
  );
  const earliestStoreRequestId = useApprovalsStore(
    (state) => state.pending.find((item) => item.taskId === taskId)?.requestId,
  );
  const earliestRequestId =
    earliestTranscriptRequestId ?? earliestStoreRequestId;

  const parsed = useMemo(
    () => parseApprovalDetail({ title, detail, toolItem }),
    [title, detail, toolItem],
  );
  const shortcutHints = useMemo(
    () => shortcutHintsForOptions(options),
    [options],
  );

  const isActiveTask = view === "main" && selectedTaskId === taskId;
  const isEarliestPending =
    resolution === null &&
    isActiveTask &&
    (earliestRequestId === undefined || earliestRequestId === requestId);

  useEffect(() => {
    if (!isActiveTask) {
      autoFocusedTokenRef.current = null;
      return;
    }
    if (!isEarliestPending || paletteOpen || inboxOpen) return;

    const token = `${selectedTaskId}:${requestId}`;
    if (autoFocusedTokenRef.current === token) return;
    if (hasOpenOverlay()) return;
    if (isBlockingFocusElement(document.activeElement)) return;

    const element = cardRef.current;
    if (!element) return;
    autoFocusedTokenRef.current = token;
    element.scrollIntoView?.({ block: "nearest" });
    element.focus({ preventScroll: true });
  }, [
    isActiveTask,
    isEarliestPending,
    paletteOpen,
    inboxOpen,
    selectedTaskId,
    requestId,
  ]);

  if (resolution) {
    const resolvedOption = options.find(
      (candidate) => candidate.id === resolution.optionId,
    );
    const rejected =
      resolvedOption?.kind === "rejectOnce" ||
      resolvedOption?.kind === "rejectAlways";
    const statusLabel = formatResolutionLabel(options, resolution.optionId);
    return (
      <div
        className="approval-resolved"
        data-by-policy={resolution.byPolicy ? "true" : undefined}
        data-outcome={rejected ? "rejected" : "allowed"}
      >
        {rejected ? (
          <XCircle size={14} aria-hidden="true" />
        ) : resolution.byPolicy ? (
          <CheckCircle2 size={14} aria-hidden="true" />
        ) : (
          <Check size={14} aria-hidden="true" />
        )}
        <span className="approval-resolved-text">
          {statusLabel} · {title}
        </span>
        {resolution.byPolicy && (
          <span className="approval-policy-tag">
            {t("approvals.byPolicyTag")}
          </span>
        )}
      </div>
    );
  }

  const submitOption = (optionId: string) => {
    if (submittingOptionId) return;
    void respond(taskId, requestId, optionId).catch(() => undefined);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (submittingOptionId) return;
    const matched = matchApprovalShortcutEvent(event.nativeEvent, options);
    if (!matched) return;
    event.preventDefault();
    event.stopPropagation();
    submitOption(matched.id);
  };

  return (
    <article
      ref={cardRef}
      className="approval-card"
      tabIndex={-1}
      data-task-id={taskId}
      data-request-id={requestId}
      aria-label={t("approvals.cardAria", { title })}
      onKeyDown={handleKeyDown}
    >
      <div className="approval-card-header">
        <Triangle size={12} className="approval-card-icon" aria-hidden="true" />
        <ProviderDot provider={provider} />
        <strong className="approval-card-title">{title}</strong>
        <span className="approval-focus-hint" aria-hidden="true">
          {t("approvals.shortcutsReady")}
        </span>
      </div>

      {parsed.command && (
        <pre className="approval-command">
          <code>{parsed.command}</code>
        </pre>
      )}

      {parsed.diff && (
        <div className="approval-diff-box">
          <div className="approval-diff-summary">
            <FileDiff size={13} aria-hidden="true" />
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
            {parsed.diff.path && (
              <button
                type="button"
                className="approval-diff-open-panel"
                title={t("approvals.openInChanges")}
                aria-label={t("approvals.openInChanges")}
                onClick={() => {
                  const path = parsed.diff?.path;
                  if (path) {
                    useUiStore.getState().openRightPanel("changes", { path });
                  }
                }}
              >
                <ExternalLink size={12} aria-hidden="true" />
              </button>
            )}
          </div>
          {showDiff && <UnifiedDiffPreview diff={parsed.diff} />}
        </div>
      )}

      {parsed.description && (
        <p className="approval-description">{parsed.description}</p>
      )}

      {parsed.rawCode && (
        <pre className="approval-command">
          <code>{parsed.rawCode}</code>
        </pre>
      )}

      <div className="approval-actions">
        {options.map((option) => {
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
              onClick={() => submitOption(option.id)}
            >
              {isPendingThis && (
                <LoaderCircle
                  size={12}
                  className="approval-spin"
                  aria-hidden="true"
                />
              )}
              <span>{label}</span>
              {shortcut && (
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
    </article>
  );
}
