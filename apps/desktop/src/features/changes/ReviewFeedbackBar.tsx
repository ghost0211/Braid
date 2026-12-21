import type { Task } from "@braid/protocol-ts";
import { ArrowLeft, Check, Pencil, Send, ShieldCheck } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { reportError } from "../../app/actions";
import { Button, IconButton, Textarea, toast } from "../../components/ui";
import { t, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { useTasksStore } from "../../stores/tasks";
import { useTranscript } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import "./independent-review.css";

export type ReviewFindingSeverity = "high" | "medium" | "low" | "info";

export interface ParsedReviewFinding {
  id: string;
  severity: ReviewFindingSeverity;
  location: string | null;
  text: string;
}

interface EditableFinding extends ParsedReviewFinding {
  selected: boolean;
}

const LIST_ITEM_RE = /^(?:(?:\d+[.)])|[-*+])\s+(.*)$/;
const HEADING_ITEM_RE = /^#{2,4}\s+(?:\d+[.)]\s*)?(.*)$/;
const BRACKET_TAG_RE = /^\[([^\]]+)\]\s*/;
const FILE_LOCATION_RE =
  /`([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+(?::\d+(?:-\d+)?)?)`/;
const BARE_FILE_LOCATION_RE =
  /\b([A-Za-z0-9_./-]+\.[A-Za-z0-9]+:\d+(?:-\d+)?)\b/;

/** Returns true when a task represents a detached independent review linked to a source task. */
export function isIndependentReviewTask(task: Task): boolean {
  if (task.parent?.kind !== "handoff" || !task.parent.taskId) {
    return false;
  }
  const zhPrefix = t(
    "changes.independentReview.titlePrefix",
    undefined,
    "zh-CN",
  );
  const enPrefix = t("changes.independentReview.titlePrefix", undefined, "en");
  const trimmed = task.title.trim();
  return trimmed.startsWith(zhPrefix) || trimmed.startsWith(enPrefix);
}

/** Returns true when the source task is currently active and must not be interrupted. */
export function isSourceTaskBusy(task: Task): boolean {
  return (
    task.status === "running" ||
    task.status === "starting" ||
    task.status === "awaitingApproval"
  );
}

function classifySeverityTag(rawTag: string): ReviewFindingSeverity | null {
  const normalized = rawTag.trim().toLowerCase();
  const zhHigh = t(
    "changes.independentReview.severityHigh",
    undefined,
    "zh-CN",
  );
  const zhMedium = t(
    "changes.independentReview.severityMedium",
    undefined,
    "zh-CN",
  );
  const zhLow = t("changes.independentReview.severityLow", undefined, "zh-CN");

  if (
    normalized === zhHigh ||
    normalized === "critical" ||
    normalized === "high" ||
    normalized === "blocker" ||
    normalized === "error" ||
    normalized === "p0" ||
    normalized === "p1"
  ) {
    return "high";
  }
  if (
    normalized === zhMedium ||
    normalized === "major" ||
    normalized === "medium" ||
    normalized === "warning" ||
    normalized === "warn" ||
    normalized === "p2"
  ) {
    return "medium";
  }
  if (
    normalized === zhLow ||
    normalized === "low" ||
    normalized === "minor" ||
    normalized === "suggestion" ||
    normalized === "nit" ||
    normalized === "info" ||
    normalized === "p3"
  ) {
    return "low";
  }
  return null;
}

function normalizeFinding(raw: string, index: number): ParsedReviewFinding {
  let text = raw.trim();
  let severity: ReviewFindingSeverity = "info";

  const bracket = BRACKET_TAG_RE.exec(text);
  if (bracket) {
    const matched = classifySeverityTag(bracket[1]);
    if (matched) {
      severity = matched;
      text = text.slice(bracket[0].length).trim();
    }
  }

  let location: string | null = null;
  const codeLoc = FILE_LOCATION_RE.exec(text);
  if (codeLoc) {
    location = codeLoc[1];
  } else {
    const bareLoc = BARE_FILE_LOCATION_RE.exec(text);
    if (bareLoc) {
      location = bareLoc[1];
    }
  }

  return {
    id: `finding-${index + 1}`,
    severity,
    location,
    text: text || raw.trim(),
  };
}

/**
 * Parses a review assistant Markdown response into selectable, editable findings.
 * Falls back to a single finding item when the response is free-form prose so
 * users can always select, edit, and send findings back to the source task.
 */
export function parseReviewFindings(markdown: string): ParsedReviewFinding[] {
  const trimmed = markdown.trim();
  if (!trimmed) return [];

  const lines = trimmed.replace(/\r\n/g, "\n").split("\n");
  const listEntries: string[] = [];
  let inCodeBlock = false;

  for (const line of lines) {
    const stripped = line.trim();
    if (stripped.startsWith("```")) {
      inCodeBlock = !inCodeBlock;
      if (listEntries.length > 0) {
        listEntries[listEntries.length - 1] += `\n${line}`;
      }
      continue;
    }
    if (inCodeBlock) {
      if (listEntries.length > 0) {
        listEntries[listEntries.length - 1] += `\n${line}`;
      }
      continue;
    }

    const match = LIST_ITEM_RE.exec(stripped);
    if (match && !/^\s{2,}/.test(line)) {
      const content = match[1].trim();
      if (content) listEntries.push(content);
      continue;
    }

    if (listEntries.length > 0 && stripped.length > 0 && /^\s+/.test(line)) {
      listEntries[listEntries.length - 1] += `\n${stripped}`;
    }
  }

  if (listEntries.length > 0) {
    return listEntries.map((entry, idx) => normalizeFinding(entry, idx));
  }

  const headingEntries: string[] = [];
  let currentHeading = "";
  const bodyLines: string[] = [];
  const flushHeading = () => {
    const combined = [currentHeading, bodyLines.join("\n").trim()]
      .filter(Boolean)
      .join("\n")
      .trim();
    if (combined) headingEntries.push(combined);
    currentHeading = "";
    bodyLines.length = 0;
  };

  for (const line of lines) {
    const stripped = line.trim();
    const hMatch = HEADING_ITEM_RE.exec(stripped);
    if (hMatch) {
      if (currentHeading) flushHeading();
      currentHeading = hMatch[1].trim();
    } else if (currentHeading) {
      bodyLines.push(line);
    }
  }
  if (currentHeading) flushHeading();

  if (headingEntries.length > 1) {
    return headingEntries.map((entry, idx) => normalizeFinding(entry, idx));
  }

  return [normalizeFinding(trimmed, 0)];
}

function severityLabelKey(severity: ReviewFindingSeverity) {
  switch (severity) {
    case "high":
      return "changes.independentReview.severityHigh" as const;
    case "medium":
      return "changes.independentReview.severityMedium" as const;
    case "low":
      return "changes.independentReview.severityLow" as const;
    default:
      return "changes.independentReview.severityInfo" as const;
  }
}

/** Formats selected findings into a structured repair prompt sent back to the source task. */
export function buildRepairPrompt(
  reviewTitle: string,
  selected: readonly ParsedReviewFinding[],
): string {
  const header = t("changes.independentReview.repairPromptHeader", {
    reviewTitle,
  });
  const lines = selected.map((item, idx) => {
    const sev = t(severityLabelKey(item.severity));
    const hasLoc = item.location && !item.text.includes(item.location);
    const prefix = hasLoc ? `[${sev}] \`${item.location}\` ` : `[${sev}] `;
    return `${idx + 1}. ${prefix}${item.text.trim()}`;
  });
  const footer = t("changes.independentReview.repairPromptFooter");
  return `${header}\n\n${lines.join("\n")}\n\n${footer}`;
}

/**
 * Top bar inside ChangesPanel for independent review tasks:
 * lets the user jump back to the source task, check/edit extracted review
 * findings, and send them back to the source task (or safely save to draft
 * when the source task is busy).
 */
export function ReviewFeedbackBar({ task }: { task: Task }) {
  const tr = useT();
  const isReview = isIndependentReviewTask(task);
  const sourceTaskId = task.parent?.taskId ?? null;
  const sourceTask = useTasksStore((s) =>
    sourceTaskId ? s.tasks.find((item) => item.id === sourceTaskId) : undefined,
  );
  const transcript = useTranscript(
    isReview ? task.id : null,
    task.lastEventSeq,
  );
  const transcriptItems = transcript?.items;

  const latestReply = useMemo(() => {
    if (!transcriptItems) return null;
    for (let i = transcriptItems.length - 1; i >= 0; i -= 1) {
      const item = transcriptItems[i];
      if (item.kind === "agent" && !item.streaming && item.text.trim()) {
        return { key: `${item.id}:${item.seq}`, text: item.text };
      }
    }
    return null;
  }, [transcriptItems]);

  const [findings, setFindings] = useState<EditableFinding[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (!latestReply) {
      setFindings([]);
      setEditingId(null);
      return;
    }
    const parsed = parseReviewFindings(latestReply.text);
    setFindings(parsed.map((item) => ({ ...item, selected: true })));
    setEditingId(null);
  }, [latestReply]);

  if (!isReview) return null;

  const selectedFindings = findings.filter(
    (item) => item.selected && item.text.trim().length > 0,
  );
  const allSelected =
    findings.length > 0 && findings.every((item) => item.selected);
  const sourceBusy = sourceTask ? isSourceTaskBusy(sourceTask) : false;
  const sourceArchived = Boolean(sourceTask?.archived);
  const mustWriteDraft = sourceBusy || sourceArchived;

  function writeToSourceDraft(target: Task, payload: string, count: number) {
    useDraftsStore.getState().update(target.id, (draft) => ({
      ...draft,
      text: draft.text.trim() ? `${draft.text.trim()}\n\n${payload}` : payload,
    }));
    useUiStore.getState().selectTask(target.id);
    toast(
      sourceBusy
        ? tr("changes.independentReview.savedDraftRunningToast", { count })
        : tr("changes.independentReview.savedDraftToast", { count }),
    );
  }

  async function handleSendToSource(forceDraft = false) {
    if (!sourceTask || selectedFindings.length === 0 || sending) return;
    const payload = buildRepairPrompt(task.title, selectedFindings);
    const count = selectedFindings.length;

    // Never interrupt an active/running or archived source task.
    if (forceDraft || isSourceTaskBusy(sourceTask) || sourceTask.archived) {
      writeToSourceDraft(sourceTask, payload, count);
      return;
    }

    setSending(true);
    try {
      await api.taskPrompt(sourceTask.id, [{ text: { text: payload } }]);
      useUiStore.getState().selectTask(sourceTask.id);
      toast(tr("changes.independentReview.sentToast", { count }));
    } catch (err) {
      reportError(err);
    } finally {
      setSending(false);
    }
  }

  return (
    <section
      className="review-feedback-bar"
      aria-label={tr("changes.independentReview.feedbackAria")}
    >
      <div className="review-feedback-head">
        <span className="review-feedback-badge">
          <ShieldCheck size={12} aria-hidden="true" />
          {tr("changes.independentReview.feedbackBadge")}
        </span>
        <span
          className="review-feedback-source"
          title={sourceTask?.title ?? undefined}
        >
          {sourceTask
            ? tr("changes.independentReview.sourceLabel", {
                title: sourceTask.title,
              })
            : tr("changes.independentReview.sourceDeleted")}
        </span>
        <Button
          variant="ghost"
          className="review-feedback-view-source"
          disabled={!sourceTask}
          onClick={() => {
            if (sourceTask) {
              useUiStore.getState().selectTask(sourceTask.id);
            }
          }}
        >
          <ArrowLeft size={12} aria-hidden="true" />
          {tr("changes.independentReview.viewSource")}
        </Button>
      </div>

      {findings.length === 0 ? (
        <p className="review-feedback-waiting" role="status">
          {tr("changes.independentReview.waitingReply")}
        </p>
      ) : (
        <>
          <div className="review-feedback-controls">
            <span>
              {tr("changes.independentReview.findingsSummary", {
                selected: selectedFindings.length,
                total: findings.length,
              })}
            </span>
            <Button
              variant="ghost"
              className="review-feedback-select-toggle"
              onClick={() =>
                setFindings((prev) =>
                  prev.map((item) => ({ ...item, selected: !allSelected })),
                )
              }
            >
              {allSelected
                ? tr("changes.independentReview.deselectAll")
                : tr("changes.independentReview.selectAll")}
            </Button>
          </div>

          <ul className="review-feedback-list">
            {findings.map((item, idx) => {
              const isEditing = editingId === item.id;
              return (
                <li
                  key={item.id}
                  className="review-feedback-item"
                  data-selected={item.selected}
                >
                  <div className="review-feedback-item-row">
                    <input
                      type="checkbox"
                      className="review-feedback-checkbox"
                      checked={item.selected}
                      aria-label={tr(
                        "changes.independentReview.toggleItemAria",
                        { index: idx + 1 },
                      )}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setFindings((prev) =>
                          prev.map((entry) =>
                            entry.id === item.id
                              ? { ...entry, selected: checked }
                              : entry,
                          ),
                        );
                      }}
                    />
                    <div className="review-feedback-item-body">
                      <div className="review-feedback-item-meta">
                        <span
                          className="review-feedback-severity"
                          data-severity={item.severity}
                        >
                          {tr(severityLabelKey(item.severity))}
                        </span>
                        {item.location && (
                          <code
                            className="review-feedback-location"
                            title={item.location}
                          >
                            {item.location}
                          </code>
                        )}
                      </div>
                      {isEditing ? (
                        <div className="review-feedback-edit-area">
                          <Textarea
                            className="review-feedback-edit-input"
                            aria-label={tr(
                              "changes.independentReview.editInputAria",
                            )}
                            value={item.text}
                            onChange={(event) => {
                              const nextText = event.target.value;
                              setFindings((prev) =>
                                prev.map((entry) =>
                                  entry.id === item.id
                                    ? { ...entry, text: nextText }
                                    : entry,
                                ),
                              );
                            }}
                          />
                          <div className="review-feedback-edit-actions">
                            <Button
                              variant="ghost"
                              onClick={() => setEditingId(null)}
                            >
                              <Check size={12} aria-hidden="true" />
                              {tr("changes.independentReview.doneEdit")}
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <p className="review-feedback-text">{item.text}</p>
                      )}
                    </div>
                    {!isEditing && (
                      <IconButton
                        className="review-feedback-edit-btn"
                        label={tr("changes.independentReview.editItemAria", {
                          index: idx + 1,
                        })}
                        onClick={() => setEditingId(item.id)}
                      >
                        <Pencil size={12} aria-hidden="true" />
                      </IconButton>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>

          {sourceBusy && (
            <p className="review-feedback-notice" role="status">
              {tr("changes.independentReview.sourceRunningNotice")}
            </p>
          )}
          {!sourceBusy && sourceArchived && (
            <p className="review-feedback-notice" role="status">
              {tr("changes.independentReview.sourceArchivedNotice")}
            </p>
          )}

          <div className="review-feedback-footer">
            {!mustWriteDraft && sourceTask && (
              <Button
                variant="ghost"
                disabled={sending || selectedFindings.length === 0}
                onClick={() => void handleSendToSource(true)}
              >
                {tr("changes.independentReview.writeDraftRunning")}
              </Button>
            )}
            <Button
              variant="primary"
              disabled={sending || !sourceTask || selectedFindings.length === 0}
              onClick={() => void handleSendToSource(false)}
            >
              <Send size={12} aria-hidden="true" />
              {sending
                ? tr("changes.independentReview.sendingToSource")
                : mustWriteDraft
                  ? tr("changes.independentReview.writeDraftRunning")
                  : tr("changes.independentReview.sendToSource")}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
