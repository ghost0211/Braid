import { lazy, Suspense } from "react";
import type { MarkdownProps } from "./Markdown";
import "./markdown.css";

const MarkdownRenderer = lazy(() =>
  import("./Markdown").then((module) => ({ default: module.Markdown })),
);

/** Keep transcript text visible while the Markdown renderer loads. */
export function Markdown(props: MarkdownProps) {
  return (
    <Suspense
      fallback={
        <div className="markdown" style={{ whiteSpace: "pre-wrap" }}>
          {props.children}
        </div>
      }
    >
      <MarkdownRenderer {...props} />
    </Suspense>
  );
}
