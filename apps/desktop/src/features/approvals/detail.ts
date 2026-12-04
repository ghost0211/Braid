import type { TranscriptToolItem } from "../../stores/transcript";

export interface ApprovalDiffInfo {
  unified: string;
  path: string | null;
  additions: number;
  deletions: number;
}

export interface ParsedApprovalDetail {
  command: string | null;
  diff: ApprovalDiffInfo | null;
  description: string | null;
  rawCode: string | null;
}

const COMMAND_TITLE_RE =
  /^(?:运行命令|执行命令|执行|运行|run\s*command|execute(?:\s*command)?)\s*[：:]\s*(.+)$/i;

/** Counts added and deleted lines in a unified diff string. */
export function countUnifiedDiffLines(unified: string): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const line of unified.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
}

function looksLikeUnifiedDiff(text: string): boolean {
  const lines = text.split(/\r?\n/);
  const hasHunk = lines.some((line) => /^@@\s+-\d+/.test(line));
  const hasHeaders =
    lines.some((line) => line.startsWith("--- ")) &&
    lines.some((line) => line.startsWith("+++ "));
  const hasGitHeader = lines.some((line) => line.startsWith("diff --git "));
  return hasHunk || hasHeaders || hasGitHeader;
}

function extractDiffPath(unified: string): string | null {
  for (const line of unified.split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      const raw = line.slice(4).trim();
      if (raw && raw !== "/dev/null") {
        return raw.replace(/^[ab]\//, "");
      }
    }
  }
  return null;
}

function tryParseJsonRecord(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function pickString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

function extractCommandFromTool(toolItem?: TranscriptToolItem): string | null {
  if (toolItem?.toolKind !== "execute") return null;
  if (
    toolItem.input &&
    typeof toolItem.input === "object" &&
    !Array.isArray(toolItem.input)
  ) {
    const command = pickString(toolItem.input as Record<string, unknown>, [
      "CommandLine",
      "commandLine",
      "command",
      "cmd",
    ]);
    if (command) return command;
  }
  return toolItem.title.trim() || null;
}

function extractDiffFromTool(
  toolItem?: TranscriptToolItem,
): ApprovalDiffInfo | null {
  if (!toolItem?.output || !("diff" in toolItem.output)) return null;
  const { path, unifiedDiff } = toolItem.output.diff;
  if (!unifiedDiff.trim()) return null;
  const counts = countUnifiedDiffLines(unifiedDiff);
  return {
    unified: unifiedDiff,
    path: path || extractDiffPath(unifiedDiff),
    additions: counts.additions,
    deletions: counts.deletions,
  };
}

/**
 * Extracts structured command, unified diff summary, and description from
 * approval metadata and any linked transcript tool item.
 */
export function parseApprovalDetail(params: {
  title: string;
  detail: string | null;
  toolItem?: TranscriptToolItem;
}): ParsedApprovalDetail {
  const { title, detail, toolItem } = params;
  let command: string | null = null;
  let diff: ApprovalDiffInfo | null = null;
  let description: string | null = null;
  let rawCode: string | null = null;

  const trimmedDetail = detail?.trim() ?? "";

  if (trimmedDetail.length > 0) {
    const record = tryParseJsonRecord(trimmedDetail);
    if (record) {
      command = pickString(record, [
        "CommandLine",
        "commandLine",
        "command",
        "cmd",
      ]);
      const diffText = pickString(record, [
        "unifiedDiff",
        "unified_diff",
        "diff",
        "patch",
      ]);
      const pathFromRecord = pickString(record, [
        "path",
        "filePath",
        "file_path",
        "TargetFile",
        "targetFile",
      ]);
      if (diffText) {
        const counts = countUnifiedDiffLines(diffText);
        diff = {
          unified: diffText,
          path: pathFromRecord ?? extractDiffPath(diffText),
          additions: counts.additions,
          deletions: counts.deletions,
        };
      }
      const descFromRecord = pickString(record, [
        "toolSummary",
        "summary",
        "description",
        "reason",
      ]);
      if (descFromRecord) {
        description = descFromRecord;
      }
      if (!command && !diff && !description) {
        rawCode = trimmedDetail;
      }
    } else if (looksLikeUnifiedDiff(trimmedDetail)) {
      const counts = countUnifiedDiffLines(trimmedDetail);
      diff = {
        unified: trimmedDetail,
        path:
          extractDiffPath(trimmedDetail) ??
          toolItem?.locations[0]?.path ??
          null,
        additions: counts.additions,
        deletions: counts.deletions,
      };
    } else {
      description = trimmedDetail;
    }
  }

  if (!command) {
    command = extractCommandFromTool(toolItem);
  }
  if (!command) {
    const titleMatch = COMMAND_TITLE_RE.exec(title.trim());
    if (titleMatch?.[1]) {
      command = titleMatch[1].trim();
    }
  }

  if (!diff) {
    diff = extractDiffFromTool(toolItem);
  }

  return { command, diff, description, rawCode };
}
