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
import {
  extractTurnAnchors,
  findActiveTurnIndex,
  groupTurnTimeline,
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

function conversation(now: Date, count = 5) {
  const events: TaskEventEnvelope[] = [];
  for (let index = 0; index < count; index += 1) {
    const turnId = `turn-${index + 1}`;
    const day = index === 0 ? 2 : index < 3 ? 1 : 0;
    const ts = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - day,
      index < 5 ? 9 + index : 14,
      index < 5 ? 14 : index,
    ).getTime();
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

test("renders 44 recent turn dots alongside collapsed older days", () => {
  renderConversation(47);
  const rail = screen.getByRole("navigation", { name: "对话轮次快速跳转" });
  expect(rail.querySelectorAll('[data-kind="dot"]')).toHaveLength(44);
  expect(rail.querySelectorAll('[data-kind="dayPill"]')).toHaveLength(2);
});

test("waits for transcript readiness, expands the searched step and jumps again in the same chat", async () => {
  const { container, transcript } = renderConversation();
  const jump = (seq: number) => {
    act(() => useUiStore.getState().selectTaskAtSeq(task.id, seq));
  };
  const reasoning = transcript.items.find(({ kind }) => kind === "reasoning");
  const agent = transcript.items.find(({ kind }) => kind === "agent");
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

  jump(agent.firstSeq);
  await waitFor(() => {
    expect(
      container.querySelector('[data-search-hit="true"]')?.textContent,
    ).toContain("回复 1");
  });
  expect(virtual.jump).toHaveBeenLastCalledWith(2, { align: "start" });
});

function renderConversation(count = 5) {
  const transcript = conversation(new Date(), count);
  useTasksStore
    .getState()
    .upsert({ ...task, lastEventSeq: transcript.lastSeq });
  useTranscriptStore.setState({
    tasks: { [task.id]: { ...transcript, ready: true } },
  });
  useUiStore.setState({ selectedTaskId: task.id, view: "main" });
  const view = render(
    <TooltipProvider>
      <ConversationView taskId={task.id} />
      <ToastViewport />
    </TooltipProvider>,
  );
  return { ...view, transcript };
}

afterEach(() => {
  cleanup();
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
  const rows = buildConversationRows(conversation(now).items);
  const turns = extractTurnAnchors(rows);
  expect(turns.map(({ turnNumber }) => turnNumber)).toEqual([1, 2, 3, 4, 5]);
  expect(turns[1]).toMatchObject({
    userText: "提问 2",
    agentPreview: "回复 2 资料",
  });
  expect(groupTurnTimeline(turns.slice(0, 1), now.getTime())).toEqual([]);
  expect(groupTurnTimeline(turns, now.getTime())).toMatchObject([
    {
      kind: "dayPill",
      key: "2025-12-31",
      title: "2025年12月31日周三",
      timeRange: "09:14 – 09:14",
      turns: [turns[0]],
    },
    { kind: "dayPill", key: "2026-01-01", turns: [turns[1], turns[2]] },
    { kind: "dot", turn: turns[3] },
    { kind: "dot", turn: turns[4] },
  ]);
  expect(findActiveTurnIndex([], 0)).toBe(-1);
  expect(findActiveTurnIndex(turns, turns[1].rowIndex - 1)).toBe(0);
  expect(findActiveTurnIndex(turns, turns[2].rowIndex + 1)).toBe(2);
  expect(findActiveTurnIndex(turns, 1000)).toBe(4);
});

test("hides navigation in a single-turn conversation", () => {
  renderConversation(1);
  expect(
    screen.queryByRole("navigation", { name: "对话轮次快速跳转" }),
  ).toBeNull();
});

test("previews today, bridges into a day list, and corrects the jump after density changes", async () => {
  const { transcript } = renderConversation();
  const nav = within(
    screen.getByRole("navigation", { name: "对话轮次快速跳转" }),
  );
  const dot = nav.getByRole("button", { name: "跳转到第 4 轮" });
  const compact = extractTurnAnchors(
    buildConversationRows(transcript.items, "compact"),
  );
  fireEvent.mouseEnter(dot);
  const preview = within(nav.getByRole("tooltip"));
  expect(preview.getByText("提问 4")).toBeTruthy();
  expect(preview.getByText("回复 4 资料")).toBeTruthy();
  expect(preview.getByText("第 4 / 5 轮")).toBeTruthy();
  fireEvent.click(dot);
  expect(dot.getAttribute("aria-current")).toBe("location");
  await waitFor(() => expect(virtual.jump).toHaveBeenCalledTimes(2));
  expect(virtual.jump.mock.calls).toEqual([
    [compact[3].rowIndex, { align: "start" }],
    [compact[3].rowIndex, { align: "start" }],
  ]);

  act(() =>
    useSettingsStore.setState(({ settings }) => ({
      settings: { ...settings, conversationDensity: "detailed" },
    })),
  );
  const detailed = extractTurnAnchors(
    buildConversationRows(transcript.items, "detailed"),
  );
  expect(detailed[2].rowIndex).not.toBe(compact[2].rowIndex);
  const pill = nav.getByRole("button", { name: /· 2 轮/ });
  fireEvent.mouseEnter(pill);
  const day = nav.getByRole("region", { name: /的对话轮次/ });
  expect(within(day).getByText("10:14 – 11:14 · 2 轮")).toBeTruthy();
  fireEvent.mouseLeave(pill);
  fireEvent.mouseEnter(day);
  await act(() => new Promise((resolve) => setTimeout(resolve, 170)));
  fireEvent.click(within(day).getByRole("button", { name: "11:14 提问 3" }));
  expect(nav.queryByRole("region")).toBeNull();
  expect(pill.getAttribute("aria-current")).toBe("location");
  await waitFor(() => expect(virtual.jump).toHaveBeenCalledTimes(4));
  expect(virtual.jump).toHaveBeenLastCalledWith(detailed[2].rowIndex, {
    align: "start",
  });
  fireEvent.focus(pill);
  expect(pill.getAttribute("aria-expanded")).toBe("true");
  fireEvent.keyDown(pill, { key: "Escape" });
  expect(pill.getAttribute("aria-expanded")).toBe("false");

  const scroll = screen.getByTestId("conversation-scroll");
  Object.defineProperty(scroll, "scrollHeight", { value: 2000 });
  await act(
    () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );
  virtual.firstVisible = detailed[3].rowIndex;
  scroll.scrollTop = 200;
  fireEvent.scroll(scroll);
  expect(dot.getAttribute("aria-current")).toBe("location");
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
    const { transcript } = renderConversation(1);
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
