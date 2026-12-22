import {
  ChevronDown,
  ChevronRight,
  MessageSquare,
  Pencil,
  Trash2,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  CodeLineCommentSummary,
  CodeLineSelection,
} from "../../components/code";
import { Button, IconButton, ScrollArea, Textarea } from "../../components/ui";
import { useT } from "../../i18n";
import {
  countCommentsByFile,
  EMPTY_REVIEW_COMMENTS,
  formatLineRange,
  normalizeReviewPath,
  type ReviewComment,
  type ReviewCommentSide,
  useReviewCommentsStore,
  useTaskReviewComments,
} from "../../stores/review-comments";

export interface InlineCommentDraft {
  filePath: string;
  startLine: number;
  endLine: number;
  side: ReviewCommentSide;
  snippet: string;
}

/** Shared state and handlers for inline code/diff commenting in Changes, Files, and Review views. */
export function useInlineComments(taskId: string, activePath: string | null) {
  const [commentDraft, setCommentDraft] = useState<InlineCommentDraft | null>(
    null,
  );
  const [editingComment, setEditingComment] = useState<ReviewComment | null>(
    null,
  );
  const taskComments = useTaskReviewComments(taskId);
  const commentCounts = useMemo(
    () => countCommentsByFile(taskComments),
    [taskComments],
  );
  const fileComments = useMemo(() => {
    if (!activePath || taskComments.length === 0) return EMPTY_REVIEW_COMMENTS;
    const norm = normalizeReviewPath(activePath);
    return taskComments.filter(
      (item) => normalizeReviewPath(item.filePath) === norm,
    );
  }, [taskComments, activePath]);

  useEffect(() => {
    void activePath;
    setCommentDraft(null);
    setEditingComment(null);
  }, [activePath]);

  const onRequestComment = useCallback(
    (selection: CodeLineSelection) => {
      if (!activePath) return;
      setEditingComment(null);
      setCommentDraft({ filePath: activePath, ...selection });
    },
    [activePath],
  );

  const onSelectComment = useCallback(
    (summary: CodeLineCommentSummary) => {
      const full = fileComments.find((item) => item.id === summary.id);
      if (!full) return;
      setCommentDraft(null);
      setEditingComment(full);
    },
    [fileComments],
  );

  const onStartEdit = useCallback((comment: ReviewComment) => {
    setCommentDraft(null);
    setEditingComment(comment);
  }, []);

  const onSaveNew = useCallback(
    (draft: InlineCommentDraft, body: string) => {
      useReviewCommentsStore.getState().addComment({
        taskId,
        filePath: draft.filePath,
        startLine: draft.startLine,
        endLine: draft.endLine,
        side: draft.side,
        snippet: draft.snippet,
        body,
      });
      setCommentDraft(null);
    },
    [taskId],
  );

  const onSaveEdit = useCallback(
    (comment: ReviewComment, body: string) => {
      useReviewCommentsStore.getState().updateComment(taskId, comment.id, body);
      setEditingComment(null);
    },
    [taskId],
  );

  const onDelete = useCallback(
    (comment: ReviewComment) => {
      useReviewCommentsStore.getState().removeComment(taskId, comment.id);
      setEditingComment((prev) => (prev?.id === comment.id ? null : prev));
    },
    [taskId],
  );

  const onCancel = useCallback(() => {
    setCommentDraft(null);
    setEditingComment(null);
  }, []);

  return {
    taskComments,
    commentCounts,
    fileComments,
    commentDraft,
    editingComment,
    onRequestComment,
    onSelectComment,
    onStartEdit,
    onSaveNew,
    onSaveEdit,
    onDelete,
    onCancel,
  };
}

export interface InlineCommentBarProps {
  /** Non-null when adding a new inline comment. */
  draft: InlineCommentDraft | null;
  /** Non-null when editing an existing inline comment. */
  editing: ReviewComment | null;
  onSaveNew: (draft: InlineCommentDraft, body: string) => void;
  onSaveEdit: (comment: ReviewComment, body: string) => void;
  onCancel: () => void;
}

function useSideLabel() {
  const t = useT();
  return (side: ReviewCommentSide): string => {
    if (side === "old") return t("changes.commentSideOld");
    if (side === "new") return t("changes.commentSideNew");
    return t("changes.commentSideFile");
  };
}

/** Lightweight inline comment composer/editor docked inside Changes, Files, and Review panes. */
export function InlineCommentBar({
  draft,
  editing,
  onSaveNew,
  onSaveEdit,
  onCancel,
}: InlineCommentBarProps) {
  const t = useT();
  const sideLabel = useSideLabel();
  const active = editing ?? draft;
  const [body, setBody] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const activeKey = editing
    ? `edit:${editing.id}:${editing.body}`
    : draft
      ? `new:${draft.filePath}:${draft.side}:${draft.startLine}-${draft.endLine}`
      : "";

  useEffect(() => {
    if (!activeKey) {
      setBody("");
      return;
    }
    setBody(editing ? editing.body : "");
    requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  }, [activeKey, editing]);

  if (!active) return null;

  const location = `${active.filePath}:${formatLineRange(active.startLine, active.endLine)}`;
  const trimmedSnippet = active.snippet.trim();
  const previewLines = trimmedSnippet.split(/\r?\n/).slice(0, 3).join("\n");

  const handleSave = () => {
    if (!body.trim()) return;
    if (editing) {
      onSaveEdit(editing, body);
    } else if (draft) {
      onSaveNew(draft, body);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      handleSave();
    }
  };

  return (
    <section
      className="inline-comment-bar"
      aria-label={
        editing ? t("changes.commentEditTitle") : t("changes.commentAddTitle")
      }
    >
      <div className="inline-comment-bar-head">
        <span className="inline-comment-bar-title">
          {editing
            ? t("changes.commentEditTitle")
            : t("changes.commentAddTitle")}
        </span>
        <code className="inline-comment-location" title={location}>
          {location}
        </code>
        {active.side !== "file" && (
          <span className="inline-comment-side" data-side={active.side}>
            {sideLabel(active.side)}
          </span>
        )}
        <IconButton
          label={t("common.close")}
          className="inline-comment-close"
          onClick={onCancel}
        >
          <X size={13} aria-hidden="true" />
        </IconButton>
      </div>

      {previewLines && (
        <pre className="inline-comment-snippet">
          <code>{previewLines}</code>
        </pre>
      )}

      <Textarea
        ref={inputRef}
        className="inline-comment-textarea"
        rows={2}
        aria-label={t("changes.commentInputAria")}
        placeholder={t("changes.commentPlaceholder")}
        value={body}
        onChange={(event) => setBody(event.currentTarget.value)}
        onKeyDown={handleKeyDown}
      />

      <div className="inline-comment-actions">
        <Button variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button variant="primary" disabled={!body.trim()} onClick={handleSave}>
          {editing ? t("changes.commentUpdate") : t("changes.commentSave")}
        </Button>
      </div>
    </section>
  );
}

export interface FileCommentsListProps {
  comments: readonly ReviewComment[];
  editingId?: string | null;
  onEdit: (comment: ReviewComment) => void;
  onDelete: (comment: ReviewComment) => void;
}

/** Collapsible per-file list of inline review comments for quick inspection, editing, and removal. */
export function FileCommentsList({
  comments,
  editingId,
  onEdit,
  onDelete,
}: FileCommentsListProps) {
  const t = useT();
  const sideLabel = useSideLabel();
  const [expanded, setExpanded] = useState(true);
  const prevCountRef = useRef(comments.length);

  useEffect(() => {
    if (comments.length > prevCountRef.current) {
      setExpanded(true);
    }
    prevCountRef.current = comments.length;
  }, [comments.length]);

  const sorted = useMemo(
    () =>
      [...comments].sort((a, b) => {
        if (a.startLine !== b.startLine) return a.startLine - b.startLine;
        return a.createdAt - b.createdAt;
      }),
    [comments],
  );

  if (comments.length === 0) return null;

  return (
    <section
      className="file-comments-section"
      aria-label={t("changes.commentFileListHeading", {
        count: comments.length,
      })}
    >
      <button
        type="button"
        className="file-comments-toggle"
        aria-expanded={expanded}
        aria-label={t("changes.commentListToggleAria")}
        onClick={() => setExpanded((prev) => !prev)}
      >
        {expanded ? (
          <ChevronDown size={13} aria-hidden="true" />
        ) : (
          <ChevronRight size={13} aria-hidden="true" />
        )}
        <MessageSquare size={12} aria-hidden="true" />
        <span>
          {t("changes.commentFileListHeading", { count: comments.length })}
        </span>
      </button>

      {expanded && (
        <ScrollArea className="file-comments-scroll">
          <ul className="file-comments-list">
            {sorted.map((comment) => {
              const range = formatLineRange(comment.startLine, comment.endLine);
              const isEditing = editingId === comment.id;
              return (
                <li
                  key={comment.id}
                  className="file-comments-item"
                  data-editing={isEditing || undefined}
                >
                  <div className="file-comments-item-meta">
                    <code className="file-comments-range">{range}</code>
                    {comment.side !== "file" && (
                      <span
                        className="inline-comment-side"
                        data-side={comment.side}
                      >
                        {sideLabel(comment.side)}
                      </span>
                    )}
                    <span className="file-comments-item-actions">
                      <IconButton
                        label={t("changes.commentEditAria")}
                        onClick={() => onEdit(comment)}
                      >
                        <Pencil size={12} aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={t("changes.commentDeleteAria")}
                        onClick={() => onDelete(comment)}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                      </IconButton>
                    </span>
                  </div>
                  <p className="file-comments-body">{comment.body}</p>
                </li>
              );
            })}
          </ul>
        </ScrollArea>
      )}
    </section>
  );
}
