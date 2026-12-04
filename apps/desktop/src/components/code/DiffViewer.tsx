import { MergeView, unifiedMergeView } from "@codemirror/merge";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  EditorView,
  highlightSpecialChars,
  lineNumbers,
} from "@codemirror/view";
import clsx from "clsx";
import { useEffect, useMemo, useRef } from "react";
import "./code.css";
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
}

const DEFAULT_COLLAPSE = { margin: 3, minSize: 4 };

/** CodeMirror 6 diff viewer supporting unified and split modes with collapsed context. */
export function DiffViewer({
  old: oldText,
  new: newText,
  mode = "unified",
  path,
  collapseUnchanged = true,
  className,
}: DiffViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const theme = useResolvedCodeTheme();
  const themeRef = useRef(theme);
  themeRef.current = theme;

  const viewsRef = useRef<EditorView[]>([]);
  const compartmentsRef = useRef({
    language: new Compartment(),
    theme: new Compartment(),
  });

  const collapseConfig = useMemo(() => {
    if (collapseUnchanged === false) return undefined;
    if (collapseUnchanged === true) return DEFAULT_COLLAPSE;
    return collapseUnchanged;
  }, [collapseUnchanged]);

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;

    const { language, theme: themeComp } = compartmentsRef.current;
    const baseExtensions = (): Extension[] => [
      lineNumbers(),
      highlightSpecialChars(),
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      themeComp.of(createCodeTheme(themeRef.current)),
      language.of([]),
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
  }, [oldText, newText, mode, path, collapseConfig]);

  useEffect(() => {
    const ext = createCodeTheme(theme);
    for (const view of viewsRef.current) {
      view.dispatch({
        effects: compartmentsRef.current.theme.reconfigure(ext),
      });
    }
  }, [theme]);

  return (
    <div
      ref={containerRef}
      className={clsx("diff-viewer", className)}
      data-mode={mode}
      data-theme={theme}
      data-path={path}
    />
  );
}
