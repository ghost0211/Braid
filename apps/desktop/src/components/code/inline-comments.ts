import { getChunks, getOriginalDoc } from "@codemirror/merge";
import { type Extension, RangeSetBuilder, type Text } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  gutter,
  ViewPlugin,
} from "@codemirror/view";
import { t } from "../../i18n";

export type CodeCommentSide = "old" | "new" | "file";

export interface CodeLineSelection {
  startLine: number;
  endLine: number;
  side: CodeCommentSide;
  snippet: string;
}

export interface CodeLineCommentSummary {
  id: string;
  startLine: number;
  endLine: number;
  side: CodeCommentSide;
  body: string;
}

export interface ReviewCommentCallbacks {
  onRequestComment?: (selection: CodeLineSelection) => void;
  onSelectComment?: (comment: CodeLineCommentSummary) => void;
  onSelectionChange?: (selection: CodeLineSelection | null) => void;
}

const MAX_SNIPPET_LINES = 20;
const MAX_HIGHLIGHT_SPAN = 200;

/** Extracts up to `maxLines` from a CodeMirror Text document for lines `startLine..endLine` (1-based). */
export function extractSnippetFromDoc(
  doc: Text,
  startLine: number,
  endLine: number,
  maxLines = MAX_SNIPPET_LINES,
): string {
  if (doc.lines === 0) return "";
  const safeStart = Math.max(1, Math.min(startLine, doc.lines));
  const safeEnd = Math.max(safeStart, Math.min(endLine, doc.lines));
  const totalLines = safeEnd - safeStart + 1;
  if (totalLines <= maxLines) {
    return doc.sliceString(doc.line(safeStart).from, doc.line(safeEnd).to);
  }
  const keptEnd = safeStart + maxLines - 1;
  const head = doc.sliceString(doc.line(safeStart).from, doc.line(keptEnd).to);
  return `${head}\n... (+${totalLines - maxLines} lines)`;
}

/** Formats a line selection badge like `L42` or `L42-L48`. */
export function formatSelectionLines(
  startLine: number,
  endLine: number,
): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
}

class ReviewTriggerMarker extends GutterMarker {
  constructor(
    readonly lineNumber: number,
    readonly count: number,
    readonly side: CodeCommentSide,
    readonly ariaLabel: string,
  ) {
    super();
    this.elementClass = count > 0 ? "cm-review-gutter-has-comment" : "";
  }

  override eq(other: ReviewTriggerMarker): boolean {
    return (
      this.lineNumber === other.lineNumber &&
      this.count === other.count &&
      this.side === other.side &&
      this.ariaLabel === other.ariaLabel
    );
  }

  override toDOM(): HTMLElement {
    const button = document.createElement("button");
    button.type = "button";
    button.tabIndex = -1;
    button.className = "cm-review-trigger";
    button.dataset.line = String(this.lineNumber);
    button.dataset.side = this.side;
    if (this.count > 0) {
      button.dataset.count = String(this.count);
      button.textContent = String(this.count);
    } else {
      button.textContent = "+";
    }
    button.setAttribute("aria-label", this.ariaLabel);
    button.title = this.ariaLabel;
    return button;
  }
}

function buildCommentLineDeco(
  doc: Text,
  comments: readonly CodeLineCommentSummary[],
): DecorationSet {
  if (comments.length === 0 || doc.lines === 0) return Decoration.none;
  const lineNumbers = new Set<number>();
  for (const comment of comments) {
    const start = Math.max(1, Math.min(comment.startLine, doc.lines));
    const end = Math.min(
      doc.lines,
      Math.max(start, Math.min(comment.endLine, start + MAX_HIGHLIGHT_SPAN)),
    );
    for (let ln = start; ln <= end; ln += 1) {
      lineNumbers.add(ln);
    }
  }
  const sorted = [...lineNumbers].sort((a, b) => a - b);
  const builder = new RangeSetBuilder<Decoration>();
  const lineDeco = Decoration.line({ class: "cm-review-commented-line" });
  for (const ln of sorted) {
    const from = doc.line(ln).from;
    builder.add(from, from, lineDeco);
  }
  return builder.finish();
}

function resolveLineNumberFromGutterElement(
  view: EditorView,
  gutterElement: HTMLElement,
): number | null {
  if (gutterElement.style.visibility === "hidden") return null;
  const rect = gutterElement.getBoundingClientRect();
  if (rect.height > 0) {
    const block = view.lineBlockAtHeight(
      (rect.top + rect.bottom) / 2 - view.documentTop,
    );
    return view.state.doc.lineAt(block.from).number;
  }
  const parsed = Number.parseInt(gutterElement.textContent?.trim() ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > view.state.doc.lines) {
    return null;
  }
  return parsed;
}

function resolveDeletedChunkSelection(
  view: EditorView,
  deletedLineEl: HTMLElement,
): CodeLineSelection | null {
  const chunkEl = deletedLineEl.closest(".cm-deletedChunk");
  if (!chunkEl) return null;
  const mergeInfo = getChunks(view.state);
  if (!mergeInfo || mergeInfo.chunks.length === 0) return null;
  const origDoc = getOriginalDoc(view.state);

  const deletedLines = Array.from(chunkEl.querySelectorAll(".cm-deletedLine"));
  const lineIndex = deletedLines.indexOf(deletedLineEl);
  if (lineIndex < 0) return null;

  let posInB = 0;
  try {
    posInB = view.posAtDOM(chunkEl);
  } catch {
    return null;
  }

  let matchedChunk = mergeInfo.chunks.find(
    (chunk) => chunk.fromB === posInB || chunk.endB === posInB,
  );
  if (!matchedChunk) {
    let bestDist = Number.POSITIVE_INFINITY;
    for (const chunk of mergeInfo.chunks) {
      const dist = Math.abs(chunk.fromB - posInB);
      if (dist < bestDist) {
        bestDist = dist;
        matchedChunk = chunk;
      }
    }
  }
  if (!matchedChunk || matchedChunk.fromA >= matchedChunk.toA) return null;

  const baseLine = origDoc.lineAt(matchedChunk.fromA).number;
  const targetLine = Math.min(origDoc.lines, baseLine + lineIndex);
  const snippet = extractSnippetFromDoc(origDoc, targetLine, targetLine);
  return {
    startLine: targetLine,
    endLine: targetLine,
    side: "old",
    snippet,
  };
}

/**
 * Builds CodeMirror 6 extensions for clickable line-number commenting,
 * viewport-scoped `+`/badge review gutter, line highlights, and text-selection tracking.
 * Returns `[]` when neither commenting nor existing comment markers are active.
 */
export function createReviewCommentsExtension(options: {
  side: CodeCommentSide;
  comments: readonly CodeLineCommentSummary[];
  doc: Text;
  commentable: boolean;
  allowDeletedChunkClick?: boolean;
  callbacksRef: { current: ReviewCommentCallbacks };
  lastClickedLineRef: { current: number | null };
  translate?: typeof t;
}): Extension[] {
  const {
    side,
    comments,
    doc,
    commentable,
    allowDeletedChunkClick = false,
    callbacksRef,
    lastClickedLineRef,
    translate = t,
  } = options;

  if (!commentable && comments.length === 0) return [];

  const byStartLine = new Map<number, CodeLineCommentSummary[]>();
  for (const comment of comments) {
    const existing = byStartLine.get(comment.startLine);
    if (existing) existing.push(comment);
    else byStartLine.set(comment.startLine, [comment]);
  }

  const extensions: Extension[] = [];
  const lineDecos = buildCommentLineDeco(doc, comments);
  if (lineDecos !== Decoration.none) {
    extensions.push(EditorView.decorations.of(lineDecos));
  }

  if (commentable) {
    extensions.push(
      gutter({
        class: "cm-review-gutter",
        renderEmptyElements: false,
        lineMarker(view, line) {
          const lineNo = view.state.doc.lineAt(line.from).number;
          const lineComments = byStartLine.get(lineNo);
          const count = lineComments?.length ?? 0;
          const ariaLabel =
            count > 0
              ? translate("changes.commentLineWithCountAria", {
                  line: lineNo,
                  count,
                })
              : translate("changes.commentLineAria", { line: lineNo });
          return new ReviewTriggerMarker(lineNo, count, side, ariaLabel);
        },
      }),
      ViewPlugin.define((view) => {
        const handleClick = (event: MouseEvent) => {
          const target = event.target;
          if (!(target instanceof HTMLElement)) return;

          const triggerBtn = target.closest<HTMLElement>(".cm-review-trigger");
          if (triggerBtn) {
            const lineNo = Number.parseInt(triggerBtn.dataset.line ?? "", 10);
            if (!Number.isFinite(lineNo) || lineNo < 1) return;
            const lineComments = byStartLine.get(lineNo);
            if (
              lineComments?.length &&
              callbacksRef.current.onSelectComment &&
              !event.shiftKey
            ) {
              event.preventDefault();
              callbacksRef.current.onSelectComment(lineComments[0]);
              return;
            }
            event.preventDefault();
            const snippet = extractSnippetFromDoc(
              view.state.doc,
              lineNo,
              lineNo,
            );
            lastClickedLineRef.current = lineNo;
            callbacksRef.current.onRequestComment?.({
              startLine: lineNo,
              endLine: lineNo,
              side,
              snippet,
            });
            return;
          }

          const lineNumberEl = target.closest<HTMLElement>(
            ".cm-lineNumbers .cm-gutterElement",
          );
          if (lineNumberEl) {
            const lineNo = resolveLineNumberFromGutterElement(
              view,
              lineNumberEl,
            );
            if (!lineNo) return;
            event.preventDefault();
            const anchor = event.shiftKey ? lastClickedLineRef.current : null;
            const startLine = anchor ? Math.min(anchor, lineNo) : lineNo;
            const endLine = anchor ? Math.max(anchor, lineNo) : lineNo;
            lastClickedLineRef.current = lineNo;
            const snippet = extractSnippetFromDoc(
              view.state.doc,
              startLine,
              endLine,
            );
            callbacksRef.current.onRequestComment?.({
              startLine,
              endLine,
              side,
              snippet,
            });
            return;
          }

          if (allowDeletedChunkClick) {
            const deletedLine = target.closest<HTMLElement>(
              ".cm-deletedChunk .cm-deletedLine",
            );
            if (deletedLine) {
              const domSel = window.getSelection()?.toString() ?? "";
              if (domSel.length > 0 || !view.state.selection.main.empty) {
                return;
              }
              const selection = resolveDeletedChunkSelection(view, deletedLine);
              if (selection) {
                event.preventDefault();
                callbacksRef.current.onRequestComment?.(selection);
              }
            }
          }
        };

        view.dom.addEventListener("click", handleClick);
        return {
          destroy() {
            view.dom.removeEventListener("click", handleClick);
          },
        };
      }),
      EditorView.updateListener.of((update) => {
        if (!update.selectionSet && !update.docChanged) return;
        const onSel = callbacksRef.current.onSelectionChange;
        if (!onSel) return;
        const { from, to } = update.state.selection.main;
        if (from === to) {
          onSel(null);
          return;
        }
        const currentDoc = update.state.doc;
        const startLine = currentDoc.lineAt(from).number;
        const endPos =
          to > from && currentDoc.lineAt(to).from === to ? to - 1 : to;
        const endLine = Math.max(startLine, currentDoc.lineAt(endPos).number);
        const snippet = extractSnippetFromDoc(currentDoc, startLine, endLine);
        onSel({ startLine, endLine, side, snippet });
      }),
    );
  }

  return extensions;
}
