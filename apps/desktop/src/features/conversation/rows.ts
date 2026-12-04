import type {
  TranscriptItem,
  TranscriptToolItem,
} from "../../stores/transcript";

export interface ConversationRow {
  key: string;
  items: TranscriptItem[];
  grouped: boolean;
}

function isGroupableTool(item: TranscriptItem): item is TranscriptToolItem {
  return (
    item.kind === "tool" &&
    (item.toolKind === "read" || item.toolKind === "search") &&
    item.status === "completed"
  );
}

/** Groups runs of three or more completed read/search calls of the same kind. */
export function buildConversationRows(
  items: readonly TranscriptItem[],
): ConversationRow[] {
  const rows: ConversationRow[] = [];
  let index = 0;
  while (index < items.length) {
    const current = items[index];
    if (isGroupableTool(current)) {
      let end = index + 1;
      while (true) {
        const candidate = items[end];
        if (
          !candidate ||
          !isGroupableTool(candidate) ||
          candidate.toolKind !== current.toolKind
        )
          break;
        end += 1;
      }
      if (end - index >= 3) {
        const grouped = items.slice(index, end);
        rows.push({
          key: `group:${current.id}:${grouped.at(-1)?.id}`,
          items: grouped,
          grouped: true,
        });
        index = end;
        continue;
      }
    }
    rows.push({ key: current.id, items: [current], grouped: false });
    index += 1;
  }
  return rows;
}
