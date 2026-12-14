import { lazy, Suspense } from "react";
import type { CodeViewerProps } from "./CodeViewer";
import type { DiffViewerProps } from "./DiffViewer";

export type { CodeViewerProps } from "./CodeViewer";
export type { DiffMode, DiffViewerProps } from "./DiffViewer";
export type {
  CodeCommentSide,
  CodeLineCommentSummary,
  CodeLineSelection,
} from "./inline-comments";

const Editor = lazy(() =>
  import("./CodeViewer").then((module) => ({ default: module.CodeViewer })),
);
const Diff = lazy(() =>
  import("./DiffViewer").then((module) => ({ default: module.DiffViewer })),
);

/** Loads the read-only editor independently of the surrounding panel. */
export function CodeViewer(props: CodeViewerProps) {
  return (
    <Suspense fallback={null}>
      <Editor {...props} />
    </Suspense>
  );
}

/** Loads the diff editor while leaving file navigation available. */
export function DiffViewer(props: DiffViewerProps) {
  return (
    <Suspense fallback={null}>
      <Diff {...props} />
    </Suspense>
  );
}
