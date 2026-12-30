import type { Task, TaskEvent, TaskEventEnvelope } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import {
  applySequentialEvents,
  createTranscriptState,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { ConversationView } from "./ConversationView";
import { buildConversationRows } from "./rows";
import { TurnTimelineRail } from "./TurnTimelineRail";
import {
  buildTurnTimelineGroups,
  extractTurnAnchors,
  findActiveTurnIndex,
  flattenTurnTimeline,
  formatTurnDateTime,
  plainPreview,
} from "./turn-timeline";

const virtual = vi.hoisted(() => ({ jump: vi.fn(), firstVisible: 0 }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: {
    count: number;
    getItemKey: (index: number) => string;
  }) => ({
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({
        index,
        key: options.getItemKey(index),
      })),
    range: { startIndex: virtual.firstVisible },
    scrollToIndex: virtual.jump,
    measure: () => undefined,
  }),
}));

const task: Task = {
  id: "timeline",
  workspaceId: "ws-timeline",
  title: "时间轴会话",
  provider: "agy",
  cwd: "D:/projects/Braid",
  model: null,
  mode: null,
  effort: null,
  approvalPolicy: "ask",
  status: "idle",
  unread: false,
  worktree: null,
  providerSessionId: null,
  diffStats: { files: 0, additions: 0, deletions: 0 },
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 2,
  lastEventSeq: 0,
};

function conversation(now: Date, dayCounts = [2, 3, 4]) {
  const events: TaskEventEnvelope[] = [];
  const timestamps = dayCounts.flatMap((count, day) =>
    Array.from({ length: count }, (_, turn) =>
      new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() - (dayCounts.length - 1 - day),
        9,
        14 + turn,
      ).getTime(),
    ),
  );
  for (const [index, ts] of timestamps.entries()) {
    const turnId = `turn-${index + 1}`;
    const add = (event: TaskEvent) =>
      events.push({
        taskId: task.id,
        seq: events.length + 1,
        ts: ts + events.length,
        turnId,
        event,
      });
    add({
      type: "turnStarted",
      turnId,
      content: [{ text: { text: `提问 ${index + 1}` } }],
    });
    add({
      type: "reasoningDelta",
      itemId: `reasoning-${index}`,
      text: "阅读背景",
    });
    add({
      type: "reasoningDone",
      itemId: `reasoning-${index}`,
      durationMs: 20,
    });
    add({
      type: "planUpdated",
      entries: [{ content: "核对行为", status: "completed", priority: null }],
    });
    add({
      type: "messageDelta",
      itemId: `reply-${index}`,
      text: `**回复 ${index + 1}**\n\n[资料](https://example.test/)`,
    });
    add({ type: "messageDone", itemId: `reply-${index}` });
    add({
      type: "turnCompleted",
      turnId,
      stopReason: "endTurn",
      durationMs: 10,
      usage: null,
    });
  }
  return applySequentialEvents(createTranscriptState(task.id), events);
}

function timeline() {
  return screen.getByRole("navigation", { name: "对话轮次快速跳转" });
}

function expectAccordion(
  before: number,
  dots: number,
  after: number,
  active: number,
) {
  const rail = timeline();
  expect(
    Array.from(rail.querySelectorAll(".turn-timeline-node"), (node) =>
      node.getAttribute("data-kind"),
    ),
  ).toEqual([
    ...Array(before).fill("dayPill"),
    ...Array(dots).fill("dot"),
    ...Array(after).fill("dayPill"),
  ]);
  expect(
    rail.querySelector('[aria-current="location"]')?.getAttribute("aria-label"),
  ).toBe(`跳转到第 ${active} 轮`);
}

test("opens today by default and jumps to the first turn when clicking yesterday, the day before, and today", () => {
  const { transcript } = renderConversation();
  const turns = extractTurnAnchors(buildConversationRows(transcript.items));
  const rail = within(timeline());
  expectAccordion(2, 4, 0, 9);

  const yesterday = rail.getByRole("button", { name: "昨天 · 3 轮" });
  fireEvent.mouseEnter(yesterday);
  expect(rail.getByRole("region", { name: "昨天的对话轮次" })).toBeTruthy();
  fireEvent.click(yesterday, { detail: 1, clientX: 24, clientY: 80 });
  expectAccordion(1, 3, 1, 3);
  const firstYesterdayDot = rail.getByRole("button", { name: "跳转到第 3 轮" });
  fireEvent.mouseEnter(firstYesterdayDot, { clientX: 24, clientY: 80 });
  expect(rail.queryByRole("region")).toBeNull();
  fireEvent.mouseMove(firstYesterdayDot, { clientX: 25, clientY: 80 });
  expect(rail.getByRole("tooltip")).toBeTruthy();
  expect(virtual.jump).toHaveBeenLastCalledWith(turns[2].rowIndex, {
    align: "start",
  });

  fireEvent.click(rail.getByRole("button", { name: /周. · 2 轮$/ }), {
    detail: 1,
  });
  expectAccordion(0, 2, 2, 1);
  expect(virtual.jump).toHaveBeenLastCalledWith(turns[0].rowIndex, {
    align: "start",
  });

  fireEvent.click(rail.getByRole("button", { name: "今天 · 4 轮" }), {
    detail: 1,
  });
  expectAccordion(2, 4, 0, 6);
  expect(virtual.jump).toHaveBeenLastCalledWith(turns[5].rowIndex, {
    align: "start",
  });
});

test("splits a 63-turn day into groups of 20, keeps the latest group open, and switches to earlier groups", () => {
  const { transcript } = renderConversation([63]);
  const turns = extractTurnAnchors(buildConversationRows(transcript.items));
  const rail = within(timeline());
  expectAccordion(3, 3, 0, 63);
  fireEvent.click(
    rail.getByRole("button", { name: "今天 · 第 21–40 轮 · 20 轮" }),
    { detail: 1 },
  );
  expectAccordion(1, 20, 2, 21);
  expect(virtual.jump).toHaveBeenLastCalledWith(turns[20].rowIndex, {
    align: "start",
  });
  expect(
    rail.getByRole("button", { name: "今天 · 第 61–63 轮 · 3 轮" }),
  ).toBeTruthy();

  fireEvent.click(
    rail.getByRole("button", { name: "今天 · 第 1–20 轮 · 20 轮" }),
    { detail: 1 },
  );
  expectAccordion(0, 20, 3, 1);
  expect(virtual.jump).toHaveBeenLastCalledWith(0, { align: "start" });
});

test("waits for transcript readiness, expands the searched step and jumps again in the same chat", async () => {
  const { container, transcript } = renderConversation();
  const jump = (seq: number) => {
    act(() => useUiStore.getState().selectTaskAtSeq(task.id, seq));
  };
  const reasoning = transcript.items.find(({ kind }) => kind === "reasoning");
  const agent = transcript.items.find(({ kind }) => kind === "agent");
  const yesterday = transcript.items.filter(({ kind }) => kind === "agent")[2];
  if (!reasoning?.firstSeq || !agent?.firstSeq)
    throw new Error("Missing folded search fixtures");
  act(() =>
    useTranscriptStore.setState({
      tasks: { [task.id]: { ...transcript, ready: false, loading: true } },
    }),
  );
  jump(reasoning.firstSeq);
  expect(virtual.jump).not.toHaveBeenCalled();
  expect(useUiStore.getState().pendingScrollTarget?.seq).toBe(
    reasoning.firstSeq,
  );
  act(() =>
    useTranscriptStore.setState({
      tasks: { [task.id]: { ...transcript, ready: true } },
    }),
  );
  await waitFor(() => {
    expect(
      container.querySelector(
        '.conversation-activity-group-item[data-search-hit="true"]',
      ),
    ).toBeTruthy();
    expect(useUiStore.getState().pendingScrollTarget).toBeNull();
  });
  expect(virtual.jump).toHaveBeenCalledWith(1, { align: "start" });
  expectAccordion(0, 2, 2, 1);

  jump(agent.firstSeq);
  await waitFor(() => {
    expect(
      container.querySelector('[data-search-hit="true"]')?.textContent,
    ).toContain("回复 1");
  });
  expect(virtual.jump).toHaveBeenLastCalledWith(2, { align: "start" });

  jump(yesterday.seq);
  expectAccordion(1, 3, 1, 3);
});

function renderConversation(dayCounts?: number[]) {
  const transcript = conversation(new Date(), dayCounts);
  useTasksStore
    .getState()
    .upsert({ ...task, lastEventSeq: transcript.lastSeq });
  useTranscriptStore.setState({
    tasks: { [task.id]: { ...transcript, ready: true } },
  });
  useUiStore.setState({ selectedTaskId: task.id, view: "main" });
  const content = () => (
    <TooltipProvider>
      <ConversationView taskId={task.id} />
      <ToastViewport />
    </TooltipProvider>
  );
  const view = render(content());
  return { ...view, transcript, refresh: () => view.rerender(content()) };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  virtual.firstVisible = 0;
  virtual.jump.mockClear();
  useSettingsStore.setState(useSettingsStore.getInitialState());
  useTasksStore.setState(useTasksStore.getInitialState());
  useTranscriptStore.setState(useTranscriptStore.getInitialState());
  useUiStore.setState(useUiStore.getInitialState());
});

test("extracts virtual row anchors, groups local days including across a year, and finds active turns", () => {
  const now = new Date(2026, 0, 2, 15);
  const rows = buildConversationRows(conversation(now, [1, 2, 2]).items);
  const turns = extractTurnAnchors(rows);
  expect(turns.map(({ turnNumber }) => turnNumber)).toEqual([1, 2, 3, 4, 5]);
  expect(turns[1]).toMatchObject({
    userText: "提问 2",
    agentPreview: "回复 2 资料",
  });
  expect(buildTurnTimelineGroups(turns.slice(0, 1), now.getTime())).toEqual([]);
  const groups = buildTurnTimelineGroups(turns, now.getTime());
  expect(groups.map(({ title }) => title)).toEqual([
    "2025年12月31日周三",
    "昨天",
    "今天",
  ]);
  const nodes = flattenTurnTimeline(groups);
  expect(nodes).toMatchObject([
    {
      kind: "dayPill",
      key: "2025-12-31#0",
      title: "2025年12月31日周三",
      timeRange: "09:14 – 09:14",
      turns: [turns[0]],
    },
    { kind: "dayPill", key: "2026-01-01#0", turns: [turns[1], turns[2]] },
    { kind: "dot", turn: turns[3], groupKey: "2026-01-02#0" },
    { kind: "dot", turn: turns[4], groupKey: "2026-01-02#0" },
  ]);
  expect(flattenTurnTimeline(groups, "missing")).toEqual(nodes);
  expect(findActiveTurnIndex([], 0)).toBe(-1);
  expect(findActiveTurnIndex(turns, turns[1].rowIndex - 1)).toBe(0);
  expect(findActiveTurnIndex(turns, turns[2].rowIndex + 1)).toBe(2);
  expect(findActiveTurnIndex(turns, 1000)).toBe(4);
});

test("sorts timestamp ties by turn number, keeps 20 turns together, and keeps keys stable when splitting", () => {
  const now = new Date(2026, 0, 1, 15);
  const turns = extractTurnAnchors(
    buildConversationRows(conversation(now, [21, 1]).items),
  );
  const [first, second, ...rest] = turns;
  const day = [{ ...second, ts: first.ts }, first, ...rest];
  const unsplit = buildTurnTimelineGroups(day.slice(0, 20), now.getTime());
  const split = buildTurnTimelineGroups(day, now.getTime());
  expect(unsplit).toHaveLength(1);
  expect(unsplit[0]).toMatchObject({ key: "2025-12-31#0", title: "昨天" });
  expect(
    split.map(({ key, title, turns }) => [key, title, turns.length]),
  ).toEqual([
    [unsplit[0].key, "昨天 · 第 1–20 轮", 20],
    ["2025-12-31#1", "昨天 · 第 21 轮", 1],
    ["2026-01-01#0", "今天", 1],
  ]);
  expect(split[0].turns.slice(0, 2)).toEqual([first, day[0]]);
});

test("hides navigation in a single-turn conversation", () => {
  renderConversation([1]);
  expect(
    screen.queryByRole("navigation", { name: "对话轮次快速跳转" }),
  ).toBeNull();
});

test("previews a turn, bridges into yesterday's list, and jumps to the selected turn after a density change", async () => {
  const { transcript } = renderConversation();
  const nav = within(timeline());
  const dot = nav.getByRole("button", { name: "跳转到第 6 轮" });
  const compact = extractTurnAnchors(
    buildConversationRows(transcript.items, "compact"),
  );
  fireEvent.mouseEnter(dot);
  const preview = within(nav.getByRole("tooltip"));
  expect(preview.getByText("提问 6")).toBeTruthy();
  expect(preview.getByText("回复 6 资料")).toBeTruthy();
  expect(preview.getByText("第 6 / 9 轮")).toBeTruthy();
  expect(preview.getByText("09:14")).toBeTruthy();
  fireEvent.click(dot);
  expect(dot.getAttribute("aria-current")).toBe("location");
  await waitFor(() => expect(virtual.jump).toHaveBeenCalledTimes(2));
  expect(virtual.jump.mock.calls).toEqual([
    [compact[5].rowIndex, { align: "start" }],
    [compact[5].rowIndex, { align: "start" }],
  ]);

  act(() =>
    useSettingsStore.setState(({ settings }) => ({
      settings: { ...settings, conversationDensity: "detailed" },
    })),
  );
  const detailed = extractTurnAnchors(
    buildConversationRows(transcript.items, "detailed"),
  );
  expect(detailed[3].rowIndex).not.toBe(compact[3].rowIndex);
  const pill = nav.getByRole("button", { name: "昨天 · 3 轮" });
  fireEvent.mouseEnter(pill);
  const day = nav.getByRole("region", { name: "昨天的对话轮次" });
  expect(within(day).getByText("09:14 – 09:16 · 3 轮")).toBeTruthy();
  fireEvent.mouseLeave(pill);
  fireEvent.mouseEnter(day);
  await act(() => new Promise((resolve) => setTimeout(resolve, 170)));
  fireEvent.click(within(day).getByRole("button", { name: "09:15 提问 4" }), {
    detail: 1,
  });
  expect(nav.queryByRole("region")).toBeNull();
  expectAccordion(1, 3, 1, 4);
  await waitFor(() => expect(virtual.jump).toHaveBeenCalledTimes(4));
  expect(virtual.jump).toHaveBeenLastCalledWith(detailed[3].rowIndex, {
    align: "start",
  });
});

test("tracks the visible group as the conversation scrolls and reopens today when returning to the bottom", () => {
  const { transcript, refresh } = renderConversation();
  const turns = extractTurnAnchors(buildConversationRows(transcript.items));
  const scroll = screen.getByTestId("conversation-scroll");
  Object.defineProperty(scroll, "scrollHeight", { value: 2000 });
  const scrollToTurn = (turnNumber: number, top: number) => {
    virtual.firstVisible = turns[turnNumber - 1].rowIndex;
    scroll.scrollTop = top;
    fireEvent.scroll(scroll);
    refresh();
  };
  scrollToTurn(4, 800);
  expectAccordion(1, 3, 1, 4);
  scrollToTurn(2, 200);
  expectAccordion(0, 2, 2, 2);
  fireEvent.click(screen.getByRole("button", { name: "回到底部" }));
  expectAccordion(2, 4, 0, 9);
});

test("hands focus to the new dot on keyboard activation and follows subsequent active-turn changes", () => {
  const turns = extractTurnAnchors(
    buildConversationRows(conversation(new Date()).items),
  );
  const onJump = vi.fn();
  const { rerender } = render(
    <TurnTimelineRail turns={turns} activeTurnNumber={9} onJump={onJump} />,
  );
  const rail = within(timeline());
  const yesterday = rail.getByRole("button", { name: "昨天 · 3 轮" });
  act(() => yesterday.focus());
  expect(yesterday.getAttribute("aria-expanded")).toBe("true");
  fireEvent.keyDown(yesterday, { key: "ArrowRight" });
  const firstPreview = rail.getByRole("button", { name: "09:14 提问 3" });
  expect(document.activeElement).toBe(firstPreview);
  fireEvent.keyDown(firstPreview, { key: "Escape" });
  expect(document.activeElement).toBe(yesterday);
  expect(yesterday.getAttribute("aria-expanded")).toBe("false");

  fireEvent.click(yesterday, { detail: 0 });
  expect(onJump).toHaveBeenCalledExactlyOnceWith(turns[2]);
  expectAccordion(1, 3, 1, 3);
  expect(document.activeElement).toBe(
    rail.getByRole("button", { name: "跳转到第 3 轮" }),
  );
  expect(rail.queryByRole("region")).toBeNull();

  rerender(
    <TurnTimelineRail turns={turns} activeTurnNumber={2} onJump={onJump} />,
  );
  expectAccordion(0, 2, 2, 2);
  rerender(
    <TurnTimelineRail turns={turns} activeTurnNumber={9} onJump={onJump} />,
  );
  expectAccordion(2, 4, 0, 9);
});

test("formats turn timestamps with a date only when they are not today", () => {
  const now = new Date(2026, 11, 9, 15, 0).getTime();
  expect(formatTurnDateTime(new Date(2026, 11, 9, 9, 5).getTime(), now)).toBe(
    "09:05",
  );
  expect(formatTurnDateTime(new Date(2026, 11, 8, 19, 50).getTime(), now)).toBe(
    "2026年12月8日 19:50",
  );
  expect(
    formatTurnDateTime(new Date(2025, 11, 31, 23, 55).getTime(), now),
  ).toBe("2025年12月31日 23:55");
});

test("shows the full date in previews for turns from earlier days", () => {
  const now = new Date(2026, 0, 2, 15);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const turns = extractTurnAnchors(
    buildConversationRows(conversation(now, [1, 1, 1]).items),
  );
  render(
    <TurnTimelineRail turns={turns} activeTurnNumber={3} onJump={vi.fn()} />,
  );
  const rail = within(timeline());

  fireEvent.mouseEnter(rail.getByRole("button", { name: "跳转到第 3 轮" }));
  expect(within(rail.getByRole("tooltip")).getByText("09:14")).toBeTruthy();

  fireEvent.click(rail.getByRole("button", { name: "昨天 · 1 轮" }), {
    detail: 1,
    clientX: 10,
    clientY: 10,
  });
  fireEvent.mouseEnter(rail.getByRole("button", { name: "跳转到第 2 轮" }));
  expect(
    within(rail.getByRole("tooltip")).getByText("2026年1月1日 09:14"),
  ).toBeTruthy();

  fireEvent.click(
    rail.getByRole("button", { name: "2025年12月31日周三 · 1 轮" }),
    { detail: 1, clientX: 10, clientY: 10 },
  );
  fireEvent.mouseEnter(rail.getByRole("button", { name: "跳转到第 1 轮" }));
  expect(
    within(rail.getByRole("tooltip")).getByText("2025年12月31日 09:14"),
  ).toBeTruthy();
});

test("refreshes local day labels at midnight without changing the expanded group", () => {
  const now = new Date(2026, 11, 8, 23, 59, 59, 900);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const turns = extractTurnAnchors(
    buildConversationRows(conversation(now).items),
  );
  render(
    <TurnTimelineRail turns={turns} activeTurnNumber={4} onJump={vi.fn()} />,
  );
  const rail = within(timeline());
  expect(rail.getByRole("button", { name: "今天 · 4 轮" })).toBeTruthy();
  expectAccordion(1, 3, 1, 4);
  act(() => vi.advanceTimersByTime(100));
  expect(rail.getByRole("button", { name: "昨天 · 4 轮" })).toBeTruthy();
  expectAccordion(1, 3, 1, 4);
});

test("copies the prompt and raw Markdown and forks at the completed reply sequence", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const originalClipboard = Object.getOwnPropertyDescriptor(
    navigator,
    "clipboard",
  );
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  try {
    const { transcript } = renderConversation([1]);
    const forked = {
      ...task,
      id: "new-branch",
      status: "disconnected" as const,
    };
    let resolveFork: (value: Task) => void = () => undefined;
    const fork = vi.spyOn(api, "taskFork").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFork = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
    expect(writeText).toHaveBeenCalledWith("提问 1");
    await screen.findByText("已复制消息");
    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
    expect(writeText).toHaveBeenLastCalledWith(
      "**回复 1**\n\n[资料](https://example.test/)",
    );
    const forkButton = screen.getByRole<HTMLButtonElement>("button", {
      name: "分支到新聊天",
    });
    fireEvent.click(forkButton);
    fireEvent.click(forkButton);
    const reply = transcript.items.find(({ kind }) => kind === "agent");
    expect(fork).toHaveBeenCalledExactlyOnceWith(task.id, reply?.seq);
    expect(forkButton.disabled).toBe(true);
    await act(async () => resolveFork(forked));
    expect(useUiStore.getState().selectedTaskId).toBe(forked.id);
    expect(useTasksStore.getState().tasks).toContainEqual(forked);
    expect(screen.getByText("已分支到新聊天")).toBeTruthy();
  } finally {
    if (originalClipboard)
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

test("WP-125 extractTurnAnchors and plainPreview cache stay consistent across 120 turns, streaming updates, and locale switches", () => {
  expect(
    plainPreview(
      "```ts\nconst x = 1;\n```\n# Heading\n- **Bold** [link](https://example.test) `code`",
    ),
  ).toBe("const x = 1; Heading Bold link code");
  // Repeated call hits cache and yields identical output.
  expect(
    plainPreview(
      "```ts\nconst x = 1;\n```\n# Heading\n- **Bold** [link](https://example.test) `code`",
    ),
  ).toBe("const x = 1; Heading Bold link code");

  const items: ReturnType<typeof createTranscriptState>["items"] = [];
  let seq = 0;
  for (let i = 1; i <= 120; i += 1) {
    seq += 1;
    items.push({
      id: `user:t-${i}`,
      kind: "user",
      seq,
      ts: 1_700_000_000_000 + i * 1000,
      turnId: `t-${i}`,
      content:
        i === 1
          ? [{ image: { mimeType: "image/png", dataBase64: "AAAA" } }]
          : [{ text: { text: `Question ${i}` } }],
    });
    seq += 1;
    items.push({
      id: `agent:t-${i}:msg`,
      kind: "agent",
      seq,
      ts: 1_700_000_000_500 + i * 1000,
      turnId: `t-${i}`,
      itemId: `msg-${i}`,
      streaming: false,
      text: `## Turn ${i}\n- **Result** [doc](docs/t-${i}.md)`,
    });
  }

  const rowsBefore = buildConversationRows(items);
  const anchorsZh = extractTurnAnchors(rowsBefore, "zh-CN");
  expect(anchorsZh).toHaveLength(120);
  expect(anchorsZh[0]?.userText).toBe("图片");
  expect(anchorsZh[119]?.agentPreview).toBe("Turn 120 Result doc");

  // Locale change must invalidate cached user anchor text for image-only messages.
  const anchorsEn = extractTurnAnchors(rowsBefore, "en");
  expect(anchorsEn[0]?.userText).toBe("Image");
  expect(anchorsEn[119]?.agentPreview).toBe("Turn 120 Result doc");

  // Streaming update on turn 121 reflects immediately while turns 1..120 reuse cached previews.
  const streamingAgent = {
    id: "agent:t-121:msg",
    kind: "agent" as const,
    seq: seq + 2,
    ts: 1_700_000_200_100,
    turnId: "t-121",
    itemId: "msg-121",
    streaming: true,
    text: "**First chunk**",
  };
  const itemsStreaming = [
    ...items,
    {
      id: "user:t-121",
      kind: "user" as const,
      seq: seq + 1,
      ts: 1_700_000_200_000,
      turnId: "t-121",
      content: [{ text: { text: "Question 121" } }],
    },
    streamingAgent,
  ];
  const anchorsDelta1 = extractTurnAnchors(
    buildConversationRows(itemsStreaming),
    "zh-CN",
  );
  expect(anchorsDelta1).toHaveLength(121);
  expect(anchorsDelta1[120]?.agentPreview).toBe("First chunk");

  const itemsStreaming2 = [
    ...itemsStreaming.slice(0, -1),
    {
      ...streamingAgent,
      seq: seq + 3,
      text: "**First chunk** and `second chunk`",
    },
  ];
  const anchorsDelta2 = extractTurnAnchors(
    buildConversationRows(itemsStreaming2),
    "zh-CN",
  );
  expect(anchorsDelta2[120]?.agentPreview).toBe("First chunk and second chunk");
});

test("merges every 10 inactive day pills into a cluster pill and formats multi-day & mega-day cluster titles", () => {
  const now = new Date(2026, 11, 29, 12, 0, 0).getTime();

  // 1. 19 distinct days (1 turn per day) -> first 10 days merge into 1 clusterPill, remaining 8 dayPills + 1 active dot.
  const multiDayTurns = Array.from({ length: 19 }, (_, i) => ({
    turnNumber: i + 1,
    rowIndex: i * 2,
    itemId: `u-day-${i + 1}`,
    ts: new Date(2026, 11, 11 + i, 10, 0).getTime(),
    userText: `第 ${i + 1} 天提问`,
    agentPreview: `第 ${i + 1} 天回复`,
  }));
  const multiDayGroups = buildTurnTimelineGroups(multiDayTurns, now, "zh-CN");
  expect(multiDayGroups).toHaveLength(19);
  const nodes19 = flattenTurnTimeline(
    multiDayGroups,
    multiDayGroups[18].key,
    now,
    "zh-CN",
  );
  expect(nodes19.map((n) => n.kind)).toEqual([
    "clusterPill",
    ...Array(8).fill("dayPill"),
    "dot",
  ]);
  const firstCluster = nodes19[0];
  expect(firstCluster.kind).toBe("clusterPill");
  if (firstCluster.kind === "clusterPill") {
    expect(firstCluster.groups).toHaveLength(10);
    expect(firstCluster.turnCount).toBe(10);
    expect(firstCluster.title).toBe("12月11日 – 12月20日");
  }

  // 2. 25 groups in a single mega-day (485 turns today): 2 clusterPills (1–200, 201–400) + 4 dayPills + 5 dots.
  const megaDayTurns = Array.from({ length: 485 }, (_, i) => ({
    turnNumber: i + 1,
    rowIndex: i * 2,
    itemId: `u-mega-${i + 1}`,
    ts: new Date(2026, 11, 29, 8, 0, 0).getTime() + i * 1000,
    userText: `提问 ${i + 1}`,
    agentPreview: "",
  }));
  const megaGroups = buildTurnTimelineGroups(megaDayTurns, now, "zh-CN");
  expect(megaGroups).toHaveLength(25);
  const megaAtEnd = flattenTurnTimeline(
    megaGroups,
    megaGroups[24].key,
    now,
    "zh-CN",
  );
  expect(megaAtEnd.map((n) => n.kind)).toEqual([
    "clusterPill",
    "clusterPill",
    ...Array(4).fill("dayPill"),
    ...Array(5).fill("dot"),
  ]);
  if (megaAtEnd[0].kind === "clusterPill") {
    expect(megaAtEnd[0].title).toBe("今天 · 第 1–200 轮");
    expect(megaAtEnd[0].turnCount).toBe(200);
  }

  // 3. Jumping back into the first cluster expands groups 0..10, collapses 10..20 into 1 clusterPill, and leaves 20..25 as 5 dayPills.
  const megaAtStart = flattenTurnTimeline(
    megaGroups,
    megaGroups[1].key,
    now,
    "zh-CN",
  );
  expect(megaAtStart.map((n) => n.kind)).toEqual([
    "dayPill",
    ...Array(20).fill("dot"),
    ...Array(8).fill("dayPill"),
    "clusterPill",
    ...Array(5).fill("dayPill"),
  ]);
});

test("opens a dual-pane 2-level menu on clusterPill hover, switches groups cleanly, and supports keyboard navigation & jump", () => {
  // 14 distinct days × 2 turns each = 14 groups (> 10 -> first 10 merge into 1 clusterPill).
  const baseDay = new Date();
  const turns = Array.from({ length: 28 }, (_, i) => {
    const dayIdx = Math.floor(i / 2);
    const turnInDay = i % 2;
    return {
      turnNumber: i + 1,
      rowIndex: i * 2,
      itemId: `u-c-${i + 1}`,
      ts: new Date(
        baseDay.getFullYear(),
        baseDay.getMonth(),
        baseDay.getDate() - (13 - dayIdx),
        9,
        10 + turnInDay,
      ).getTime(),
      userText: `第 ${dayIdx + 1} 天问题 ${turnInDay + 1}`,
      agentPreview: `回答 ${i + 1}`,
    };
  });
  const onJump = vi.fn();
  render(
    <TurnTimelineRail turns={turns} activeTurnNumber={28} onJump={onJump} />,
  );

  const rail = timeline();
  const nodes = Array.from(rail.querySelectorAll(".turn-timeline-node"));
  expect(nodes.map((n) => n.getAttribute("data-kind"))).toEqual([
    "clusterPill",
    "dayPill",
    "dayPill",
    "dayPill",
    "dot",
    "dot",
  ]);

  const clusterBtn = nodes[0] as HTMLButtonElement;
  fireEvent.mouseEnter(clusterBtn);

  const region = within(rail).getByRole("region", {
    name: /的分组与对话轮次$/,
  });
  expect(region.getAttribute("data-kind")).toBe("clusterPill");

  const groupButtons = Array.from(
    region.querySelectorAll<HTMLButtonElement>(
      ".turn-timeline-cluster-groups > button",
    ),
  );
  expect(groupButtons).toHaveLength(10);
  // First group is selected by default and its turns appear in the right pane.
  expect(groupButtons[0].getAttribute("data-active")).toBe("true");
  expect(region.textContent).toContain("第 1 天问题 1");
  expect(region.textContent).toContain("第 1 天问题 2");

  // Hovering the 5th group switches the right pane to day 5's turns without closing the panel.
  fireEvent.mouseEnter(groupButtons[4]);
  expect(groupButtons[4].getAttribute("data-active")).toBe("true");
  expect(region.textContent).toContain("第 5 天问题 1");
  expect(region.textContent).toContain("第 5 天问题 2");

  // Keyboard ArrowRight moves into the right turn list, ArrowLeft moves back to the active group.
  groupButtons[4].focus();
  fireEvent.keyDown(groupButtons[4], { key: "ArrowRight" });
  const firstRightTurnBtn = region.querySelector<HTMLButtonElement>(
    ".turn-timeline-cluster-turns .turn-timeline-day-list > button",
  );
  expect(document.activeElement).toBe(firstRightTurnBtn);
  fireEvent.keyDown(firstRightTurnBtn as HTMLButtonElement, {
    key: "ArrowLeft",
  });
  expect(document.activeElement).toBe(groupButtons[4]);

  // Clicking the second turn of day 5 jumps directly to turn #10 and expands the first cluster!
  const day5Turn2 = within(region).getByRole("button", {
    name: /第 5 天问题 2/,
  });
  fireEvent.click(day5Turn2, { detail: 1 });
  expect(onJump).toHaveBeenCalledTimes(1);
  expect(onJump).toHaveBeenLastCalledWith(
    expect.objectContaining({ turnNumber: 10, itemId: "u-c-10" }),
  );
  // Rail immediately expands the 1st cluster into dayPills + day 5's 2 dots!
  expect(
    Array.from(rail.querySelectorAll(".turn-timeline-node"), (n) =>
      n.getAttribute("data-kind"),
    ),
  ).toEqual([
    ...Array(4).fill("dayPill"),
    "dot",
    "dot",
    ...Array(5).fill("dayPill"),
    ...Array(4).fill("dayPill"),
  ]);
});
