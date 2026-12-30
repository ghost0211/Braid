import type { ContentBlock, TaskTurnSummary } from "@braid/protocol-ts";
import { formatClockTime, getLocale, type Locale, t } from "../../i18n";
import type {
  TranscriptAgentItem,
  TranscriptUserItem,
} from "../../stores/transcript";
import type { ConversationRow } from "./rows";

export interface TurnAnchor {
  turnNumber: number;
  /** Index in current virtual `rows`, or `-1` when this earlier turn has not been hydrated yet. */
  rowIndex: number;
  /** Sequence number of the `TurnStarted` event when available (used for on-demand jump loading). */
  seq?: number;
  itemId: string;
  ts: number;
  userText: string;
  agentPreview: string;
}

export interface TurnTimelineGroup {
  key: string;
  title: string;
  timeRange: string;
  turns: TurnAnchor[];
}

export interface TurnTimelineCluster {
  key: string;
  title: string;
  turnCount: number;
  groups: TurnTimelineGroup[];
}

export type TurnTimelineNode =
  | { kind: "dot"; key: string; groupKey: string; turn: TurnAnchor }
  | ({ kind: "dayPill" } & TurnTimelineGroup)
  | ({ kind: "clusterPill" } & TurnTimelineCluster);

export const MAX_GROUP_TURNS = 20;
export const MAX_CLUSTER_GROUPS = 10;

export function formatTurnTime(ts: number, locale?: Locale): string {
  return formatClockTime(ts, locale);
}

export function userMessageText(content: readonly ContentBlock[]): string {
  return content
    .flatMap((block) => ("text" in block ? [block.text.text] : []))
    .join("\n");
}

const MAX_PLAIN_PREVIEW_CACHE = 512;
const MAX_PLAIN_PREVIEW_TEXT_LEN = 65_536;
const plainPreviewLruCache = new Map<string, string>();
const agentPreviewCache = new WeakMap<
  TranscriptAgentItem,
  { text: string; preview: string }
>();
const userAnchorTextCache = new WeakMap<
  TranscriptUserItem,
  { content: readonly ContentBlock[]; locale: Locale; text: string }
>();

export function plainPreview(markdown: string): string {
  if (!markdown) return "";
  const cached = plainPreviewLruCache.get(markdown);
  if (cached !== undefined) {
    plainPreviewLruCache.delete(markdown);
    plainPreviewLruCache.set(markdown, cached);
    return cached;
  }
  const preview = markdown
    .replace(/^```[^\n]*/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/^\s*(?:[>#]+|[-*+]\s|\d+\.\s)\s*/gm, "")
    .replace(/(\*\*|__|~~|`|\*)(\S(?:.*?\S)?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 360);
  if (markdown.length <= MAX_PLAIN_PREVIEW_TEXT_LEN) {
    if (plainPreviewLruCache.size >= MAX_PLAIN_PREVIEW_CACHE) {
      const oldestKey = plainPreviewLruCache.keys().next().value;
      if (oldestKey !== undefined) {
        plainPreviewLruCache.delete(oldestKey);
      }
    }
    plainPreviewLruCache.set(markdown, preview);
  }
  return preview;
}

function cachedAgentPreview(item: TranscriptAgentItem): string {
  const cached = agentPreviewCache.get(item);
  if (cached && cached.text === item.text) {
    return cached.preview;
  }
  const preview = plainPreview(item.text);
  agentPreviewCache.set(item, { text: item.text, preview });
  return preview;
}

function cachedUserAnchorText(
  item: TranscriptUserItem,
  locale: Locale,
): string {
  const cached = userAnchorTextCache.get(item);
  if (cached && cached.content === item.content && cached.locale === locale) {
    return cached.text;
  }
  const text = userMessageText(item.content).trim();
  const attachments = item.content.flatMap((block) =>
    "fileRef" in block
      ? [block.fileRef.path]
      : "image" in block
        ? [t("conversation.timeline.image", undefined, locale)]
        : [],
  );
  const resolved =
    [text, ...attachments].filter(Boolean).join(" ") ||
    t("conversation.timeline.emptyMessage", undefined, locale);
  userAnchorTextCache.set(item, {
    content: item.content,
    locale,
    text: resolved,
  });
  return resolved;
}

function formatTurnSummaryText(
  summary: TaskTurnSummary,
  locale: Locale,
): string {
  const parts: string[] = [];
  const trimmed = summary.preview.trim();
  if (trimmed) parts.push(trimmed);
  if (summary.hasImage) {
    parts.push(t("conversation.timeline.image", undefined, locale));
  }
  return (
    parts.join(" ") ||
    t("conversation.timeline.emptyMessage", undefined, locale)
  );
}

/**
 * Locates each prompt using the current virtual row layout.
 *
 * When `turnSummaries` (complete historical turn index from initial tail fetch) is supplied,
 * earlier unhydrated turns are included in chronological order with `rowIndex: -1` and `seq`
 * so the timeline rail always shows every day pill and turn dot immediately.
 */
export function extractTurnAnchors(
  rows: readonly ConversationRow[],
  locale?: Locale,
  turnSummaries?: readonly TaskTurnSummary[] | null,
): TurnAnchor[] {
  const resolvedLocale = locale ?? getLocale();
  const loadedTurns: TurnAnchor[] = [];
  for (const [rowIndex, row] of rows.entries()) {
    if (row.kind !== "item") continue;
    const item = row.items[0];
    if (item?.kind === "user") {
      loadedTurns.push({
        turnNumber: loadedTurns.length + 1,
        rowIndex,
        seq: item.firstSeq ?? item.seq,
        itemId: item.id,
        ts: item.ts,
        userText: cachedUserAnchorText(item, resolvedLocale),
        agentPreview: "",
      });
    } else if (item?.kind === "agent") {
      const turn = loadedTurns.at(-1);
      if (turn && !turn.agentPreview) {
        turn.agentPreview = cachedAgentPreview(item);
      }
    }
  }
  if (!turnSummaries?.length) return loadedTurns;

  const loadedByItemId = new Map<string, TurnAnchor>();
  const loadedBySeq = new Map<number, TurnAnchor>();
  for (const turn of loadedTurns) {
    loadedByItemId.set(turn.itemId, turn);
    if (turn.seq !== undefined) loadedBySeq.set(turn.seq, turn);
  }

  const merged: TurnAnchor[] = [];
  const consumedLoadedIds = new Set<string>();
  for (const summary of turnSummaries) {
    const expectedItemId = `user:${summary.turnId}`;
    const loaded =
      loadedByItemId.get(expectedItemId) ?? loadedBySeq.get(summary.seq);
    if (loaded) {
      consumedLoadedIds.add(loaded.itemId);
      merged.push({
        ...loaded,
        turnNumber: merged.length + 1,
        seq: loaded.seq ?? summary.seq,
      });
    } else {
      merged.push({
        turnNumber: merged.length + 1,
        rowIndex: -1,
        seq: summary.seq,
        itemId: expectedItemId,
        ts: summary.ts,
        userText: formatTurnSummaryText(summary, resolvedLocale),
        agentPreview: "",
      });
    }
  }

  // Append any loaded turn not yet reflected in `turnSummaries` (e.g. legacy test fixtures).
  for (const turn of loadedTurns) {
    if (consumedLoadedIds.has(turn.itemId)) continue;
    merged.push({
      ...turn,
      turnNumber: merged.length + 1,
    });
  }
  return merged;
}

function localDayKey(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
}

/**
 * Formats a turn timestamp as `HH:mm` on the local day of `nowMs`, and includes
 * the localized date for earlier days so old conversations keep their date.
 */
export function formatTurnDateTime(
  ts: number,
  nowMs = Date.now(),
  localeOverride?: Locale,
): string {
  const locale = localeOverride ?? getLocale();
  const date = new Date(ts);
  if (localDayKey(date) === localDayKey(new Date(nowMs))) {
    return formatTurnTime(ts, locale);
  }
  if (locale === "zh-CN") {
    return `${date.getFullYear()}\u5e74${date.getMonth() + 1}\u6708${date.getDate()}\u65e5 ${formatTurnTime(ts, locale)}`;
  }
  const datePart = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(date);
  return `${datePart}, ${formatTurnTime(ts, locale)}`;
}

/** Sorts turns into local calendar days and splits long days into groups. */
export function buildTurnTimelineGroups(
  turns: readonly TurnAnchor[],
  nowMs = Date.now(),
  localeOverride?: Locale,
): TurnTimelineGroup[] {
  if (turns.length < 2) return [];
  const locale = localeOverride ?? getLocale();
  const now = new Date(nowMs);
  const today = localDayKey(now);
  const previousDay = new Date(nowMs);
  previousDay.setDate(previousDay.getDate() - 1);
  const yesterday = localDayKey(previousDay);
  const days = new Map<string, TurnAnchor[]>();
  for (const turn of [...turns].sort(
    (a, b) => a.ts - b.ts || a.turnNumber - b.turnNumber,
  )) {
    const key = localDayKey(new Date(turn.ts));
    const day = days.get(key);
    if (day) day.push(turn);
    else days.set(key, [turn]);
  }

  const weekdayFormatter = new Intl.DateTimeFormat(locale, {
    weekday: "short",
  });
  const groups: TurnTimelineGroup[] = [];
  for (const [key, day] of days) {
    const date = new Date(day[0].ts);
    const sameYear = date.getFullYear() === now.getFullYear();
    const dateTitle =
      locale === "zh-CN"
        ? `${sameYear ? "" : `${date.getFullYear()}\u5e74`}${date.getMonth() + 1}\u6708${date.getDate()}\u65e5${weekdayFormatter.format(date)}`
        : new Intl.DateTimeFormat("en-US", {
            weekday: "short",
            month: "short",
            day: "numeric",
            ...(sameYear ? {} : { year: "numeric" }),
          }).format(date);
    const title =
      key === today
        ? t("time.today", undefined, locale)
        : key === yesterday
          ? t("time.yesterday", undefined, locale)
          : dateTitle;
    for (let start = 0; start < day.length; start += MAX_GROUP_TURNS) {
      const end = Math.min(start + MAX_GROUP_TURNS, day.length);
      const range = end === start + 1 ? `${end}` : `${start + 1}–${end}`;
      groups.push({
        key: `${key}#${start / MAX_GROUP_TURNS}`,
        title:
          day.length > MAX_GROUP_TURNS
            ? t("conversation.timeline.splitTitle", { title, range }, locale)
            : title,
        timeRange: `${formatTurnTime(day[start].ts, locale)} – ${formatTurnTime(day[end - 1].ts, locale)}`,
        turns: day.slice(start, end),
      });
    }
  }
  return groups;
}

function formatShortCalendarDate(
  ts: number,
  nowMs: number,
  locale: Locale,
): string {
  const now = new Date(nowMs);
  const date = new Date(ts);
  const key = localDayKey(date);
  const today = localDayKey(now);
  const prev = new Date(nowMs);
  prev.setDate(prev.getDate() - 1);
  const yesterday = localDayKey(prev);
  if (key === today) return t("time.today", undefined, locale);
  if (key === yesterday) return t("time.yesterday", undefined, locale);
  const sameYear = date.getFullYear() === now.getFullYear();
  if (locale === "zh-CN") {
    return `${sameYear ? "" : `${date.getFullYear()}\u5e74`}${date.getMonth() + 1}\u6708${date.getDate()}\u65e5`;
  }
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(date);
}

function buildClusterTitle(
  groups: readonly TurnTimelineGroup[],
  nowMs: number,
  locale: Locale,
): string {
  const firstTurn = groups[0]?.turns[0];
  const lastTurn = groups.at(-1)?.turns.at(-1);
  if (!firstTurn || !lastTurn) return groups[0]?.title ?? "";
  const firstDay = localDayKey(new Date(firstTurn.ts));
  const lastDay = localDayKey(new Date(lastTurn.ts));
  if (firstDay === lastDay) {
    const dayTitle = formatShortCalendarDate(firstTurn.ts, nowMs, locale);
    const range = `${firstTurn.turnNumber}–${lastTurn.turnNumber}`;
    return t(
      "conversation.timeline.splitTitle",
      { title: dayTitle, range },
      locale,
    );
  }
  const start = formatShortCalendarDate(firstTurn.ts, nowMs, locale);
  const end = formatShortCalendarDate(lastTurn.ts, nowMs, locale);
  return t("conversation.timeline.clusterTitle", { start, end }, locale);
}

/**
 * Expands the active group into turn dots, keeps sibling groups in the active
 * cluster as day pills, and collapses every full inactive block of
 * {@link MAX_CLUSTER_GROUPS} groups into a single cluster pill.
 */
export function flattenTurnTimeline(
  groups: readonly TurnTimelineGroup[],
  expandedGroupKey?: string,
  nowMs = Date.now(),
  localeOverride?: Locale,
): TurnTimelineNode[] {
  if (!groups.length) return [];
  const locale = localeOverride ?? getLocale();
  const expandedGroup =
    groups.find(({ key }) => key === expandedGroupKey) ?? groups.at(-1);
  const expandSlice = (slice: readonly TurnTimelineGroup[]) =>
    slice.flatMap<TurnTimelineNode>((group) =>
      group === expandedGroup
        ? group.turns.map((turn) => ({
            kind: "dot",
            key: turn.itemId,
            groupKey: group.key,
            turn,
          }))
        : [{ kind: "dayPill", ...group }],
    );

  if (groups.length <= MAX_CLUSTER_GROUPS) {
    return expandSlice(groups);
  }

  const nodes: TurnTimelineNode[] = [];
  for (let start = 0; start < groups.length; start += MAX_CLUSTER_GROUPS) {
    const slice = groups.slice(start, start + MAX_CLUSTER_GROUPS);
    const containsExpanded = slice.includes(expandedGroup as TurnTimelineGroup);
    if (!containsExpanded && slice.length === MAX_CLUSTER_GROUPS) {
      const turnCount = slice.reduce((sum, g) => sum + g.turns.length, 0);
      nodes.push({
        kind: "clusterPill",
        key: `cluster:${start / MAX_CLUSTER_GROUPS}:${slice[0].key}`,
        title: buildClusterTitle(slice, nowMs, locale),
        turnCount,
        groups: slice,
      });
    } else {
      nodes.push(...expandSlice(slice));
    }
  }
  return nodes;
}

/** Returns the zero-based turn at the first visible row, or -1 for empty history. */
export function findActiveTurnIndex(
  turns: readonly TurnAnchor[],
  firstVisibleRow: number,
): number {
  if (!turns.length) return -1;
  let low = 0;
  let high = turns.length;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (turns[mid].rowIndex <= firstVisibleRow) low = mid;
    else high = mid;
  }
  return low;
}
