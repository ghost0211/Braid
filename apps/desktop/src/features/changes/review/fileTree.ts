import type { FileDiffSummary } from "@braid/protocol-ts";
import { normalizePath } from "./utils";

export interface ReviewDirNode {
  kind: "dir";
  /** Full normalized directory path (e.g. "src/auth"). */
  id: string;
  /** Compacted segment name displayed in the tree (e.g. "src/auth"). */
  name: string;
  depth: number;
  fileCount: number;
  additions: number;
  deletions: number;
  children: ReviewTreeNode[];
}

export interface ReviewFileNode {
  kind: "file";
  /** Normalized path key. */
  id: string;
  /** Leaf file name. */
  name: string;
  /** Original path from FileDiffSummary. */
  path: string;
  depth: number;
  summary: FileDiffSummary;
}

export type ReviewTreeNode = ReviewDirNode | ReviewFileNode;

interface MutableDir {
  id: string;
  name: string;
  dirs: Map<string, MutableDir>;
  files: ReviewFileNode[];
}

function compareNames(left: string, right: string): number {
  return left.localeCompare(right, undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

function finalizeDir(dir: MutableDir, depth: number): ReviewDirNode {
  // Compact single-child directory chains (e.g. src -> auth => src/auth) when no files sit in between.
  let current = dir;
  let compactedName = dir.name;
  while (current.files.length === 0 && current.dirs.size === 1) {
    const onlyChild = current.dirs.values().next().value;
    if (!onlyChild) break;
    compactedName = `${compactedName}/${onlyChild.name}`;
    current = onlyChild;
  }

  const childDirs = [...current.dirs.values()]
    .sort((a, b) => compareNames(a.name, b.name))
    .map((child) => finalizeDir(child, depth + 1));

  const childFiles = [...current.files]
    .sort((a, b) => compareNames(a.name, b.name))
    .map((file) => ({ ...file, depth: depth + 1 }));

  const children: ReviewTreeNode[] = [...childDirs, ...childFiles];

  let fileCount = childFiles.length;
  let additions = 0;
  let deletions = 0;
  for (const childDir of childDirs) {
    fileCount += childDir.fileCount;
    additions += childDir.additions;
    deletions += childDir.deletions;
  }
  for (const file of childFiles) {
    additions += file.summary.additions;
    deletions += file.summary.deletions;
  }

  return {
    kind: "dir",
    id: current.id,
    name: compactedName,
    depth,
    fileCount,
    additions,
    deletions,
    children,
  };
}

/** Builds a sorted, directory-compacted collapsible file tree from flat diff summaries. */
export function buildReviewFileTree(
  summaries: readonly FileDiffSummary[],
): ReviewTreeNode[] {
  const root: MutableDir = {
    id: "",
    name: "",
    dirs: new Map(),
    files: [],
  };

  for (const summary of summaries) {
    const normalized = normalizePath(summary.path);
    const segments = normalized.split("/").filter(Boolean);
    if (segments.length === 0) continue;

    const fileName = segments[segments.length - 1] ?? normalized;
    let cursor = root;
    let prefix = "";
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      prefix = prefix ? `${prefix}/${seg}` : seg;
      let next = cursor.dirs.get(seg);
      if (!next) {
        next = {
          id: prefix,
          name: seg,
          dirs: new Map(),
          files: [],
        };
        cursor.dirs.set(seg, next);
      }
      cursor = next;
    }

    cursor.files.push({
      kind: "file",
      id: normalized,
      name: fileName,
      path: summary.path,
      depth: 0,
      summary,
    });
  }

  const topDirs = [...root.dirs.values()]
    .sort((a, b) => compareNames(a.name, b.name))
    .map((dir) => finalizeDir(dir, 0));

  const topFiles = [...root.files]
    .sort((a, b) => compareNames(a.name, b.name))
    .map((file) => ({ ...file, depth: 0 }));

  return [...topDirs, ...topFiles];
}

/** Flattens all files in tree display order for J/K keyboard traversal. */
export function flattenTreeFiles(
  nodes: readonly ReviewTreeNode[],
): FileDiffSummary[] {
  const result: FileDiffSummary[] = [];
  const visit = (items: readonly ReviewTreeNode[]) => {
    for (const node of items) {
      if (node.kind === "file") {
        result.push(node.summary);
      } else {
        visit(node.children);
      }
    }
  };
  visit(nodes);
  return result;
}

/** Collects every directory ID in the tree (used by expand-all / collapse-all controls). */
export function collectDirIds(nodes: readonly ReviewTreeNode[]): string[] {
  const ids: string[] = [];
  const visit = (items: readonly ReviewTreeNode[]) => {
    for (const node of items) {
      if (node.kind === "dir") {
        ids.push(node.id);
        visit(node.children);
      }
    }
  };
  visit(nodes);
  return ids;
}

/** Returns all ancestor directory IDs containing `targetPath`, so keyboard selection can expand them. */
export function ancestorDirIdsForFile(
  nodes: readonly ReviewTreeNode[],
  targetPath: string,
): string[] {
  const targetNorm = normalizePath(targetPath);
  const pathStack: string[] = [];

  const search = (items: readonly ReviewTreeNode[]): boolean => {
    for (const node of items) {
      if (node.kind === "file") {
        if (node.id === targetNorm) return true;
      } else {
        pathStack.push(node.id);
        if (search(node.children)) return true;
        pathStack.pop();
      }
    }
    return false;
  };

  return search(nodes) ? pathStack : [];
}
