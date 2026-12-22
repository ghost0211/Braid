import type {
  CompareCandidateMetrics,
  Comparison,
  ComparisonEntry,
  ComparisonStatus,
  Task,
  TaskEvent,
} from "@braid/protocol-ts";
import { t } from "../../i18n";
import { effortLabels } from "../composer/options";
import type { CompareCandidateNote } from "./compare-notes";
import {
  formatVerifyDuration,
  formatVerifyTokens,
  getCandidateDisplayLabel,
} from "./compare-verify-utils";

export interface CompareReportCandidate {
  entry: ComparisonEntry;
  task?: Task | null;
  metrics?: CompareCandidateMetrics | null;
  agentName?: string | null;
  note?: CompareCandidateNote | null;
  reply?: string | null;
}

export interface BuildCompareReportInput {
  comparison: Comparison;
  workspaceName: string;
  candidates: readonly CompareReportCandidate[];
  blindMode?: boolean;
  generatedAt?: number;
}

const VERIFICATION_STATUS_KEYS = {
  notRun: "compare.verify.status.notRun",
  running: "compare.verify.status.running",
  passed: "compare.verify.status.passed",
  failed: "compare.verify.status.failed",
  skipped: "compare.verify.status.skipped",
  unsupported: "compare.verify.status.unsupported",
} as const;

function escapeTableCell(value: string): string {
  const normalized = value.replace(/\r?\n/g, "<br>").replace(/\|/g, "\\|");
  return normalized.trim().length > 0 ? normalized : "—";
}

function formatStatusLabel(status: ComparisonStatus): string {
  if (status === "adopted") return t("compare.export.statusAdopted");
  if (status === "discarded") return t("compare.export.statusDiscarded");
  return t("compare.export.statusActive");
}

function formatRating(rating: number | null | undefined): string {
  if (typeof rating !== "number" || rating < 1 || rating > 5) return "—";
  const rounded = Math.round(rating);
  return `${rounded}/5 ${"★".repeat(rounded)}${"☆".repeat(5 - rounded)}`;
}

function formatChanges(
  metrics: CompareCandidateMetrics | null | undefined,
  task: Task | null | undefined,
): string {
  const files = metrics?.filesChanged ?? task?.diffStats.files ?? 0;
  const additions = metrics?.additions ?? task?.diffStats.additions ?? 0;
  const deletions = metrics?.deletions ?? task?.diffStats.deletions ?? 0;
  return `${t("board.filesCount", { count: files })} +${additions} −${deletions}`;
}

function formatDuration(metrics: CompareCandidateMetrics | null | undefined) {
  return formatVerifyDuration(metrics?.durationMs);
}

function formatTokens(metrics: CompareCandidateMetrics | null | undefined) {
  if (!metrics || metrics.totalTokens <= 0) return "—";
  return formatVerifyTokens(metrics.totalTokens);
}

function formatVerification(
  metrics: CompareCandidateMetrics | null | undefined,
): string {
  if (!metrics) return t("compare.verify.status.notRun");
  const status =
    metrics.checkStatus in VERIFICATION_STATUS_KEYS
      ? t(VERIFICATION_STATUS_KEYS[metrics.checkStatus])
      : metrics.checkStatus;
  const summary = metrics.checkSummary?.trim();
  return summary ? `${status} (${summary})` : status;
}

/** Builds a clean, self-contained Markdown evaluation report for one comparison. */
export function buildCompareMarkdownReport(
  input: BuildCompareReportInput,
): string {
  const {
    comparison,
    workspaceName,
    candidates,
    blindMode = false,
    generatedAt = Date.now(),
  } = input;
  const lines: string[] = [];
  lines.push(
    `# ${t("compare.export.reportTitle", { title: comparison.title })}`,
    "",
    `## ${t("compare.export.basicHeading")}`,
    "",
    `- **${t("compare.export.promptLabel")}**: ${comparison.promptPreview}`,
    `- **${t("compare.export.projectLabel")}**: ${workspaceName}`,
    `- **${t("compare.export.baselineLabel")}**: ${comparison.baseBranch ?? "—"}`,
    `- **${t("compare.export.statusLabel")}**: ${formatStatusLabel(comparison.status)}`,
    `- **${t("compare.export.generatedAtLabel")}**: ${new Date(generatedAt).toISOString()}`,
    "",
    `## ${t("compare.export.summaryHeading")}`,
    "",
    `| ${t("compare.export.colCandidate")} | ${t("compare.export.colAgent")} | ${t("compare.export.colModel")} | ${t("compare.export.colEffort")} | ${t("compare.export.colDuration")} | ${t("compare.export.colTokens")} | ${t("compare.export.colChanges")} | ${t("compare.export.colVerification")} | ${t("compare.export.colRating")} | ${t("compare.export.colNote")} |`,
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );

  const ordered = [...candidates].sort(
    (a, b) => a.entry.position - b.entry.position,
  );

  for (const candidate of ordered) {
    const { entry, task, metrics, note } = candidate;
    const displayLabel = getCandidateDisplayLabel(entry, blindMode, (letter) =>
      t("compare.blind.optionLabel", { letter }),
    );
    const agent = blindMode
      ? "—"
      : candidate.agentName?.trim() ||
        task?.provider ||
        metrics?.provider ||
        "—";
    const model = blindMode
      ? "—"
      : (task?.model ?? t("compare.export.defaultModel"));
    const effort =
      !blindMode && task?.effort
        ? effortLabels[task.effort]
        : t("compare.export.noEffort");
    const rating = formatRating(note?.rating);
    const noteText =
      note?.note && note.note.trim().length > 0
        ? note.note
        : t("compare.export.noNote");
    lines.push(
      `| ${escapeTableCell(displayLabel)} | ${escapeTableCell(agent)} | ${escapeTableCell(model)} | ${escapeTableCell(effort)} | ${escapeTableCell(formatDuration(metrics))} | ${escapeTableCell(formatTokens(metrics))} | ${escapeTableCell(formatChanges(metrics, task))} | ${escapeTableCell(formatVerification(metrics))} | ${escapeTableCell(rating)} | ${escapeTableCell(noteText)} |`,
    );
  }

  lines.push("", `## ${t("compare.export.repliesHeading")}`, "");
  for (const candidate of ordered) {
    const { entry, reply } = candidate;
    const displayLabel = getCandidateDisplayLabel(entry, blindMode, (letter) =>
      t("compare.blind.optionLabel", { letter }),
    );
    lines.push(`### ${displayLabel}`, "");
    const trimmed = reply?.trim();
    lines.push(
      trimmed && trimmed.length > 0 ? trimmed : t("compare.export.noReply"),
    );
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * Extracts the last completed turn's assistant message from task events, truncated for
 * report readability. Falls back to the latest streaming message if no turn completed.
 */
export function extractFinalReplyExcerpt(
  events: readonly TaskEvent[],
  maxChars = 1200,
): string {
  let completedReply = "";
  let activeMessages = new Map<string, string>();

  for (const event of events) {
    if (event.type === "turnStarted") {
      activeMessages = new Map();
    } else if (event.type === "messageDelta") {
      activeMessages.set(
        event.itemId,
        `${activeMessages.get(event.itemId) ?? ""}${event.text}`,
      );
    } else if (event.type === "turnCompleted") {
      const combined = [...activeMessages.values()]
        .map((text) => text.trim())
        .filter((text) => text.length > 0)
        .join("\n\n");
      if (combined.length > 0) {
        completedReply = combined;
      }
    }
  }

  if (completedReply.length === 0 && activeMessages.size > 0) {
    completedReply = [...activeMessages.values()]
      .map((text) => text.trim())
      .filter((text) => text.length > 0)
      .join("\n\n");
  }

  const normalized = completedReply.trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** Triggers a browser download for generated Markdown report text. */
export function downloadMarkdownReport(
  fileName: string,
  content: string,
): void {
  if (typeof document === "undefined") {
    throw new Error("download unavailable");
  }
  let url: string;
  let objectUrl = false;
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    url = URL.createObjectURL(
      new Blob([content], { type: "text/markdown;charset=utf-8" }),
    );
    objectUrl = true;
  } else {
    url = `data:text/markdown;charset=utf-8,${encodeURIComponent(content)}`;
  }
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  if (objectUrl && typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(url);
  }
}
