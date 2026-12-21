import type { HandoffPreview, HandoffSections } from "@braid/protocol-ts";
import { type Locale, t } from "../../i18n";
import type { PinnedContextItem } from "../../stores/pinned-context";

export type HandoffSectionKey =
  | "goal"
  | "pinned"
  | "userConstraints"
  | "recentTurns"
  | "plan"
  | "diff"
  | "latestTestResult"
  | "openIssues"
  | "toolHistory";

export type HandoffSectionSelection = Record<HandoffSectionKey, boolean>;

export const HANDOFF_SECTION_ORDER: readonly HandoffSectionKey[] = [
  "goal",
  "pinned",
  "userConstraints",
  "recentTurns",
  "plan",
  "diff",
  "latestTestResult",
  "openIssues",
  "toolHistory",
] as const;

export const DEFAULT_HANDOFF_SELECTION: Readonly<HandoffSectionSelection> = {
  goal: true,
  pinned: true,
  userConstraints: true,
  recentTurns: true,
  plan: true,
  diff: true,
  latestTestResult: true,
  openIssues: true,
  toolHistory: false,
};

/** Soft visual threshold above which the UI hints trimming optional sections. */
export const HIGH_TOKEN_BUDGET_THRESHOLD = 16_000;

export interface HandoffSectionMeta {
  key: HandoffSectionKey;
  available: boolean;
  count?: number;
  estimatedTokens: number;
}

const CJK_CHAR_RE =
  /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g;

/**
 * Estimates prompt token budget for mixed CJK / Latin / code text.
 * Uses ~1.5 tokens per CJK glyph and ~0.25 tokens per non-CJK character.
 */
export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const cjkMatches = trimmed.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = trimmed.length - cjkCount;
  return Math.max(1, Math.ceil(cjkCount * 1.5 + otherCount / 4));
}

/** Formats an integer token estimate with locale-aware thousand separators. */
export function formatTokenCount(tokens: number, locale?: Locale): string {
  return new Intl.NumberFormat(locale === "en" ? "en-US" : "zh-CN").format(
    Math.max(0, Math.round(tokens)),
  );
}

function formatBulletList(items: readonly string[]): string {
  return items
    .map((item) => `- ${item.trim().replace(/\r?\n/g, "\n  ")}`)
    .join("\n");
}

function buildPinnedBody(
  pinnedItems: readonly PinnedContextItem[],
  locale?: Locale,
): string | null {
  if (pinnedItems.length === 0) return null;
  const ordered = [...pinnedItems].sort(
    (a, b) => a.seq - b.seq || a.pinnedAt - b.pinnedAt,
  );
  const userLabel = t("handoff.builder.roleUser", undefined, locale);
  const agentLabel = t("handoff.builder.roleAgent", undefined, locale);
  return ordered
    .map((item) => {
      const role = item.role === "user" ? userLabel : agentLabel;
      const body = item.text.trim().replace(/\r?\n/g, "\n  ");
      return `- [${role}] ${body}`;
    })
    .join("\n");
}

/** Renders one structured handoff section as Markdown, or `null` if empty. */
export function buildSectionBlock(
  key: HandoffSectionKey,
  sections: HandoffSections | null | undefined,
  pinnedItems: readonly PinnedContextItem[],
  locale?: Locale,
): string | null {
  switch (key) {
    case "goal": {
      const goal = sections?.goal?.trim();
      if (!goal) return null;
      return `## ${t("handoff.builder.goalHeading", undefined, locale)}\n\n${goal}`;
    }
    case "pinned": {
      const body = buildPinnedBody(pinnedItems, locale);
      if (!body) return null;
      return `## ${t("handoff.builder.pinnedHeading", undefined, locale)}\n\n${body}`;
    }
    case "userConstraints": {
      const items = sections?.userConstraints?.filter((item) => item.trim());
      if (!items?.length) return null;
      return `## ${t("handoff.builder.userConstraintsHeading", undefined, locale)}\n\n${formatBulletList(items)}`;
    }
    case "recentTurns": {
      const turns = sections?.recentTurns?.filter((item) => item.trim());
      if (!turns?.length) return null;
      return `## ${t("handoff.builder.recentTurnsHeading", undefined, locale)}\n\n${turns.join("\n\n")}`;
    }
    case "plan": {
      const plan = sections?.plan?.trim();
      if (!plan) return null;
      return `## ${t("handoff.builder.planHeading", undefined, locale)}\n\n${plan}`;
    }
    case "diff": {
      const diff = sections?.diff?.trim();
      if (!diff) return null;
      return `## ${t("handoff.builder.diffHeading", undefined, locale)}\n\n${diff}`;
    }
    case "latestTestResult": {
      const testResult = sections?.latestTestResult?.trim();
      if (!testResult) return null;
      return `## ${t("handoff.builder.latestTestResultHeading", undefined, locale)}\n\n${testResult}`;
    }
    case "openIssues": {
      const issues = sections?.openIssues?.filter((item) => item.trim());
      if (!issues?.length) return null;
      return `## ${t("handoff.builder.openIssuesHeading", undefined, locale)}\n\n${formatBulletList(issues)}`;
    }
    case "toolHistory": {
      const history = sections?.toolHistory?.trim();
      if (!history) return null;
      return `## ${t("handoff.builder.toolHistoryHeading", undefined, locale)}\n\n${history}`;
    }
  }
}

/** Computes availability, item counts, and token estimates for all sections. */
export function getHandoffSectionMeta(
  sections: HandoffSections | null | undefined,
  pinnedItems: readonly PinnedContextItem[],
  locale?: Locale,
): HandoffSectionMeta[] {
  return HANDOFF_SECTION_ORDER.map((key) => {
    const block = buildSectionBlock(key, sections, pinnedItems, locale);
    let count: number | undefined;
    if (key === "pinned") {
      count = pinnedItems.length || undefined;
    } else if (key === "userConstraints") {
      count = sections?.userConstraints?.length || undefined;
    } else if (key === "recentTurns") {
      count = sections?.recentTurns?.length || undefined;
    } else if (key === "openIssues") {
      count = sections?.openIssues?.length || undefined;
    }
    return {
      key,
      available: block !== null,
      count,
      estimatedTokens: block ? estimateTokens(block) : 0,
    };
  });
}

function buildNotesFooter(locale?: Locale): string {
  const heading = t("handoff.builder.notesHeading", undefined, locale);
  const placeholder = t("handoff.builder.notesPlaceholder", undefined, locale);
  return `## ${heading}\n\n<!-- ${placeholder} -->`;
}

/**
 * Assembles the editable handoff summary from structured sections, pinned
 * context, and the user's module selection. Falls back cleanly to
 * `preview.summary` when legacy previews omit `sections`.
 */
export function buildHandoffSummary(
  preview: HandoffPreview,
  pinnedItems: readonly PinnedContextItem[],
  selection: Readonly<HandoffSectionSelection>,
  locale?: Locale,
): string {
  if (!preview.sections) {
    if (!selection.pinned || pinnedItems.length === 0) {
      return preview.summary;
    }
    const pinnedBlock = buildSectionBlock("pinned", null, pinnedItems, locale);
    if (!pinnedBlock) return preview.summary;
    const notesHeading = `## ${t("handoff.builder.notesHeading", undefined, locale)}`;
    const notesIdx = preview.summary.lastIndexOf(notesHeading);
    if (notesIdx > 0) {
      const before = preview.summary.slice(0, notesIdx).trimEnd();
      const after = preview.summary.slice(notesIdx);
      return `${before}\n\n${pinnedBlock}\n\n${after}`;
    }
    return `${preview.summary.trimEnd()}\n\n${pinnedBlock}`;
  }

  const parts: string[] = [];
  for (const key of HANDOFF_SECTION_ORDER) {
    if (!selection[key]) continue;
    const block = buildSectionBlock(key, preview.sections, pinnedItems, locale);
    if (block) parts.push(block);
  }
  parts.push(buildNotesFooter(locale));
  return parts.join("\n\n");
}

/** Wraps the current handoff summary as a standalone reusable Markdown note. */
export function buildHandoffMarkdownDocument(options: {
  taskTitle: string;
  targetTitle?: string;
  providerName?: string;
  summary: string;
  generatedAt?: Date;
  locale?: Locale;
}): string {
  const heading = (options.targetTitle?.trim() || options.taskTitle.trim())
    .replace(/\r?\n/g, " ")
    .trim();
  const timestamp = (options.generatedAt ?? new Date())
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
  const metaLines: string[] = [
    `- ${t("handoff.export.sourceTaskMeta", undefined, options.locale)}: ${options.taskTitle.trim()}`,
  ];
  if (options.providerName?.trim()) {
    metaLines.push(
      `- ${t("handoff.export.targetProviderMeta", undefined, options.locale)}: ${options.providerName.trim()}`,
    );
  }
  metaLines.push(
    `- ${t("handoff.export.generatedAtMeta", undefined, options.locale)}: ${timestamp} UTC`,
  );

  const body = options.summary.trim();
  return `# ${heading || "Handoff Notes"}\n\n${metaLines.join("\n")}\n\n${body}\n`;
}

/** Sanitizes a task title into a cross-platform safe `.md` filename. */
export function sanitizeMarkdownFilename(title: string): string {
  const withoutControl = Array.from(title)
    .filter((ch) => ch.charCodeAt(0) >= 32)
    .join("");
  const cleaned = withoutControl
    .replace(/[<>:"/\\|?*]/g, " ")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  const base = cleaned || "handoff-notes";
  return base.toLowerCase().endsWith(".md") ? base : `${base}.md`;
}
