export type PlanDiffLineKind = "context" | "added" | "removed";

/** A single line inside a computed line-level plan diff. */
export interface PlanDiffLine {
  kind: PlanDiffLineKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

/** Summary and line-by-line result of comparing two plan revisions. */
export interface PlanDiffResult {
  lines: PlanDiffLine[];
  additions: number;
  deletions: number;
  unchanged: number;
  hasChanges: boolean;
}

const MAX_EXACT_LCS_CELLS = 250_000;
const FALLBACK_LOOKAHEAD = 32;

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function splitDiffLines(text: string): string[] {
  const normalized = normalizeLineEndings(text);
  if (normalized.length === 0) return [];
  const trimmed = normalized.endsWith("\n")
    ? normalized.slice(0, -1)
    : normalized;
  return trimmed.split("\n");
}

function diffExactLcs(
  oldSlice: readonly string[],
  newSlice: readonly string[],
  oldOffset: number,
  newOffset: number,
): PlanDiffLine[] {
  const m = oldSlice.length;
  const n = newSlice.length;
  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);

  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOffset = i * stride;
    const nextRowOffset = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (oldSlice[i] === newSlice[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
      } else {
        const down = dp[nextRowOffset + j];
        const right = dp[rowOffset + j + 1];
        dp[rowOffset + j] = Math.max(down, right);
      }
    }
  }

  const result: PlanDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldSlice[i] === newSlice[j]) {
      result.push({
        kind: "context",
        text: oldSlice[i],
        oldLine: oldOffset + i + 1,
        newLine: newOffset + j + 1,
      });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      result.push({
        kind: "removed",
        text: oldSlice[i],
        oldLine: oldOffset + i + 1,
        newLine: null,
      });
      i += 1;
    } else {
      result.push({
        kind: "added",
        text: newSlice[j],
        oldLine: null,
        newLine: newOffset + j + 1,
      });
      j += 1;
    }
  }

  while (i < m) {
    result.push({
      kind: "removed",
      text: oldSlice[i],
      oldLine: oldOffset + i + 1,
      newLine: null,
    });
    i += 1;
  }

  while (j < n) {
    result.push({
      kind: "added",
      text: newSlice[j],
      oldLine: null,
      newLine: newOffset + j + 1,
    });
    j += 1;
  }

  return result;
}

function diffGreedyFallback(
  oldSlice: readonly string[],
  newSlice: readonly string[],
  oldOffset: number,
  newOffset: number,
): PlanDiffLine[] {
  const result: PlanDiffLine[] = [];
  let i = 0;
  let j = 0;

  while (i < oldSlice.length && j < newSlice.length) {
    if (oldSlice[i] === newSlice[j]) {
      result.push({
        kind: "context",
        text: oldSlice[i],
        oldLine: oldOffset + i + 1,
        newLine: newOffset + j + 1,
      });
      i += 1;
      j += 1;
      continue;
    }

    let matchedOld = -1;
    let matchedNew = -1;
    const maxOld = Math.min(oldSlice.length, i + FALLBACK_LOOKAHEAD);
    const maxNew = Math.min(newSlice.length, j + FALLBACK_LOOKAHEAD);

    for (let dist = 1; dist < FALLBACK_LOOKAHEAD; dist += 1) {
      if (i + dist < maxOld && oldSlice[i + dist] === newSlice[j]) {
        matchedOld = i + dist;
        matchedNew = j;
        break;
      }
      if (j + dist < maxNew && oldSlice[i] === newSlice[j + dist]) {
        matchedOld = i;
        matchedNew = j + dist;
        break;
      }
    }

    if (matchedOld >= 0 && matchedNew >= 0) {
      while (i < matchedOld) {
        result.push({
          kind: "removed",
          text: oldSlice[i],
          oldLine: oldOffset + i + 1,
          newLine: null,
        });
        i += 1;
      }
      while (j < matchedNew) {
        result.push({
          kind: "added",
          text: newSlice[j],
          oldLine: null,
          newLine: newOffset + j + 1,
        });
        j += 1;
      }
    } else {
      result.push({
        kind: "removed",
        text: oldSlice[i],
        oldLine: oldOffset + i + 1,
        newLine: null,
      });
      result.push({
        kind: "added",
        text: newSlice[j],
        oldLine: null,
        newLine: newOffset + j + 1,
      });
      i += 1;
      j += 1;
    }
  }

  while (i < oldSlice.length) {
    result.push({
      kind: "removed",
      text: oldSlice[i],
      oldLine: oldOffset + i + 1,
      newLine: null,
    });
    i += 1;
  }

  while (j < newSlice.length) {
    result.push({
      kind: "added",
      text: newSlice[j],
      oldLine: null,
      newLine: newOffset + j + 1,
    });
    j += 1;
  }

  return result;
}

/**
 * Computes a line-level LCS diff between two plan revisions, trimming shared
 * prefixes/suffixes first and degrading gracefully for huge documents.
 */
export function computePlanDiff(
  previousText: string,
  currentText: string,
): PlanDiffResult {
  const oldLines = splitDiffLines(previousText);
  const newLines = splitDiffLines(currentText);

  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] ===
      newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const lines: PlanDiffLine[] = [];

  for (let i = 0; i < prefixLen; i += 1) {
    lines.push({
      kind: "context",
      text: oldLines[i],
      oldLine: i + 1,
      newLine: i + 1,
    });
  }

  const oldMid = oldLines.slice(prefixLen, oldLines.length - suffixLen);
  const newMid = newLines.slice(prefixLen, newLines.length - suffixLen);

  if (oldMid.length > 0 || newMid.length > 0) {
    const midLines =
      oldMid.length * newMid.length <= MAX_EXACT_LCS_CELLS
        ? diffExactLcs(oldMid, newMid, prefixLen, prefixLen)
        : diffGreedyFallback(oldMid, newMid, prefixLen, prefixLen);
    for (const line of midLines) {
      lines.push(line);
    }
  }

  const oldSuffixStart = oldLines.length - suffixLen;
  const newSuffixStart = newLines.length - suffixLen;
  for (let i = 0; i < suffixLen; i += 1) {
    lines.push({
      kind: "context",
      text: oldLines[oldSuffixStart + i],
      oldLine: oldSuffixStart + i + 1,
      newLine: newSuffixStart + i + 1,
    });
  }

  let additions = 0;
  let deletions = 0;
  let unchanged = 0;
  for (const line of lines) {
    if (line.kind === "added") additions += 1;
    else if (line.kind === "removed") deletions += 1;
    else unchanged += 1;
  }

  return {
    lines,
    additions,
    deletions,
    unchanged,
    hasChanges: additions > 0 || deletions > 0,
  };
}
