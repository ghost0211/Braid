import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type {
  TranscriptAgentItem,
  TranscriptErrorItem,
  TranscriptItem,
  TranscriptNoticeItem,
  TranscriptPermissionItem,
  TranscriptPlanItem,
  TranscriptQuestionItem,
  TranscriptReasoningItem,
  TranscriptToolItem,
  TranscriptUserItem,
} from "../../stores/transcript";
import {
  applyFindDomHighlights,
  buildConversationFindMatches,
  buildFindSegments,
  clearFindDomHighlights,
  conversationFindFields,
  findLiteralMatches,
  MAX_FIND_FIELD_CHARS,
  supportsFindDomHighlight,
} from "./find";
import { buildConversationRows } from "./rows";

function base(id: string, seq: number) {
  return { id, seq, ts: 1_700_000_000_000 + seq, turnId: "turn-1" };
}

const userItem: TranscriptUserItem = {
  ...base("u1", 1),
  kind: "user",
  content: [{ text: { text: "Please fix Ctrl+F search 中文 find" } }],
};

const reasoningItem: TranscriptReasoningItem = {
  ...base("r1", 2),
  kind: "reasoning",
  itemId: "r1",
  text: "Thinking about the find bar",
  streaming: false,
  durationMs: 1200,
};

const toolItem: TranscriptToolItem = {
  ...base("t1", 3),
  kind: "tool",
  itemId: "t1",
  toolKind: "execute",
  title: "pnpm test",
  input: { CommandLine: "pnpm test --filter find" },
  locations: [],
  status: "completed",
  output: { terminal: { output: "find.test.ts passed", exitCode: 0 } },
};

const agentItem: TranscriptAgentItem = {
  ...base("a1", 4),
  kind: "agent",
  itemId: "a1",
  text: "Done: the find bar works",
  streaming: false,
};

const planItem: TranscriptPlanItem = {
  ...base("p1", 5),
  kind: "plan",
  entries: [
    { content: "Add find bar", status: "completed", priority: "high" },
    { content: "Cover virtual rows", status: "inProgress", priority: null },
  ],
};

const noticeItem: TranscriptNoticeItem = {
  ...base("n1", 6),
  kind: "notice",
  level: "info",
  message: "Heads up: find state resets per task",
};

const errorItem: TranscriptErrorItem = {
  ...base("e1", 7),
  kind: "error",
  message: "find failed hard",
  recoverable: true,
  raw: "stack: find trace",
};

const permissionItem: TranscriptPermissionItem = {
  ...base("perm1", 8),
  kind: "permission",
  requestId: "req-1",
  itemId: "item-perm",
  title: "Run find command",
  detail: "find detail text",
  options: [{ id: "allow", label: "Allow find", kind: "allowOnce" }],
  resolution: null,
};

const questionItem: TranscriptQuestionItem = {
  ...base("q1", 9),
  kind: "question",
  requestId: "req-2",
  itemId: "item-q",
  title: "Pick a find option",
  mode: "blockingRpc",
  resolution: null,
  questions: [
    {
      id: "q",
      header: "find header",
      prompt: "Which find target?",
      options: [
        { id: "opt-a", label: "find option A", recommended: false },
        { id: "opt-b", label: "other", recommended: true },
      ],
      multiSelect: false,
      allowOther: true,
      isSecret: false,
    },
  ],
};

function itemsFixture(): TranscriptItem[] {
  return [
    userItem,
    reasoningItem,
    toolItem,
    agentItem,
    planItem,
    noticeItem,
    errorItem,
    permissionItem,
    questionItem,
  ];
}

describe("findLiteralMatches", () => {
  test("matches every non-overlapping literal occurrence", () => {
    expect(findLiteralMatches("find find FIND", "find")).toEqual([
      { start: 0, end: 4 },
      { start: 5, end: 9 },
      { start: 10, end: 14 },
    ]);
    expect(findLiteralMatches("aaaa", "aa")).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
  });

  test("honors case sensitivity and never crashes on regex metacharacters", () => {
    expect(findLiteralMatches("Find find", "Find")).toEqual([
      { start: 0, end: 4 },
      { start: 5, end: 9 },
    ]);
    expect(findLiteralMatches("Find find", "Find", true)).toEqual([
      { start: 0, end: 4 },
    ]);
    expect(findLiteralMatches("Find find", "find", true)).toEqual([
      { start: 5, end: 9 },
    ]);

    const metas = ".*+?[]()^$|\\";
    expect(findLiteralMatches(`a${metas}b`, metas)).toEqual([
      { start: 1, end: 1 + metas.length },
    ]);
    expect(() => findLiteralMatches(".*+?[]()", "(")).not.toThrow();
  });

  test("matches CJK keywords and returns nothing for empty input", () => {
    expect(findLiteralMatches("第一轮 查找 关键字", "查找")).toEqual([
      { start: 4, end: 6 },
    ]);
    expect(findLiteralMatches("anything", "")).toEqual([]);
    expect(findLiteralMatches("", "query")).toEqual([]);
  });
});

describe("conversationFindFields", () => {
  test("extracts the rendered text of every transcript item kind", () => {
    const fields = itemsFixture().flatMap((item) =>
      conversationFindFields(item).map((field) => `${item.kind}:${field.key}`),
    );
    expect(fields).toEqual([
      "user:text",
      "reasoning:text",
      "tool:title",
      "tool:target",
      "tool:output",
      "agent:text",
      "plan:entry:0",
      "plan:entry:1",
      "notice:message",
      "error:message",
      "error:raw",
      "permission:title",
      "permission:detail",
      "permission:option:0",
      "question:title",
      "question:prompt:0",
      "question:header:0",
      "question:option:0",
      "question:option:1",
    ]);
  });

  test("skips duplicate texts, blank texts, and caps very large fields", () => {
    const duplicate: TranscriptToolItem = {
      ...toolItem,
      id: "t-dup",
      title: "src/rows.ts",
      input: null,
      locations: [],
      output: null,
    };
    const fields = conversationFindFields(duplicate);
    expect(fields.map((field) => field.key)).toEqual(["title"]);

    const huge: TranscriptToolItem = {
      ...toolItem,
      id: "t-huge",
      title: "huge",
      locations: [],
      output: { text: { text: "x".repeat(MAX_FIND_FIELD_CHARS + 500) } },
    };
    const hugeFields = conversationFindFields(huge);
    const output = hugeFields.find((field) => field.key === "output");
    expect(output?.text.length).toBe(MAX_FIND_FIELD_CHARS);

    const blank: TranscriptNoticeItem = { ...noticeItem, message: "   " };
    expect(conversationFindFields(blank)).toEqual([]);
  });
});

describe("buildConversationFindMatches", () => {
  test("maps hits onto virtual rows, including folded activity groups", () => {
    const rows = buildConversationRows(itemsFixture(), "compact");
    expect(rows.map((row) => row.kind)).toEqual([
      "item",
      "activityGroup",
      "item",
      "activityGroup",
      "item",
      "item",
      "item",
      "item",
    ]);

    const matches = buildConversationFindMatches(rows, "find");
    expect(matches.length).toBeGreaterThan(0);
    for (const match of matches) {
      expect(
        rows[match.rowIndex].items.some(({ id }) => id === match.itemId),
      ).toBe(true);
      expect(match.text.toLowerCase()).toBe("find");
    }

    const reasoningHits = matches.filter(({ itemId }) => itemId === "r1");
    expect(reasoningHits).toHaveLength(1);
    expect(reasoningHits[0].rowIndex).toBe(1);
    expect(reasoningHits[0].grouped).toBe(true);
    expect(reasoningHits[0].rowKey.startsWith("activity:")).toBe(true);

    const toolOutputHit = matches.find(
      ({ itemId, field }) => itemId === "t1" && field === "output",
    );
    expect(toolOutputHit).toMatchObject({
      rowIndex: 1,
      fieldKind: "toolOutput",
      grouped: true,
      text: "find",
    });

    const agentHit = matches.find(({ itemId }) => itemId === "a1");
    expect(agentHit).toMatchObject({ rowIndex: 2, grouped: false });
  });

  test("reports occurrence indexes and keeps reading order", () => {
    const twice: TranscriptUserItem = {
      ...userItem,
      id: "u2",
      content: [{ text: { text: "find then find" } }],
    };
    const rows = buildConversationRows([twice], "detailed");
    const matches = buildConversationFindMatches(rows, "find");
    expect(
      matches.map(({ start, occurrence }) => ({ start, occurrence })),
    ).toEqual([
      { start: 0, occurrence: 0 },
      { start: 10, occurrence: 1 },
    ]);
    expect(matches[0].key).toBe("u2:text:0");
    expect(matches[1].key).toBe("u2:text:1");
  });

  test("respects case sensitivity, CJK queries, metacharacters, and blank input", () => {
    const rows = buildConversationRows(itemsFixture(), "compact");
    expect(buildConversationFindMatches(rows, "Find")).toHaveLength(
      buildConversationFindMatches(rows, "find").length,
    );
    expect(
      buildConversationFindMatches(rows, "Find", { caseSensitive: true }),
    ).toHaveLength(0);

    expect(buildConversationFindMatches(rows, "中文")).toHaveLength(1);
    expect(
      buildConversationFindMatches(rows, ".*+?[]()", {
        caseSensitive: true,
      }),
    ).toHaveLength(0);
    expect(buildConversationFindMatches(rows, "   ")).toEqual([]);
  });

  test("finds hits in rows that the virtual list has not mounted", () => {
    const items: TranscriptItem[] = Array.from({ length: 200 }, (_, index) => ({
      ...base(`msg-${index}`, index + 1),
      kind: "agent" as const,
      itemId: `msg-${index}`,
      text: `answer ${index} needle-${index}`,
      streaming: false,
    }));
    const rows = buildConversationRows(items, "detailed");
    const matches = buildConversationFindMatches(rows, "needle");
    expect(matches).toHaveLength(200);
    expect(matches[0].rowIndex).toBe(0);
    expect(matches[199].rowIndex).toBe(199);
    expect(matches[199].itemId).toBe("msg-199");
  });
});

describe("buildFindSegments", () => {
  test("splits text into plain and hit segments with an active marker", () => {
    const text = "aXbXc";
    const segments = buildFindSegments(text, findLiteralMatches(text, "X"), 1);
    expect(segments).toEqual([
      { text: "a", match: false, active: false },
      { text: "X", match: true, active: true },
      { text: "b", match: false, active: false },
      { text: "X", match: true, active: false },
      { text: "c", match: false, active: false },
    ]);
  });

  test("uses the render offset so truncated slices keep the right active hit", () => {
    const slice = "bXc";
    const segments = buildFindSegments(
      slice,
      findLiteralMatches(slice, "X"),
      2,
      1,
    );
    expect(segments).toEqual([
      { text: "b", match: false, active: false },
      { text: "X", match: true, active: true },
      { text: "c", match: false, active: false },
    ]);
  });

  test("clamps malformed and overlapping ranges instead of throwing", () => {
    const segments = buildFindSegments(
      "abcdef",
      [
        { start: -5, end: 2 },
        { start: 1, end: 3 },
        { start: 2, end: 99 },
      ],
      0,
    );
    expect(segments.map((segment) => segment.text).join("")).toBe("abcdef");
    expect(
      segments.filter((segment) => segment.match).map(({ text }) => text),
    ).toEqual(["ab", "cdef"]);
  });
});

class FakeHighlight {
  readonly ranges: Range[];
  constructor(...ranges: Range[]) {
    this.ranges = ranges;
  }
}

describe("applyFindDomHighlights", () => {
  const registry = new Map<string, unknown>();

  beforeEach(() => {
    registry.clear();
    vi.stubGlobal("Highlight", FakeHighlight);
    vi.stubGlobal("CSS", {
      highlights: {
        set: (name: string, value: unknown) => registry.set(name, value),
        delete: (name: string) => registry.delete(name),
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mountRows() {
    const root = document.createElement("div");
    root.innerHTML = [
      '<div class="conversation-row" data-index="0">',
      '<div class="conversation-row-content">',
      '<article class="conversation-agent"><p>find one find two</p></article>',
      "</div>",
      "</div>",
      '<div class="conversation-row" data-index="3">',
      '<div class="conversation-row-content">',
      '<article class="conversation-agent"><p>find three</p></article>',
      '<div class="conversation-reasoning-body"><p>no hit here</p></div>',
      "</div>",
      "</div>",
      '<div class="conversation-row" data-index="5">',
      '<div class="conversation-row-content"><span>find plain</span></div>',
      "</div>",
    ].join("");
    return root;
  }

  test("paints Markdown containers and separates the active row", () => {
    expect(supportsFindDomHighlight()).toBe(true);
    const root = mountRows();
    const count = applyFindDomHighlights(root, {
      query: "find",
      caseSensitive: false,
      activeRowIndex: 3,
    });
    expect(count).toBe(3);
    const hit = registry.get("conversation-find-hit");
    const active = registry.get("conversation-find-active");
    expect((hit as FakeHighlight).ranges).toHaveLength(2);
    expect((active as FakeHighlight).ranges).toHaveLength(1);
  });

  test("clears the active highlight when the active row is not rendered", () => {
    const root = mountRows();
    applyFindDomHighlights(root, {
      query: "find",
      caseSensitive: false,
      activeRowIndex: null,
    });
    expect(registry.has("conversation-find-active")).toBe(false);
    expect(
      (registry.get("conversation-find-hit") as FakeHighlight).ranges,
    ).toHaveLength(3);
  });

  test("clears everything for blank queries and when asked to reset", () => {
    const root = mountRows();
    applyFindDomHighlights(root, { query: "find", caseSensitive: false });
    expect(registry.size).toBeGreaterThan(0);
    applyFindDomHighlights(root, { query: "   ", caseSensitive: false });
    expect(registry.size).toBe(0);

    applyFindDomHighlights(root, { query: "find", caseSensitive: false });
    clearFindDomHighlights();
    expect(registry.size).toBe(0);
  });

  test("is a no-op on hosts without the CSS Custom Highlight API", () => {
    vi.unstubAllGlobals();
    expect(supportsFindDomHighlight()).toBe(false);
    const root = mountRows();
    expect(
      applyFindDomHighlights(root, { query: "find", caseSensitive: false }),
    ).toBe(0);
    expect(() => clearFindDomHighlights()).not.toThrow();
  });
});
