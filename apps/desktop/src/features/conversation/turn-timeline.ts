import type { ContentBlock } from "@braid/protocol-ts";
import { formatClockTime, getLocale, type Locale, t } from "../../i18n";
import type {
  TranscriptAgentItem,
  TranscriptUserItem,
} from "../../stores/transcript";
import type { ConversationRow } from "./rows";

export interface TurnAnchor {
  turnNumber: number;
  rowIndex: number;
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

export type TurnTimelineNode =
  | { kind: "dot"; key: string; groupKey: string; turn: TurnAnchor }
  | ({ kind: "dayPill" } & TurnTimelineGroup);

const MAX_GROUP_TURNS = 20;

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

/** Locates each prompt using the current virtual row layout. */
export function extractTurnAnchors(
  rows: readonly ConversationRow[],
  locale?: Locale,
): TurnAnchor[] {
  const resolvedLocale = locale ?? getLocale();
  const turns: TurnAnchor[] = [];
  for (const [rowIndex, row] of rows.entries()) {
    if (row.kind !== "item") continue;
    const item = row.items[0];
    if (item?.kind === "user") {
      turns.push({
        turnNumber: turns.length + 1,
        rowIndex,
        itemId: item.id,
        ts: item.ts,
        userText: cachedUserAnchorText(item, resolvedLocale),
        agentPreview: "",
      });
    } else if (item?.kind === "agent") {
      const turn = turns.at(-1);
      if (turn && !turn.agentPreview) {
        turn.agentPreview = cachedAgentPreview(item);
      }
    }
  }
  return turns;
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

/** Expands one group into turn dots and leaves the other groups as pills. */
export function flattenTurnTimeline(
  groups: readonly TurnTimelineGroup[],
  expandedGroupKey?: string,
): TurnTimelineNode[] {
  const expandedGroup =
    groups.find(({ key }) => key === expandedGroupKey) ?? groups.at(-1);
  return groups.flatMap<TurnTimelineNode>((group) =>
    group === expandedGroup
      ? group.turns.map((turn) => ({
          kind: "dot",
          key: turn.itemId,
          groupKey: group.key,
          turn,
        }))
      : [{ kind: "dayPill", ...group }],
  );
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
