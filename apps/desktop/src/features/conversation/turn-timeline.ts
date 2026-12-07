import type { ContentBlock } from "@braid/protocol-ts";
import type { ConversationRow } from "./rows";

export interface TurnAnchor {
  turnNumber: number;
  rowIndex: number;
  itemId: string;
  ts: number;
  userText: string;
  agentPreview: string;
}

export type TurnTimelineNode =
  | { kind: "dot"; key: string; turn: TurnAnchor }
  | {
      kind: "dayPill";
      key: string;
      turns: TurnAnchor[];
      title: string;
      timeRange: string;
    };

const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const weekdayFormatter = new Intl.DateTimeFormat("zh-CN", { weekday: "short" });

export function formatTurnTime(ts: number): string {
  return timeFormatter.format(ts);
}

export function userMessageText(content: readonly ContentBlock[]): string {
  return content
    .flatMap((block) => ("text" in block ? [block.text.text] : []))
    .join("\n");
}

function plainPreview(markdown: string): string {
  return markdown
    .replace(/^```[^\n]*/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/^\s*(?:[>#]+|[-*+]\s|\d+\.\s)\s*/gm, "")
    .replace(/(\*\*|__|~~|`|\*)(\S(?:.*?\S)?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 360);
}

/** Locates each prompt using the current virtual row layout. */
export function extractTurnAnchors(
  rows: readonly ConversationRow[],
): TurnAnchor[] {
  const turns: TurnAnchor[] = [];
  for (const [rowIndex, row] of rows.entries()) {
    if (row.kind !== "item") continue;
    const item = row.items[0];
    if (item?.kind === "user") {
      const text = userMessageText(item.content).trim();
      const attachments = item.content.flatMap((block) =>
        "fileRef" in block
          ? [block.fileRef.path]
          : "image" in block
            ? ["图片"]
            : [],
      );
      turns.push({
        turnNumber: turns.length + 1,
        rowIndex,
        itemId: item.id,
        ts: item.ts,
        userText: [text, ...attachments].filter(Boolean).join(" ") || "空消息",
        agentPreview: "",
      });
    } else if (item?.kind === "agent") {
      const turn = turns.at(-1);
      if (turn && !turn.agentPreview)
        turn.agentPreview = plainPreview(item.text);
    }
  }
  return turns;
}

function localDayKey(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
}

/** Groups days before today and gives each recent prompt its own node. */
export function groupTurnTimeline(
  turns: readonly TurnAnchor[],
  nowMs = Date.now(),
): TurnTimelineNode[] {
  if (turns.length < 2) return [];
  const now = new Date(nowMs);
  const today = localDayKey(now);
  const days = new Map<string, TurnAnchor[]>();
  const dots: TurnTimelineNode[] = [];
  for (const turn of [...turns].sort((a, b) => a.ts - b.ts)) {
    const key = localDayKey(new Date(turn.ts));
    if (key >= today) {
      dots.push({ kind: "dot", key: turn.itemId, turn });
    } else {
      const day = days.get(key);
      if (day) day.push(turn);
      else days.set(key, [turn]);
    }
  }
  const pills = Array.from(days, ([key, turns]): TurnTimelineNode => {
    const first = turns[0].ts;
    const last = turns[turns.length - 1].ts;
    const date = new Date(first);
    const year =
      date.getFullYear() === now.getFullYear() ? "" : `${date.getFullYear()}年`;
    const title = `${year}${date.getMonth() + 1}月${date.getDate()}日${weekdayFormatter.format(date)}`;
    return {
      kind: "dayPill",
      key,
      turns,
      title,
      timeRange: `${formatTurnTime(first)} – ${formatTurnTime(last)}`,
    };
  });
  return [...pills, ...dots];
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
