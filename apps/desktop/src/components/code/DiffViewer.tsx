import { MergeView, unifiedMergeView } from "@codemirror/merge";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  EditorView,
  highlightSpecialChars,
  lineNumbers,
} from "@codemirror/view";
import clsx from "clsx";
import { MessageSquarePlus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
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

export type DiffMode = "unified" | "split";

export interface DiffViewerProps {
  /** Original (before) document text. */
  old: string;
  /** Modified (after) document text. */
  new: string;
  /** Unified inline diff or side-by-side split diff. */
  mode?: DiffMode;
  /** Optional file path for lazy syntax language detection. */
  path?: string;
  /** Collapse unchanged regions around hunks (defaults to 3 lines of context). */
  collapseUnchanged?: boolean | { margin?: number; minSize?: number };
  /** Optional extra CSS class name. */
  className?: string;
  /** Existing inline comments for this file to highlight in the gutter. */
  comments?: readonly CodeLineCommentSummary[];
  /** Called when the user clicks a line number or confirms a selection comment. */
  onRequestComment?: (selection: CodeLineSelection) => void;
  /** Called when the user clicks an existing comment marker in the gutter. */
  onSelectComment?: (comment: CodeLineCommentSummary) => void;
}

const DEFAULT_COLLAPSE = { margin: 3, minSize: 4 };
const EMPTY_COMMENTS: readonly CodeLineCommentSummary[] = [];

/** CodeMirror 6 diff viewer supporting unified and split modes with collapsed context and optional inline comments. */
export function DiffViewer({
  old: oldText,
  new: newText,
  mode = "unified",
  path,
  collapseUnchanged = true,
  className,
  comments,
  onRequestComment,
  onSelectComment,
}: DiffViewerProps) {
  const tr = useT();
  const trRef = useRef(tr);
  trRef.current = tr;
  const containerRef = useRef<HTMLDivElement>(null);
  const theme = useResolvedCodeTheme();
  const themeRef = useRef(theme);
  themeRef.current = theme;

  const viewsRef = useRef<EditorView[]>([]);
  const compartmentsRef = useRef({
    language: new Compartment(),
    theme: new Compartment(),
    review: new Compartment(),
  });
  const [selection, setSelection] = useState<CodeLineSelection | null>(null);
  const lastClickedOldLineRef = useRef<number | null>(null);
  const lastClickedNewLineRef = useRef<number | null>(null);

  const isCommentable = Boolean(onRequestComment);
  const hasReviewExtRef = useRef(false);
  const skipInitialSyncRef = useRef(false);
  const commentsRef = useRef(comments ?? EMPTY_COMMENTS);
  commentsRef.current = comments ?? EMPTY_COMMENTS;
  const commentableRef = useRef(isCommentable);
  commentableRef.current = isCommentable;

  const callbacksOldRef = useRef<ReviewCommentCallbacks>({});
  const callbacksNewRef = useRef<ReviewCommentCallbacks>({});
  callbacksOldRef.current = {
    onRequestComment,
    onSelectComment,
    onSelectionChange: (sel) => setSelection(sel),
  };
  callbacksNewRef.current = {
    onRequestComment,
    onSelectComment,
    onSelectionChange: (sel) => setSelection(sel),
  };

  const collapseConfig = useMemo(() => {
    if (collapseUnchanged === false) return undefined;
    if (collapseUnchanged === true) return DEFAULT_COLLAPSE;
    return collapseUnchanged;
  }, [collapseUnchanged]);

  const applyReviewExtensions = useMemo(
    () => (activeMode: DiffMode, views: EditorView[]) => {
      const { review } = compartmentsRef.current;
      const list = commentsRef.current;
      const enabled = commentableRef.current;
      const translate = trRef.current;

      if (activeMode === "split" && views.length >= 2) {
        const [viewA, viewB] = views;
        const oldComments = list.filter((c) => c.side === "old");
        const newComments = list.filter((c) => c.side !== "old");
        viewA.dispatch({
          effects: review.reconfigure(
            createReviewCommentsExtension({
              side: "old",
              comments: oldComments,
              doc: viewA.state.doc,
              commentable: enabled,
              callbacksRef: callbacksOldRef,
              lastClickedLineRef: lastClickedOldLineRef,
              translate,
            }),
          ),
        });
        viewB.dispatch({
          effects: review.reconfigure(
            createReviewCommentsExtension({
              side: "new",
              comments: newComments,
              doc: viewB.state.doc,
              commentable: enabled,
              callbacksRef: callbacksNewRef,
              lastClickedLineRef: lastClickedNewLineRef,
              translate,
            }),
          ),
        });
      } else if (views[0]) {
        const view = views[0];
        const newComments = list.filter((c) => c.side !== "old");
        view.dispatch({
          effects: review.reconfigure(
            createReviewCommentsExtension({
              side: "new",
              comments: newComments,
              doc: view.state.doc,
              commentable: enabled,
              allowDeletedChunkClick: true,
              callbacksRef: callbacksNewRef,
              lastClickedLineRef: lastClickedNewLineRef,
              translate,
            }),
          ),
        });
      }
    },
    [],
  );

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;

    setSelection(null);
    lastClickedOldLineRef.current = null;
    lastClickedNewLineRef.current = null;

    const { language, theme: themeComp, review } = compartmentsRef.current;
    const baseExtensions = (): Extension[] => [
      lineNumbers(),
      highlightSpecialChars(),
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      themeComp.of(createCodeTheme(themeRef.current)),
      language.of([]),
      review.of([]),
    ];

    let cleanup: () => void;

    if (mode === "split") {
      const mergeView = new MergeView({
        a: { doc: oldText, extensions: baseExtensions() },
        b: { doc: newText, extensions: baseExtensions() },
        parent,
        gutter: true,
        highlightChanges: true,
        collapseUnchanged: collapseConfig,
        diffConfig: { scanLimit: 500, timeout: 150 },
      });
      viewsRef.current = [mergeView.a, mergeView.b];
      cleanup = () => {
        mergeView.destroy();
        viewsRef.current = [];
      };
    } else {
      const view = new EditorView({
        state: EditorState.create({
          doc: newText,
          extensions: [
            ...baseExtensions(),
            unifiedMergeView({
              original: oldText,
              mergeControls: false,
              highlightChanges: true,
              gutter: true,
              collapseUnchanged: collapseConfig,
              diffConfig: { scanLimit: 500, timeout: 150 },
            }),
          ],
        }),
        parent,
      });
      viewsRef.current = [view];
      cleanup = () => {
        view.destroy();
        viewsRef.current = [];
      };
    }

    if (commentableRef.current || commentsRef.current.length > 0) {
      hasReviewExtRef.current = true;
      skipInitialSyncRef.current = true;
      applyReviewExtensions(mode, viewsRef.current);
    } else {
      hasReviewExtRef.current = false;
      skipInitialSyncRef.current = false;
    }

    let cancelled = false;
    void loadLanguageForPath(path).then((ext) => {
      if (cancelled || !ext) return;
      for (const view of viewsRef.current) {
        view.dispatch({
          effects: language.reconfigure(ext),
        });
      }
    });

    return () => {
      cancelled = true;
      cleanup();
    };
  }, [oldText, newText, mode, path, collapseConfig, applyReviewExtensions]);

  useEffect(() => {
    const ext = createCodeTheme(theme);
    for (const view of viewsRef.current) {
      view.dispatch({
        effects: compartmentsRef.current.theme.reconfigure(ext),
      });
    }
  }, [theme]);

  useEffect(() => {
    void tr;
    if (viewsRef.current.length === 0) return;
    if (skipInitialSyncRef.current) {
      skipInitialSyncRef.current = false;
      return;
    }
    if (!isCommentable && (!comments || comments.length === 0)) {
      if (!hasReviewExtRef.current) return;
      hasReviewExtRef.current = false;
      for (const view of viewsRef.current) {
        view.dispatch({
          effects: compartmentsRef.current.review.reconfigure([]),
        });
      }
      return;
    }
    hasReviewExtRef.current = true;
    applyReviewExtensions(mode, viewsRef.current);
  }, [mode, comments, isCommentable, tr, applyReviewExtensions]);

  return (
    <div
      ref={containerRef}
      className={clsx("diff-viewer", className)}
      data-mode={mode}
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
              {selection.side === "old"
                ? `${tr("changes.commentSideOld")} · `
                : ""}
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
