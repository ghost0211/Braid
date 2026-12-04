import { Compartment, EditorState } from "@codemirror/state";
import {
  EditorView,
  highlightSpecialChars,
  lineNumbers,
} from "@codemirror/view";
import clsx from "clsx";
import { useEffect, useRef } from "react";
import "./code.css";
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
}

/** Read-only CodeMirror 6 viewer with lazy language loading and token-synced theme. */
export function CodeViewer({
  path,
  text,
  lineWrapping = false,
  className,
}: CodeViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const compartmentsRef = useRef({
    language: new Compartment(),
    theme: new Compartment(),
    wrap: new Compartment(),
  });
  const theme = useResolvedCodeTheme();
  const initialRef = useRef({ text, theme, lineWrapping });

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;
    const { language, theme: themeComp, wrap } = compartmentsRef.current;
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
      ],
    });

    const view = new EditorView({ state, parent });
    viewRef.current = view;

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
      view.dispatch({
        changes: { from: 0, to: current.length, insert: text },
      });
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

  return (
    <div
      ref={containerRef}
      className={clsx("code-viewer", className)}
      data-theme={theme}
      data-path={path}
    />
  );
}
