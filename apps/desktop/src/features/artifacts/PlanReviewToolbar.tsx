import type { Task } from "@braid/protocol-ts";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  MessageSquarePlus,
  Pencil,
  Send,
  Trash2,
} from "lucide-react";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Button,
  IconButton,
  Input,
  ScrollArea,
  Select,
  Textarea,
  toast,
} from "../../components/ui";
import { useI18n } from "../../i18n";
import { useDraftsStore } from "../../stores/drafts";
import { canPrompt, useQueueStore } from "../../stores/queue";
import { useTasksStore } from "../../stores/tasks";
import { promptError } from "../composer/prompt";
import {
  addPlanAnnotation,
  buildApprovePlanPrompt,
  clearPlanAnnotations,
  extractPlanSections,
  formatPlanAnnotationsPrompt,
  type PlanAnnotation,
  removePlanAnnotation,
  updatePlanAnnotation,
  usePlanAnnotations,
} from "./plan-artifacts";

const GENERAL_SECTION_VALUE = "__general__";

export interface PlanReviewToolbarProps {
  task: Task;
  artifactPath: string;
  markdownText: string;
  version: number;
}

function writeMessageToDraft(taskId: string, message: string) {
  const trimmed = message.trim();
  if (!trimmed) return;
  useDraftsStore.getState().update(taskId, (current) => {
    const existing = current.text.trim();
    if (!existing) {
      return { ...current, text: trimmed };
    }
    if (existing.includes(trimmed)) {
      return current;
    }
    return {
      ...current,
      text: `${current.text.trimEnd()}\n\n${trimmed}`,
    };
  });
  document
    .querySelector<HTMLTextAreaElement>("[data-braid-composer-input]")
    ?.focus();
}

/**
 * Interactive review footer for implementation plans: supports per-section
 * annotations, structured revision submission, and one-click implementation approval.
 */
export function PlanReviewToolbar({
  task,
  artifactPath,
  markdownText,
  version,
}: PlanReviewToolbarProps) {
  const { locale, t: tr } = useI18n();
  const sectionFieldId = useId();
  const quoteFieldId = useId();
  const commentFieldId = useId();

  const sections = useMemo(
    () => extractPlanSections(markdownText),
    [markdownText],
  );
  const annotations = usePlanAnnotations(task.id, artifactPath);

  const [listExpanded, setListExpanded] = useState(true);
  const [composerOpen, setComposerOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [selectedSectionId, setSelectedSectionId] = useState<string>(
    sections[0]?.id ?? GENERAL_SECTION_VALUE,
  );
  const [quote, setQuote] = useState("");
  const [comment, setComment] = useState("");
  const [sendingMode, setSendingMode] = useState<"approve" | "revise" | null>(
    null,
  );

  const commentRef = useRef<HTMLTextAreaElement>(null);

  const sectionOptions = useMemo(() => {
    const opts = sections.map((sec) => ({
      value: sec.id,
      label:
        sec.level > 0
          ? `${"#".repeat(Math.min(sec.level, 3))} ${sec.heading}`
          : sec.heading,
    }));
    opts.push({
      value: GENERAL_SECTION_VALUE,
      label: tr("artifacts.plan.sectionGeneral"),
    });
    return opts;
  }, [sections, tr]);

  useEffect(() => {
    if (composerOpen) {
      requestAnimationFrame(() => commentRef.current?.focus());
    }
  }, [composerOpen]);

  useEffect(() => {
    if (
      selectedSectionId !== GENERAL_SECTION_VALUE &&
      !sections.some((sec) => sec.id === selectedSectionId)
    ) {
      setSelectedSectionId(sections[0]?.id ?? GENERAL_SECTION_VALUE);
    }
  }, [sections, selectedSectionId]);

  useEffect(() => {
    if (editingId && !annotations.some((item) => item.id === editingId)) {
      setEditingId(null);
      setComposerOpen(false);
      setComment("");
      setQuote("");
    }
  }, [annotations, editingId]);

  const openNewAnnotation = useCallback(() => {
    const defaultSection = sections[0];
    setEditingId(null);
    setSelectedSectionId(defaultSection?.id ?? GENERAL_SECTION_VALUE);
    setQuote(defaultSection?.excerpt ?? "");
    setComment("");
    setComposerOpen(true);
    setListExpanded(true);
  }, [sections]);

  const openEditAnnotation = useCallback(
    (item: PlanAnnotation) => {
      const matched = sections.find(
        (sec) =>
          sec.heading.toLowerCase() === item.sectionHeading.toLowerCase() &&
          (item.sectionLine === undefined ||
            sec.startLine === item.sectionLine),
      );
      setEditingId(item.id);
      setSelectedSectionId(matched?.id ?? GENERAL_SECTION_VALUE);
      setQuote(item.quote ?? "");
      setComment(item.comment);
      setComposerOpen(true);
      setListExpanded(true);
    },
    [sections],
  );

  const closeComposer = useCallback(() => {
    setComposerOpen(false);
    setEditingId(null);
    setComment("");
    setQuote("");
  }, []);

  const handleSectionChange = useCallback(
    (nextId: string) => {
      const prevSection = sections.find((sec) => sec.id === selectedSectionId);
      const nextSection = sections.find((sec) => sec.id === nextId);
      setSelectedSectionId(nextId);
      if (
        !editingId &&
        (!quote.trim() || quote.trim() === (prevSection?.excerpt ?? "").trim())
      ) {
        setQuote(nextSection?.excerpt ?? "");
      }
    },
    [editingId, quote, sections, selectedSectionId],
  );

  const handleSaveAnnotation = useCallback(() => {
    const trimmed = comment.trim();
    if (!trimmed) return;
    const chosenSection = sections.find((sec) => sec.id === selectedSectionId);
    const sectionHeading =
      chosenSection?.heading ?? tr("artifacts.plan.sectionGeneral");
    const sectionLine = chosenSection?.startLine;

    if (editingId) {
      updatePlanAnnotation(task.id, artifactPath, editingId, {
        comment: trimmed,
        sectionHeading,
        quote,
      });
    } else {
      addPlanAnnotation(task.id, artifactPath, {
        sectionHeading,
        sectionLine,
        quote,
        comment: trimmed,
      });
    }
    closeComposer();
    setListExpanded(true);
  }, [
    artifactPath,
    closeComposer,
    comment,
    editingId,
    quote,
    sections,
    selectedSectionId,
    task.id,
    tr,
  ]);

  const handleCommentKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closeComposer();
        return;
      }
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        handleSaveAnnotation();
      }
    },
    [closeComposer, handleSaveAnnotation],
  );

  const dispatchPlanMessage = useCallback(
    async (message: string, mode: "approve" | "revise") => {
      const latestTask =
        useTasksStore.getState().tasks.find((item) => item.id === task.id) ??
        task;
      if (latestTask.archived) return;

      const queueStore = useQueueStore.getState();
      const canSendNow =
        canPrompt(latestTask.status) &&
        !queueStore.queues[task.id] &&
        !queueStore.direct[task.id];

      if (!canSendNow) {
        writeMessageToDraft(task.id, message);
        toast(tr("artifacts.plan.draftFallback"), "info");
        return;
      }

      setSendingMode(mode);
      try {
        const sent = await queueStore.sendDirect(task.id, {
          text: message,
          images: [],
        });
        if (!sent) {
          writeMessageToDraft(task.id, message);
          toast(tr("artifacts.plan.draftFallback"), "info");
          return;
        }
        if (mode === "revise") {
          clearPlanAnnotations(task.id, artifactPath);
          closeComposer();
          toast(tr("artifacts.plan.revisionSent"));
        } else {
          toast(tr("artifacts.plan.approveSent"));
        }
      } catch (failure) {
        toast(
          tr("artifacts.plan.sendFailed", { error: promptError(failure) }),
          "error",
        );
      } finally {
        setSendingMode(null);
      }
    },
    [artifactPath, closeComposer, task, tr],
  );

  const handleApprove = useCallback(() => {
    const prompt = buildApprovePlanPrompt({
      path: artifactPath,
      version,
      locale,
    });
    void dispatchPlanMessage(prompt, "approve");
  }, [artifactPath, dispatchPlanMessage, locale, version]);

  const handleRequestRevision = useCallback(() => {
    if (annotations.length === 0) return;
    const prompt = formatPlanAnnotationsPrompt({
      path: artifactPath,
      version,
      annotations,
      locale,
    });
    if (!prompt) return;
    void dispatchPlanMessage(prompt, "revise");
  }, [annotations, artifactPath, dispatchPlanMessage, locale, version]);

  const busy = sendingMode !== null;

  return (
    <section
      className="plan-review-toolbar"
      aria-label={tr("artifacts.plan.toolbarAria")}
    >
      <div className="plan-review-notes-bar">
        <button
          type="button"
          className="plan-review-notes-toggle"
          aria-expanded={listExpanded}
          aria-label={tr("artifacts.plan.toggleAnnotationsAria")}
          onClick={() => setListExpanded((prev) => !prev)}
        >
          {listExpanded ? (
            <ChevronDown size={13} aria-hidden="true" />
          ) : (
            <ChevronRight size={13} aria-hidden="true" />
          )}
          <span className="plan-review-notes-title">
            {tr("artifacts.plan.annotationsTitle")}
          </span>
          {annotations.length > 0 && (
            <span className="plan-review-notes-badge">
              {annotations.length}
            </span>
          )}
        </button>

        <div className="plan-review-notes-actions">
          {annotations.length > 0 && (
            <Button
              variant="ghost"
              className="plan-review-mini-btn"
              aria-label={tr("artifacts.plan.clearAnnotationsAria")}
              disabled={busy}
              onClick={() => clearPlanAnnotations(task.id, artifactPath)}
            >
              {tr("artifacts.plan.clearAnnotations")}
            </Button>
          )}
          <Button
            variant="ghost"
            className="plan-review-mini-btn"
            disabled={busy || task.archived}
            onClick={openNewAnnotation}
          >
            <MessageSquarePlus size={12} aria-hidden="true" />
            <span>{tr("artifacts.plan.addAnnotation")}</span>
          </Button>
        </div>
      </div>

      {composerOpen && (
        <div className="plan-review-composer">
          <div className="plan-review-field">
            <label htmlFor={sectionFieldId} className="plan-review-field-label">
              {tr("artifacts.plan.sectionSelectLabel")}
            </label>
            <Select
              id={sectionFieldId}
              label={tr("artifacts.plan.sectionSelectAria")}
              value={selectedSectionId}
              onValueChange={handleSectionChange}
              options={sectionOptions}
              className="plan-review-section-select"
            />
          </div>

          <div className="plan-review-field">
            <label htmlFor={quoteFieldId} className="plan-review-field-label">
              {tr("artifacts.plan.quoteLabel")}
            </label>
            <Input
              id={quoteFieldId}
              value={quote}
              placeholder={tr("artifacts.plan.quotePlaceholder")}
              onChange={(event) => setQuote(event.currentTarget.value)}
            />
          </div>

          <div className="plan-review-field">
            <label htmlFor={commentFieldId} className="plan-review-field-label">
              {tr("artifacts.plan.commentLabel")}
            </label>
            <Textarea
              id={commentFieldId}
              ref={commentRef}
              rows={2}
              value={comment}
              placeholder={tr("artifacts.plan.commentPlaceholder")}
              onChange={(event) => setComment(event.currentTarget.value)}
              onKeyDown={handleCommentKeyDown}
            />
          </div>

          <div className="plan-review-composer-actions">
            <Button variant="ghost" onClick={closeComposer}>
              {tr("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={!comment.trim()}
              onClick={handleSaveAnnotation}
            >
              {tr("artifacts.plan.saveAnnotation")}
            </Button>
          </div>
        </div>
      )}

      {listExpanded && annotations.length > 0 && (
        <ScrollArea className="plan-review-notes-scroll">
          <ul
            className="plan-review-notes-list"
            aria-label={tr("artifacts.plan.annotationsTitle")}
          >
            {annotations.map((item) => (
              <li key={item.id} className="plan-review-note-item">
                <div className="plan-review-note-head">
                  <span className="plan-review-note-section">
                    {item.sectionHeading}
                    {item.sectionLine ? ` · L${item.sectionLine}` : ""}
                  </span>
                  <span className="plan-review-note-btns">
                    <IconButton
                      label={tr("artifacts.plan.editAnnotation")}
                      disabled={busy}
                      onClick={() => openEditAnnotation(item)}
                    >
                      <Pencil size={12} aria-hidden="true" />
                    </IconButton>
                    <IconButton
                      label={tr("artifacts.plan.deleteAnnotation")}
                      disabled={busy}
                      onClick={() =>
                        removePlanAnnotation(task.id, artifactPath, item.id)
                      }
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </IconButton>
                  </span>
                </div>
                {item.quote && (
                  <blockquote className="plan-review-note-quote">
                    {item.quote}
                  </blockquote>
                )}
                <p className="plan-review-note-body">{item.comment}</p>
              </li>
            ))}
          </ul>
        </ScrollArea>
      )}

      <div className="plan-review-actions">
        {task.archived ? (
          <span className="plan-review-archived-hint">
            {tr("artifacts.plan.archivedHint")}
          </span>
        ) : (
          <>
            <Button
              variant={annotations.length === 0 ? "primary" : "default"}
              className="plan-review-action-btn"
              disabled={busy}
              onClick={handleApprove}
            >
              <CheckCircle2 size={13} aria-hidden="true" />
              <span>
                {sendingMode === "approve"
                  ? tr("artifacts.plan.sending")
                  : tr("artifacts.plan.approveAction")}
              </span>
            </Button>
            <Button
              variant={annotations.length > 0 ? "primary" : "default"}
              className="plan-review-action-btn"
              disabled={annotations.length === 0 || busy}
              onClick={handleRequestRevision}
            >
              <Send size={12} aria-hidden="true" />
              <span>
                {sendingMode === "revise"
                  ? tr("artifacts.plan.sending")
                  : annotations.length > 0
                    ? tr("artifacts.plan.requestRevisionWithCount", {
                        count: annotations.length,
                      })
                    : tr("artifacts.plan.requestRevisionAction")}
              </span>
            </Button>
          </>
        )}
      </div>
    </section>
  );
}
