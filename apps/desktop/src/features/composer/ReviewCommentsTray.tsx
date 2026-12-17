import type { TaskId } from "@braid/protocol-ts";
import {
  ChevronDown,
  ChevronRight,
  MessageSquare,
  Pencil,
  Send,
  Trash2,
} from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button, IconButton, Textarea } from "../../components/ui";
import { useT } from "../../i18n";
import {
  countDistinctFiles,
  formatLineRange,
  normalizeReviewPath,
  type ReviewComment,
  useReviewCommentsStore,
  useTaskReviewComments,
} from "../../stores/review-comments";
import { useUiStore } from "../../stores/ui";

export interface ReviewCommentsTrayProps {
  taskId: TaskId;
  disabled?: boolean;
  sending?: boolean;
  onSendComments: () => void;
}

/** Compact collapsible tray above Composer summarizing pending inline review comments. */
export function ReviewCommentsTray({
  taskId,
  disabled = false,
  sending = false,
  onSendComments,
}: ReviewCommentsTrayProps) {
  const t = useT();
  const comments = useTaskReviewComments(taskId);
  const [expanded, setExpanded] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingBody, setEditingBody] = useState("");
  const editInputRef = useRef<HTMLTextAreaElement>(null);

  const distinctFiles = useMemo(() => countDistinctFiles(comments), [comments]);

  useEffect(() => {
    if (editingId) {
      requestAnimationFrame(() => editInputRef.current?.focus());
    }
  }, [editingId]);

  useEffect(() => {
    if (editingId && !comments.some((item) => item.id === editingId)) {
      setEditingId(null);
      setEditingBody("");
    }
  }, [comments, editingId]);

  if (comments.length === 0) return null;

  const startEdit = (comment: ReviewComment) => {
    setEditingId(comment.id);
    setEditingBody(comment.body);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditingBody("");
  };

  const saveEdit = (comment: ReviewComment) => {
    if (!editingBody.trim()) return;
    useReviewCommentsStore
      .getState()
      .updateComment(taskId, comment.id, editingBody);
    cancelEdit();
  };

  const handleEditKeyDown = (
    event: KeyboardEvent<HTMLTextAreaElement>,
    comment: ReviewComment,
  ) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      cancelEdit();
      return;
    }
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      saveEdit(comment);
    }
  };

  const sideLabel = (side: ReviewComment["side"]) => {
    if (side === "old") return t("changes.commentSideOld");
    if (side === "new") return t("changes.commentSideNew");
    return null;
  };

  return (
    <section
      className="review-comments-tray"
      aria-label={t("composer.reviewComments.aria")}
    >
      <div className="review-comments-tray-header">
        <button
          type="button"
          className="review-comments-tray-toggle"
          aria-expanded={expanded}
          aria-label={t("composer.reviewComments.toggleAria")}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? (
            <ChevronDown size={13} aria-hidden="true" />
          ) : (
            <ChevronRight size={13} aria-hidden="true" />
          )}
          <MessageSquare
            size={13}
            className="review-comments-tray-icon"
            aria-hidden="true"
          />
          <span className="review-comments-tray-summary">
            {t("composer.reviewComments.summary", {
              count: comments.length,
              files: distinctFiles,
            })}
          </span>
        </button>

        <div className="review-comments-tray-actions">
          <Button
            variant="ghost"
            className="review-comments-tray-clear"
            aria-label={t("composer.reviewComments.clearAllAria")}
            disabled={disabled || sending}
            onClick={() =>
              useReviewCommentsStore.getState().clearTaskComments(taskId)
            }
          >
            {t("composer.reviewComments.clearAll")}
          </Button>
          <Button
            variant="primary"
            className="review-comments-tray-send"
            aria-label={t("composer.reviewComments.sendAria", {
              count: comments.length,
            })}
            disabled={disabled || sending}
            onClick={onSendComments}
          >
            <Send size={12} aria-hidden="true" />
            <span>
              {sending
                ? t("composer.task.sending")
                : t("composer.reviewComments.send")}
            </span>
          </Button>
        </div>
      </div>

      {expanded && (
        <ul className="review-comments-tray-list">
          {comments.map((comment) => {
            const normPath = normalizeReviewPath(comment.filePath);
            const range = formatLineRange(comment.startLine, comment.endLine);
            const location = `${normPath}:${range}`;
            const side = sideLabel(comment.side);
            const isEditing = editingId === comment.id;
            const snippetFirstLine = comment.snippet
              .trim()
              .split(/\r?\n/)[0]
              ?.trim();

            return (
              <li key={comment.id} className="review-comments-tray-item">
                <div className="review-comments-tray-item-top">
                  <button
                    type="button"
                    className="review-comments-tray-loc"
                    aria-label={t("composer.reviewComments.jumpToFileAria", {
                      path: comment.filePath,
                    })}
                    title={location}
                    onClick={() =>
                      useUiStore
                        .getState()
                        .openRightPanel(
                          comment.side === "file" ? "files" : "changes",
                          { path: comment.filePath },
                        )
                    }
                  >
                    <code>{location}</code>
                  </button>
                  {side && (
                    <span
                      className="review-comments-tray-side"
                      data-side={comment.side}
                    >
                      {side}
                    </span>
                  )}
                  <span className="review-comments-tray-item-actions">
                    <IconButton
                      label={t("composer.reviewComments.editAria", {
                        location,
                      })}
                      disabled={disabled || sending}
                      onClick={() => startEdit(comment)}
                    >
                      <Pencil size={12} aria-hidden="true" />
                    </IconButton>
                    <IconButton
                      label={t("composer.reviewComments.deleteAria", {
                        location,
                      })}
                      disabled={disabled || sending}
                      onClick={() =>
                        useReviewCommentsStore
                          .getState()
                          .removeComment(taskId, comment.id)
                      }
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </IconButton>
                  </span>
                </div>

                {snippetFirstLine && !isEditing && (
                  <code className="review-comments-tray-snippet">
                    {snippetFirstLine}
                  </code>
                )}

                {isEditing ? (
                  <div className="review-comments-tray-edit">
                    <Textarea
                      ref={editInputRef}
                      rows={2}
                      aria-label={t("composer.reviewComments.editAria", {
                        location,
                      })}
                      placeholder={t("composer.reviewComments.editPlaceholder")}
                      value={editingBody}
                      onChange={(event) =>
                        setEditingBody(event.currentTarget.value)
                      }
                      onKeyDown={(event) => handleEditKeyDown(event, comment)}
                    />
                    <div className="review-comments-tray-edit-actions">
                      <Button variant="ghost" onClick={cancelEdit}>
                        {t("common.cancel")}
                      </Button>
                      <Button
                        variant="primary"
                        disabled={!editingBody.trim()}
                        onClick={() => saveEdit(comment)}
                      >
                        {t("common.save")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <p className="review-comments-tray-body">{comment.body}</p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
