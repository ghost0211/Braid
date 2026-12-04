import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useEffect, useState } from "react";

export type ResolvedCodeTheme = "dark" | "light";

export function readDocumentTheme(): ResolvedCodeTheme {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

/** Subscribes to the resolved `data-theme` attribute on `document.documentElement`. */
export function useResolvedCodeTheme(): ResolvedCodeTheme {
  const [theme, setTheme] = useState<ResolvedCodeTheme>(readDocumentTheme);

  useEffect(() => {
    setTheme(readDocumentTheme());
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      setTheme(readDocumentTheme());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  return theme;
}

const braidHighlightStyle = HighlightStyle.define([
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment],
    color: "var(--text-tertiary)",
    fontStyle: "italic",
  },
  {
    tag: [
      tags.keyword,
      tags.operatorKeyword,
      tags.modifier,
      tags.controlKeyword,
      tags.definitionKeyword,
    ],
    color: "var(--p-acp)",
  },
  {
    tag: [tags.string, tags.special(tags.string), tags.inserted],
    color: "var(--status-done)",
  },
  {
    tag: [
      tags.number,
      tags.bool,
      tags.null,
      tags.atom,
      tags.constant(tags.name),
    ],
    color: "var(--status-approval)",
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.macroName,
    ],
    color: "var(--p-agy)",
  },
  {
    tag: [
      tags.typeName,
      tags.className,
      tags.namespace,
      tags.definition(tags.typeName),
    ],
    color: "var(--p-codex)",
  },
  {
    tag: [tags.propertyName, tags.attributeName, tags.tagName],
    color: "var(--p-claude)",
  },
  {
    tag: [tags.operator, tags.punctuation, tags.separator, tags.bracket],
    color: "var(--text-secondary)",
  },
  {
    tag: [tags.heading, tags.strong],
    color: "var(--text-primary)",
    fontWeight: "600",
  },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.link, color: "var(--accent)", textDecoration: "underline" },
  { tag: [tags.deleted, tags.invalid], color: "var(--status-error)" },
]);

/** Builds a CodeMirror theme extension bound to `styles/tokens.css` variables. */
export function createCodeTheme(theme: ResolvedCodeTheme): Extension {
  const isDark = theme === "dark";
  return [
    EditorView.theme(
      {
        "&": {
          backgroundColor: "var(--bg-code)",
          color: "var(--text-code)",
          fontFamily: "var(--font-mono)",
          fontSize: "12px",
          lineHeight: "1.45",
        },
        ".cm-scroller": {
          fontFamily: "var(--font-mono)",
          lineHeight: "1.45",
          overflow: "auto",
        },
        ".cm-content": {
          paddingBlock: "6px",
          caretColor: "transparent",
        },
        ".cm-line": {
          paddingInline: "10px",
        },
        ".cm-gutters": {
          backgroundColor: "var(--bg-code)",
          color: "var(--text-tertiary)",
          borderRight: "1px solid var(--border)",
          userSelect: "none",
        },
        ".cm-lineNumbers .cm-gutterElement": {
          minWidth: "36px",
          paddingInline: "8px 6px",
          fontSize: "11px",
        },
        ".cm-activeLine": {
          backgroundColor: "transparent",
        },
        ".cm-activeLineGutter": {
          backgroundColor: "transparent",
        },
        ".cm-selectionBackground, ::selection": {
          backgroundColor: "var(--bg-selected) !important",
        },
        "&.cm-focused": {
          outline: "none",
        },
        /* Diff & Merge styles driven by design tokens */
        ".cm-changeGutter": {
          width: "3px",
          paddingLeft: "0",
        },
        ".cm-deletedChunk": {
          backgroundColor: "var(--diff-del-bg)",
          paddingLeft: "0",
        },
        ".cm-deletedChunk .cm-deletedLine": {
          backgroundColor: "var(--diff-del-bg)",
        },
        ".cm-deletedChunk .cm-deletedText": {
          background:
            "color-mix(in srgb, var(--status-error) 28%, transparent)",
          textDecoration: "none",
        },
        ".cm-changedLine": {
          backgroundColor: "var(--diff-add-bg)",
        },
        ".cm-changedText": {
          background: "color-mix(in srgb, var(--status-done) 28%, transparent)",
        },
        ".cm-deletedLineGutter": {
          backgroundColor: "var(--status-error)",
        },
        ".cm-changedLineGutter": {
          backgroundColor: "var(--status-done)",
        },
        "&.cm-merge-a .cm-changedLine": {
          backgroundColor: "var(--diff-del-bg)",
        },
        "&.cm-merge-a .cm-changedText": {
          background:
            "color-mix(in srgb, var(--status-error) 28%, transparent)",
        },
        "&.cm-merge-a .cm-changedLineGutter": {
          backgroundColor: "var(--status-error)",
        },
        "&.cm-merge-b .cm-changedLine": {
          backgroundColor: "var(--diff-add-bg)",
        },
        "&.cm-merge-b .cm-changedText": {
          background: "color-mix(in srgb, var(--status-done) 28%, transparent)",
        },
        "&.cm-merge-b .cm-changedLineGutter": {
          backgroundColor: "var(--status-done)",
        },
        ".cm-collapsedLines": {
          padding: "3px 10px",
          fontSize: "11px",
          color: "var(--text-secondary)",
          background: "var(--bg-elevated)",
          borderTop: "1px solid var(--border)",
          borderBottom: "1px solid var(--border)",
        },
        ".cm-collapsedLines:hover": {
          background: "var(--bg-hover)",
          color: "var(--text-primary)",
        },
      },
      { dark: isDark },
    ),
    syntaxHighlighting(braidHighlightStyle),
  ];
}
