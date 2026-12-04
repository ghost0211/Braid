import type { ToolKind, ToolStatus } from "@braid/protocol-ts";
import { describe, expect, test } from "vitest";
import type { TranscriptItem } from "../../stores/transcript";
import { buildConversationRows } from "./rows";

function tool(
  id: string,
  kind: ToolKind,
  status: ToolStatus = "completed",
): TranscriptItem {
  return {
    id: `tool:${id}`,
    seq: Number(id.replace(/\D/g, "")) || 1,
    ts: 1,
    turnId: "turn-1",
    kind: "tool",
    itemId: id,
    toolKind: kind,
    title: `File src/${id}.ts`,
    input: null,
    locations: [{ path: `src/${id}.ts`, line: 1 }],
    status,
    output: null,
  };
}

function notice(id: string, seq: number): TranscriptItem {
  return {
    id,
    seq,
    ts: seq,
    turnId: "turn-1",
    kind: "notice",
    level: "info",
    message: id,
  };
}

describe("buildConversationRows", () => {
  test("groups three or more consecutive completed tools of the same kind", () => {
    const rows = buildConversationRows([
      tool("read-1", "read"),
      tool("read-2", "read"),
      tool("read-3", "read"),
      tool("read-4", "read"),
      notice("notice:1", 5),
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0].grouped).toBe(true);
    expect(rows[0].items).toHaveLength(4);
    expect(rows[1].grouped).toBe(false);
  });

  test("does not merge mixed kinds, running tools, or runs shorter than three", () => {
    const rows = buildConversationRows([
      tool("read-1", "read"),
      tool("read-2", "read"),
      tool("search-3", "search"),
      tool("search-4", "search"),
      tool("search-5", "search", "inProgress"),
      notice("notice:1", 6),
      tool("read-7", "read"),
      tool("read-8", "read"),
      tool("read-9", "read"),
    ]);
    expect(rows.map((row) => row.grouped)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(rows.at(-1)?.items).toHaveLength(3);
  });
});
