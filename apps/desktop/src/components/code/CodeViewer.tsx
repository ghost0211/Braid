import { Compartment, EditorState } from "@codemirror/state";
import {
  EditorView,
  highlightSpecialChars,
  lineNumbers,
} from "@codemirror/view";
import clsx from "clsx";
import { MessageSquarePlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import "./code.css";
import {
  type CodeLineCommentSummary,
  type CodeLineSelection,
  createReviewCommentsExtension,
  formatSelectionLines,
  type ReviewCommentCallbacks,
} from "./inline-comments";
import { loadLanguageForPath } from "./language";
import { createCodeTheme, useResolvedCodeTheme } from "./theme";

export interface CodeViewerProps {
  /** File path or name used for lazy syntax language detection. */
  path?: string;
  /** Read-only source text to render. */
  text: string;
  /** Whether long lines wrap instead of scrolling horizontally. */
  lineWrapping?: boolean;
  /** Optional extra CSS class name. */
  className?: string;
  /** Existing inline comments for this file to highlight in the gutter. */
  comments?: readonly CodeLineCommentSummary[];
  /** Called when the user clicks a line number or confirms a selection comment. */
  onRequestComment?: (selection: CodeLineSelection) => void;
  /** Called when the user clicks an existing comment marker in the gutter. */
  onSelectComment?: (comment: CodeLineCommentSummary) => void;
}

/** Read-only CodeMirror 6 viewer with lazy language loading, token-synced theme, and optional inline comments. */
const EMPTY_COMMENTS: readonly CodeLineCommentSummary[] = [];

export function CodeViewer({
  path,
  text,
  lineWrapping = false,
  className,
  comments,
  onRequestComment,
  onSelectComment,
}: CodeViewerProps) {
  const tr = useT();
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const compartmentsRef = useRef({
    language: new Compartment(),
    theme: new Compartment(),
    wrap: new Compartment(),
    review: new Compartment(),
  });
  const theme = useResolvedCodeTheme();
  const [selection, setSelection] = useState<CodeLineSelection | null>(null);
  const lastClickedLineRef = useRef<number | null>(null);
  const callbacksRef = useRef<ReviewCommentCallbacks>({
    onRequestComment,
    onSelectComment,
    onSelectionChange: setSelection,
  });
  callbacksRef.current = {
    onRequestComment,
    onSelectComment,
    onSelectionChange: setSelection,
  };
  const initialRef = useRef({
    text,
    theme,
    lineWrapping,
    comments: comments ?? EMPTY_COMMENTS,
    commentable: Boolean(onRequestComment),
  });
  const isCommentable = Boolean(onRequestComment);
  const hasReviewExtRef = useRef(false);
  const skipInitialSyncRef = useRef(false);
  const commentsRef = useRef(comments);
  commentsRef.current = comments;
  const trRef = useRef(tr);
  trRef.current = tr;

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;
    const {
      language,
      theme: themeComp,
      wrap,
      review,
    } = compartmentsRef.current;
    const init = initialRef.current;

    const state = EditorState.create({
      doc: init.text,
      extensions: [
        lineNumbers(),
        highlightSpecialChars(),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        themeComp.of(createCodeTheme(init.theme)),
        wrap.of(init.lineWrapping ? EditorView.lineWrapping : []),
        language.of([]),
        review.of([]),
      ],
    });

    const view = new EditorView({ state, parent });
    viewRef.current = view;

    const initialReviewExt = createReviewCommentsExtension({
      side: "file",
      comments: init.comments,
      doc: view.state.doc,
      commentable: init.commentable,
      callbacksRef,
      lastClickedLineRef,
    });
    if (initialReviewExt.length > 0) {
      hasReviewExtRef.current = true;
      skipInitialSyncRef.current = true;
      view.dispatch({ effects: review.reconfigure(initialReviewExt) });
    } else {
      hasReviewExtRef.current = false;
      skipInitialSyncRef.current = false;
    }

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== text) {
      lastClickedLineRef.current = null;
      setSelection(null);
      view.dispatch({
        changes: { from: 0, to: current.length, insert: text },
      });
      if (hasReviewExtRef.current) {
        const ext = createReviewCommentsExtension({
          side: "file",
          comments: commentsRef.current ?? [],
          doc: view.state.doc,
          commentable: Boolean(callbacksRef.current.onRequestComment),
          callbacksRef,
          lastClickedLineRef,
          translate: trRef.current,
        });
        view.dispatch({
          effects: compartmentsRef.current.review.reconfigure(ext),
        });
      }
    }
  }, [text]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: compartmentsRef.current.theme.reconfigure(
        createCodeTheme(theme),
      ),
    });
  }, [theme]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: compartmentsRef.current.wrap.reconfigure(
        lineWrapping ? EditorView.lineWrapping : [],
      ),
    });
  }, [lineWrapping]);

  useEffect(() => {
    let cancelled = false;
    const view = viewRef.current;
    if (!view) return;

    void loadLanguageForPath(path).then((ext) => {
      if (cancelled || !viewRef.current) return;
      viewRef.current.dispatch({
        effects: compartmentsRef.current.language.reconfigure(ext ?? []),
      });
    });

    return () => {
      cancelled = true;
    };
  }, [path]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (skipInitialSyncRef.current) {
      skipInitialSyncRef.current = false;
      return;
    }
    if (!isCommentable && (!comments || comments.length === 0)) {
      if (!hasReviewExtRef.current) return;
      hasReviewExtRef.current = false;
      view.dispatch({
        effects: compartmentsRef.current.review.reconfigure([]),
      });
      return;
    }
    hasReviewExtRef.current = true;
    const ext = createReviewCommentsExtension({
      side: "file",
      comments: comments ?? [],
      doc: view.state.doc,
      commentable: isCommentable,
      callbacksRef,
      lastClickedLineRef,
      translate: tr,
    });
    view.dispatch({
      effects: compartmentsRef.current.review.reconfigure(ext),
    });
  }, [comments, isCommentable, tr]);

  return (
    <div
      ref={containerRef}
      className={clsx("code-viewer", className)}
      data-theme={theme}
      data-path={path}
      data-commentable={isCommentable ? "true" : undefined}
    >
      {isCommentable && selection && (
        <div className="code-selection-comment-bar">
          <button
            type="button"
            className="code-selection-comment-btn"
            onClick={() => {
              onRequestComment?.(selection);
              setSelection(null);
            }}
          >
            <MessageSquarePlus size={12} aria-hidden="true" />
            <span>
              {tr("changes.commentSelectionAction", {
                range: formatSelectionLines(
                  selection.startLine,
                  selection.endLine,
                ),
              })}
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
