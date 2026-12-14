import type { FileDiffSummary } from "@braid/protocol-ts";
import {
  ChevronRight,
  Folder,
  FolderOpen,
  MessageSquare,
  RotateCcw,
} from "lucide-react";
import { useEffect, useRef } from "react";
import { IconButton } from "../../../components/ui";
import { useT } from "../../../i18n";
import type { ReviewDirNode, ReviewFileNode, ReviewTreeNode } from "./fileTree";
import { formatChangeKind, normalizePath } from "./utils";

export interface ReviewFileTreeProps {
  nodes: readonly ReviewTreeNode[];
  collapsedDirs: ReadonlySet<string>;
  selectedPath: string | null;
  revertDisabled: boolean;
  revertDisabledReason: string | null;
  commentCounts?: ReadonlyMap<string, number>;
  onToggleDir: (dirId: string) => void;
  onSelectFile: (path: string) => void;
  onRequestRevert: (summary: FileDiffSummary) => void;
}

function DirBranch({
  node,
  collapsedDirs,
  selectedPath,
  revertDisabled,
  revertDisabledReason,
  commentCounts,
  onToggleDir,
  onSelectFile,
  onRequestRevert,
}: {
  node: ReviewDirNode;
  collapsedDirs: ReadonlySet<string>;
  selectedPath: string | null;
  revertDisabled: boolean;
  revertDisabledReason: string | null;
  commentCounts?: ReadonlyMap<string, number>;
  onToggleDir: (dirId: string) => void;
  onSelectFile: (path: string) => void;
  onRequestRevert: (summary: FileDiffSummary) => void;
}) {
  const expanded = !collapsedDirs.has(node.id);
  const indent = 10 + node.depth * 14;

  return (
    <li>
      <button
        type="button"
        className="review-tree-dir-btn"
        style={{ paddingLeft: `${indent}px` }}
        aria-expanded={expanded}
        title={node.id}
        onClick={() => onToggleDir(node.id)}
      >
        <ChevronRight
          size={12}
          className="review-tree-chevron"
          aria-hidden="true"
        />
        {expanded ? (
          <FolderOpen
            size={13}
            className="review-tree-dir-icon"
            aria-hidden="true"
          />
        ) : (
          <Folder
            size={13}
            className="review-tree-dir-icon"
            aria-hidden="true"
          />
        )}
        <span className="review-tree-dir-name">{node.name}</span>
        <span className="review-tree-dir-count">{node.fileCount}</span>
      </button>
      {expanded && (
        <ul className="review-tree-group">
          {node.children.map((child) =>
            child.kind === "dir" ? (
              <DirBranch
                key={`dir:${child.id}`}
                node={child}
                collapsedDirs={collapsedDirs}
                selectedPath={selectedPath}
                revertDisabled={revertDisabled}
                revertDisabledReason={revertDisabledReason}
                commentCounts={commentCounts}
                onToggleDir={onToggleDir}
                onSelectFile={onSelectFile}
                onRequestRevert={onRequestRevert}
              />
            ) : (
              <FileLeaf
                key={`file:${child.id}`}
                node={child}
                selected={
                  selectedPath !== null &&
                  normalizePath(selectedPath) === child.id
                }
                commentCount={commentCounts?.get(child.id) ?? 0}
                revertDisabled={revertDisabled}
                revertDisabledReason={revertDisabledReason}
                onSelectFile={onSelectFile}
                onRequestRevert={onRequestRevert}
              />
            ),
          )}
        </ul>
      )}
    </li>
  );
}

function FileLeaf({
  node,
  selected,
  commentCount,
  revertDisabled,
  revertDisabledReason,
  onSelectFile,
  onRequestRevert,
}: {
  node: ReviewFileNode;
  selected: boolean;
  commentCount: number;
  revertDisabled: boolean;
  revertDisabledReason: string | null;
  onSelectFile: (path: string) => void;
  onRequestRevert: (summary: FileDiffSummary) => void;
}) {
  const t = useT();
  const rowRef = useRef<HTMLLIElement>(null);
  const kind = formatChangeKind(node.summary.change);
  const indent = 10 + node.depth * 14 + (node.depth > 0 ? 14 : 0);
  const pathTitle = kind.from ? `${kind.from} → ${node.path}` : node.path;
  const revertLabel = revertDisabledReason
    ? t("review.revertFileShortDisabled", { reason: revertDisabledReason })
    : t("review.revertFileShort");

  useEffect(() => {
    if (selected && rowRef.current?.scrollIntoView) {
      rowRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [selected]);

  return (
    <li
      ref={rowRef}
      className="review-tree-file-row"
      data-selected={selected}
      style={{ paddingLeft: `${indent}px` }}
    >
      <button
        type="button"
        className="review-tree-file-btn"
        aria-current={selected ? "true" : undefined}
        title={pathTitle}
        onClick={() => onSelectFile(node.path)}
      >
        <span
          className="changes-kind"
          data-kind={kind.letter}
          aria-hidden="true"
        >
          {kind.letter}
        </span>
        <span className="sr-only">{kind.label}</span>
        <span className="review-tree-file-name">{node.name}</span>
        {commentCount > 0 && (
          <span
            className="changes-comment-badge"
            title={t("changes.commentFileCountAria", { count: commentCount })}
          >
            <MessageSquare size={10} aria-hidden="true" />
            <span>{commentCount}</span>
            <span className="sr-only">
              {t("changes.commentFileCountAria", { count: commentCount })}
            </span>
          </span>
        )}
        <span className="changes-file-stats">
          {node.summary.binary ? (
            <span>{t("common.binary")}</span>
          ) : (
            <>
              {node.summary.additions > 0 && (
                <span className="diff-add">+{node.summary.additions}</span>
              )}
              {node.summary.deletions > 0 && (
                <span className="diff-del">−{node.summary.deletions}</span>
              )}
            </>
          )}
        </span>
      </button>
      <div className="review-tree-file-hover">
        <IconButton
          label={revertLabel}
          title={
            revertDisabledReason ??
            t("review.revertPathTooltip", { path: node.path })
          }
          disabled={revertDisabled}
          onClick={(event) => {
            event.stopPropagation();
            onRequestRevert(node.summary);
          }}
        >
          <RotateCcw size={12} aria-hidden="true" />
        </IconButton>
      </div>
    </li>
  );
}

/** Collapsible directory tree for full-screen change review. */
export function ReviewFileTree({
  nodes,
  collapsedDirs,
  selectedPath,
  revertDisabled,
  revertDisabledReason,
  commentCounts,
  onToggleDir,
  onSelectFile,
  onRequestRevert,
}: ReviewFileTreeProps) {
  const t = useT();
  return (
    <ul className="review-tree" aria-label={t("review.fileTreeListAria")}>
      {nodes.map((node) =>
        node.kind === "dir" ? (
          <DirBranch
            key={`dir:${node.id}`}
            node={node}
            collapsedDirs={collapsedDirs}
            selectedPath={selectedPath}
            revertDisabled={revertDisabled}
            revertDisabledReason={revertDisabledReason}
            commentCounts={commentCounts}
            onToggleDir={onToggleDir}
            onSelectFile={onSelectFile}
            onRequestRevert={onRequestRevert}
          />
        ) : (
          <FileLeaf
            key={`file:${node.id}`}
            node={node}
            selected={
              selectedPath !== null && normalizePath(selectedPath) === node.id
            }
            commentCount={commentCounts?.get(node.id) ?? 0}
            revertDisabled={revertDisabled}
            revertDisabledReason={revertDisabledReason}
            onSelectFile={onSelectFile}
            onRequestRevert={onRequestRevert}
          />
        ),
      )}
    </ul>
  );
}
