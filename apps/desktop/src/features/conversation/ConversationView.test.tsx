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
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import {
  applySequentialEvents,
  createTranscriptState,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { Composer } from "../composer/Composer";
import { AppearanceSection } from "../settings/AppearanceSection";
import { filterSettingsCategories } from "../settings/SettingsNav";
import { ConversationView } from "./ConversationView";

const TASK_ID = "task-density-test";

const sampleTask: Task = {
  id: TASK_ID,
  workspaceId: "ws-braid",
  title: "验证会话信息密度",
  provider: "agy",
  model: "gemini-4-neon",
  mode: "default",
  effort: "high",
  approvalPolicy: "ask",
  status: "running",
  unread: false,
  cwd: "D:\\proj\\Braid",
  worktree: null,
  providerSessionId: "session-density-1",
  diffStats: { files: 1, additions: 5, deletions: 2 },
  pinned: false,
  archived: false,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_010_000,
  lastEventSeq: 12,
};

function makeBaseEvents(): TaskEventEnvelope[] {
  const base = { taskId: TASK_ID, turnId: "turn-1" };
  return [
    {
      ...base,
      seq: 1,
      ts: 1000,
      event: {
        type: "turnStarted",
        turnId: "turn-1",
        content: [{ text: { text: "请检查虚拟滚动与会话折叠逻辑。" } }],
      },
    },
    {
      ...base,
      seq: 2,
      ts: 1100,
      event: {
        type: "reasoningDelta",
        itemId: "r-1",
        text: "先读取 rows.ts 与 ConversationView.tsx 核对分组规则。",
      },
    },
    {
      ...base,
      seq: 3,
      ts: 1200,
      event: { type: "reasoningDone", itemId: "r-1", durationMs: 1200 },
    },
    {
      ...base,
      seq: 4,
      ts: 1300,
      event: {
        type: "toolCallStarted",
        itemId: "t-read-1",
        kind: "read",
        title: "File src/rows.ts",
        input: { Path: "src/rows.ts" },
        locations: [{ path: "src/rows.ts", line: 1 }],
      },
    },
    {
      ...base,
      seq: 5,
      ts: 1400,
      event: {
        type: "toolCallUpdated",
        itemId: "t-read-1",
        status: "completed",
        title: null,
        output: {
          text: { text: "export function buildConversationRows() {}" },
        },
        locations: null,
      },
    },
    {
      ...base,
      seq: 6,
      ts: 1500,
      event: {
        type: "toolCallStarted",
        itemId: "t-exec-1",
        kind: "execute",
        title: "pnpm test",
        input: { CommandLine: "pnpm test" },
        locations: [],
      },
    },
    {
      ...base,
      seq: 7,
      ts: 1600,
      event: {
        type: "toolCallUpdated",
        itemId: "t-exec-1",
        status: "completed",
        title: null,
        output: {
          terminal: {
            output: "Test Files  1 passed\nTests  5 passed",
            exitCode: 0,
          },
        },
        locations: null,
      },
    },
    {
      ...base,
      seq: 8,
      ts: 1700,
      event: {
        type: "fileChanged",
        itemId: "f-1",
        path: "src/rows.ts",
        change: "modified",
        unifiedDiff: "@@ -1 +1 @@\n-old\n+new\n",
      },
    },
    {
      ...base,
      seq: 9,
      ts: 1800,
      event: {
        type: "permissionRequested",
        requestId: "req-resolved",
        itemId: "t-exec-1",
        title: "运行测试命令",
        detail: null,
        options: [{ id: "allow", label: "Allow", kind: "allowOnce" }],
      },
    },
    {
      ...base,
      seq: 10,
      ts: 1900,
      event: {
        type: "permissionResolved",
        requestId: "req-resolved",
        optionId: "allow",
        byPolicy: false,
      },
    },
    {
      ...base,
      seq: 11,
      ts: 2000,
      event: {
        type: "permissionRequested",
        requestId: "req-pending",
        itemId: null,
        title: "执行破坏性迁移命令",
        detail: "需要确认后才会执行",
        options: [
          { id: "allow", label: "Allow", kind: "allowOnce" },
          { id: "deny", label: "Deny", kind: "rejectOnce" },
        ],
      },
    },
    {
      ...base,
      seq: 12,
      ts: 2100,
      event: {
        type: "error",
        message: "Mock runtime warning card",
        recoverable: true,
        raw: null,
      },
    },
    {
      ...base,
      seq: 13,
      ts: 2200,
      event: {
        type: "messageDelta",
        itemId: "msg-1",
        text: "已完成过程折叠与密度切换改造。",
      },
    },
    {
      ...base,
      seq: 14,
      ts: 2300,
      event: { type: "messageDone", itemId: "msg-1" },
    },
  ];
}

function seedTranscript(
  events: TaskEventEnvelope[],
  status: Task["status"] = sampleTask.status,
) {
  const folded = applySequentialEvents(createTranscriptState(TASK_ID), events);
  useTasksStore.setState({
    tasks: [{ ...sampleTask, status, lastEventSeq: folded.lastSeq }],
  });
  useTranscriptStore.setState((state) => ({
    tasks: {
      ...state.tasks,
      [TASK_ID]: { ...folded, loading: false, ready: true, error: null },
    },
  }));
}

let rectSpy: ReturnType<typeof vi.spyOn> | undefined;
const origClientHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "clientHeight",
);
const origClientWidth = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "clientWidth",
);

beforeEach(async () => {
  localStorage.clear();
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get() {
      return 900;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get() {
      return 760;
    },
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  rectSpy = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      const height = this.classList.contains("conversation-scroll") ? 900 : 48;
      return {
        width: 760,
        height,
        top: 0,
        left: 0,
        bottom: height,
        right: 760,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
    });
  await useSettingsStore.getState().save({
    conversationDensity: "compact",
  });
});

afterEach(() => {
  cleanup();
  rectSpy?.mockRestore();
  if (origClientHeight) {
    Object.defineProperty(
      HTMLElement.prototype,
      "clientHeight",
      origClientHeight,
    );
  }
  if (origClientWidth) {
    Object.defineProperty(
      HTMLElement.prototype,
      "clientWidth",
      origClientWidth,
    );
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

function wp62Event(
  seq: number,
  event: TaskEvent,
  ts = Date.now(),
): TaskEventEnvelope {
  return { taskId: TASK_ID, turnId: "turn-1", seq, ts, event };
}

test("shows images above the user bubble and copies an external file reference", async () => {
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
    seedTranscript([
      wp62Event(1, {
        type: "turnStarted",
        turnId: "turn-1",
        content: [
          { text: { text: "请检查截图" } },
          { image: { mimeType: "image/png", dataBase64: "aW1n" } },
          { fileRef: { path: "E:/外部资料/规范.txt", range: null } },
          { fileRef: { path: "docs/local.md", range: null } },
        ],
      }),
    ]);
    const { container } = render(
      <TooltipProvider>
        <ConversationView taskId={TASK_ID} />
      </TooltipProvider>,
    );
    const article = container.querySelector(".conversation-user-message");
    expect(article?.firstElementChild?.className).toBe(
      "conversation-user-images",
    );
    expect(article?.querySelector(".conversation-user")?.textContent).toContain(
      "请检查截图",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "预览图片 图片附件 1" }),
    );
    const lightbox = await screen.findByRole("dialog", { name: "图片附件 1" });
    expect(within(lightbox).getByRole("img").getAttribute("src")).toBe(
      "data:image/png;base64,aW1n",
    );
    fireEvent.keyDown(lightbox, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "规范.txt" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("E:/外部资料/规范.txt"),
    );
    fireEvent.click(screen.getByRole("button", { name: "local.md" }));
    expect(useUiStore.getState().rightPanelPayload).toEqual({
      path: "docs/local.md",
    });
  } finally {
    if (originalClipboard)
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

test("keeps a completed group neutral when a child step fails", () => {
  const events = makeBaseEvents();
  const command = events[6].event;
  if (command.type !== "toolCallUpdated")
    throw new Error("Missing tool update");
  command.status = "failed";
  seedTranscript(events);
  const { container } = render(
    <TooltipProvider>
      <ConversationView taskId={TASK_ID} />
    </TooltipProvider>,
  );
  const group = screen.getByRole("button", { name: /失败 1/ });
  expect(
    group.querySelector(".conversation-activity-group-icon svg.lucide-layers"),
  ).toBeTruthy();
  expect(group.querySelector("svg.lucide-circle-x")).toBeNull();
  fireEvent.click(group);
  expect(
    container.querySelector(
      ".conversation-activity-group-body svg.lucide-circle-x",
    ),
  ).toBeTruthy();
});

test("long user bubbles expose an expand control and support clicking the clipped body", () => {
  const user = wp62Event(1, {
    type: "turnStarted",
    turnId: "turn-1",
    content: [
      {
        text: {
          text: Array.from(
            { length: 12 },
            (_, index) => `提示词第 ${index + 1} 行`,
          ).join("\n"),
        },
      },
    ],
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.classList.contains("conversation-user-body") ? 1100 : 900;
    },
  );
  seedTranscript([user]);
  const { container } = render(<ConversationView taskId={TASK_ID} />);
  const bubble = container.querySelector(
    ".conversation-user-message .conversation-user-body",
  );
  expect(bubble?.getAttribute("data-overflow")).toBe("true");
  expect(
    screen
      .getByRole("button", { name: "展开全部" })
      .getAttribute("aria-expanded"),
  ).toBe("false");
  if (!bubble) throw new Error("Missing user bubble");
  fireEvent.click(bubble);
  const collapse = screen.getByRole("button", { name: "收起消息" });
  expect(bubble.getAttribute("data-expanded")).toBe("true");
  fireEvent.click(collapse);
  expect(bubble.getAttribute("data-expanded")).toBe("false");
});

test("hides the scroll-to-bottom button when a resized transcript fits", async () => {
  const observers = new Map<Element, ResizeObserverCallback>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        observers.set(target, this.callback);
      }
      unobserve(target: Element) {
        observers.delete(target);
      }
      disconnect() {}
    },
  );
  let height = 2000;
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.classList.contains("conversation-scroll") ? height : 900;
    },
  );
  seedTranscript(makeBaseEvents());
  render(
    <TooltipProvider>
      <ConversationView taskId={TASK_ID} />
    </TooltipProvider>,
  );
  const scroll = screen.getByTestId("conversation-scroll");
  await waitFor(() => expect(scroll.scrollTop).toBe(2000));
  scroll.scrollTop = 100;
  fireEvent.scroll(scroll);
  expect(screen.getByRole("button", { name: "回到底部" })).toBeTruthy();
  height = 900;
  scroll.scrollTop = 0;
  act(() => observers.get(scroll)?.([], {} as ResizeObserver));
  expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();
});

test("exits follow mode on small upward scroll (< 80px) and is not yanked back to bottom on height resize", async () => {
  const scrollTaskId = "task-scroll-bounce-test";
  const observers = new Map<Element, ResizeObserverCallback>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        observers.set(target, this.callback);
      }
      unobserve(target: Element) {
        observers.delete(target);
      }
      disconnect() {}
    },
  );
  let height = 2000;
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.classList.contains("conversation-scroll") ? height : 900;
    },
  );
  const events = makeBaseEvents().map((env) => ({
    ...env,
    taskId: scrollTaskId,
  }));
  const state = applySequentialEvents(
    createTranscriptState(scrollTaskId),
    events,
  );
  useTasksStore.setState({
    tasks: [{ ...sampleTask, id: scrollTaskId, lastEventSeq: state.lastSeq }],
    ready: true,
  });
  useTranscriptStore.setState({
    tasks: { [scrollTaskId]: { ...state, ready: true, loading: false } },
  });
  useUiStore.setState({ selectedTaskId: scrollTaskId, view: "main" });

  render(
    <TooltipProvider>
      <ConversationView taskId={scrollTaskId} />
    </TooltipProvider>,
  );
  const scroll = screen.getByTestId("conversation-scroll");
  await waitFor(() => expect(scroll.scrollTop).toBe(2000));

  // Position at exact browser bottom edge (scrollHeight 2000 - clientHeight 900 = 1100; distance = 0).
  scroll.scrollTop = 1100;
  fireEvent.scroll(scroll);
  expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();

  // Scroll upward by only 30px (< 80px threshold): must immediately exit follow mode.
  scroll.scrollTop = 1070;
  fireEvent.scroll(scroll);
  expect(screen.getByRole("button", { name: "回到底部" })).toBeTruthy();

  // Virtual row re-measurement or syntax highlight increases height while distance is still <= 80px.
  height = 2030;
  act(() => observers.get(scroll)?.([], {} as ResizeObserver));
  expect(scroll.scrollTop).toBe(1070);
  expect(screen.getByRole("button", { name: "回到底部" })).toBeTruthy();

  // Even when height shrinks so distance drops to 10px (<= 80px), still must not yank back to bottom.
  height = 1980;
  act(() => observers.get(scroll)?.([], {} as ResizeObserver));
  expect(scroll.scrollTop).toBe(1070);
  expect(screen.getByRole("button", { name: "回到底部" })).toBeTruthy();

  // Scrolling downward back near the bottom re-engages follow mode.
  scroll.scrollTop = 1080;
  fireEvent.scroll(scroll);
  expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();
});

test.each(["agy", "codex"] as const)(
  "edits and resends %s history and refreshes the selected task",
  async (provider) => {
    const item = wp62Event(1, {
      type: "turnStarted",
      turnId: "turn-1",
      content: [
        { text: { text: "原始消息" } },
        { fileRef: { path: "src/example.ts", range: null } },
      ],
    });
    seedTranscript([item]);
    const task: Task = {
      ...sampleTask,
      provider,
      status: "idle",
      lastEventSeq: 1,
    };
    useTasksStore.setState({ tasks: [task] });
    useUiStore.setState({ selectedTaskId: TASK_ID });
    const next = {
      ...task,
      id: provider === "codex" ? task.id : "edited-fork",
      lastEventSeq: 1,
    };
    const edit = vi.spyOn(api, "taskEditAndResend").mockResolvedValue(next);
    const replacement = {
      ...item,
      taskId: next.id,
      event: {
        type: "turnStarted" as const,
        turnId: "turn-new",
        content: [{ text: { text: "新的消息" } }],
      },
    };
    const reload = vi.spyOn(api, "taskEvents").mockResolvedValue([replacement]);
    render(<ConversationView taskId={TASK_ID} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑并重发" }));
    const dialog = screen.getByRole("dialog", { name: "编辑并重发" });
    expect(dialog.textContent).toContain(
      provider === "codex"
        ? "将在当前会话回退并重新生成"
        : "将从此处创建新会话并自动归档原会话",
    );
    const textarea = within(dialog).getByRole("textbox", { name: "编辑消息" });
    expect((textarea as HTMLTextAreaElement).value).toBe("原始消息");
    fireEvent.change(textarea, { target: { value: "新的消息" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "确认重发" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(edit).toHaveBeenCalledWith({
      taskId: TASK_ID,
      targetSeq: 1,
      revertFiles: false,
      content: [
        { text: { text: "新的消息" } },
        { fileRef: { path: "src/example.ts", range: null } },
      ],
    });
    if (provider === "agy") {
      expect(useUiStore.getState().selectedTaskId).toBe(next.id);
      expect(
        useTasksStore.getState().tasks.find(({ id }) => id === TASK_ID)
          ?.archived,
      ).toBe(true);
    } else {
      expect(reload).toHaveBeenCalledWith(TASK_ID, 0, 1000);
      expect(await screen.findByText("新的消息")).toBeTruthy();
      expect(screen.queryByText("原始消息")).toBeNull();
    }
  },
);

test("shows dates for conversation timestamps from earlier local days", () => {
  const now = new Date();
  const todayTs = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    9,
    14,
  ).getTime();
  const yesterday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - 1,
    19,
    50,
  );
  const lastYear = new Date(now.getFullYear() - 1, 11, 31, 23, 55);
  const events: TaskEventEnvelope[] = [];
  const addTurn = (
    turnId: string,
    prompt: string,
    reply: string,
    ts: number,
  ) => {
    const add = (event: TaskEvent) =>
      events.push({
        taskId: TASK_ID,
        turnId,
        seq: events.length + 1,
        ts,
        event,
      });
    add({
      type: "turnStarted",
      turnId,
      content: [{ text: { text: prompt } }],
    });
    add({ type: "messageDelta", itemId: `${turnId}-reply`, text: reply });
    add({ type: "messageDone", itemId: `${turnId}-reply` });
    add({
      type: "turnCompleted",
      turnId,
      stopReason: "endTurn",
      usage: null,
      durationMs: 10,
    });
  };
  addTurn("turn-today", "今天的问题", "今天的回答", todayTs);
  addTurn("turn-yesterday", "昨天的问题", "昨天的回答", yesterday.getTime());
  addTurn("turn-last-year", "跨年的问题", "跨年的回答", lastYear.getTime());
  seedTranscript(events, "idle");

  const { container } = render(
    <TooltipProvider>
      <ConversationView taskId={TASK_ID} />
    </TooltipProvider>,
  );

  const times = Array.from(
    container.querySelectorAll("time.conversation-message-time"),
    (element) => element.textContent,
  );
  expect(times).toEqual([
    "09:14",
    `${yesterday.getFullYear()}年${yesterday.getMonth() + 1}月${yesterday.getDate()}日 19:50`,
    `${lastYear.getFullYear()}年12月31日 23:55`,
  ]);
  const titles = Array.from(
    container.querySelectorAll(".conversation-user"),
    (element) => element.getAttribute("title"),
  );
  expect(titles).toEqual([
    "发送于 09:14",
    `发送于 ${yesterday.getFullYear()}年${yesterday.getMonth() + 1}月${yesterday.getDate()}日 19:50`,
    `发送于 ${lastYear.getFullYear()}年12月31日 23:55`,
  ]);
});

test("running command output displays its tail and wait rows count down above the composer", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const now = Date.now();
  const output = Array.from(
    { length: 30 },
    (_, index) => `test line ${String(index + 1).padStart(2, "0")}`,
  ).join("\n");
  const events = [
    wp62Event(
      1,
      {
        type: "toolCallStarted",
        itemId: "cmd",
        kind: "execute",
        title: "pnpm check",
        input: null,
        locations: [],
      },
      now - 12_000,
    ),
    wp62Event(
      2,
      {
        type: "toolCallUpdated",
        itemId: "cmd",
        status: "inProgress",
        title: null,
        output: { terminal: { output, exitCode: null } },
        locations: null,
      },
      now,
    ),
    wp62Event(
      3,
      {
        type: "toolCallStarted",
        itemId: "wait",
        kind: "other",
        title: "Run schedule",
        input: { DurationSeconds: 120, Prompt: "检查进度" },
        locations: [],
      },
      now - 30_000,
    ),
    wp62Event(
      4,
      {
        type: "toolCallUpdated",
        itemId: "wait",
        status: "inProgress",
        title: null,
        output: null,
        locations: null,
      },
      now,
    ),
    wp62Event(
      5,
      {
        type: "toolCallStarted",
        itemId: "manage",
        kind: "other",
        title: "Run manage_task",
        input: { Action: "status" },
        locations: [],
      },
      now,
    ),
  ];
  await useSettingsStore.getState().save({ conversationDensity: "balanced" });
  seedTranscript(events);
  const { container } = render(<ConversationView taskId={TASK_ID} />);
  expect(
    screen.getByText(/定时等待 · 剩余 01:30 \/ 02:00 · 检查进度/),
  ).toBeTruthy();
  expect(screen.getByText("查看后台任务状态")).toBeTruthy();
  expect(screen.getByText("实时输出")).toBeTruthy();
  const pre = container.querySelector(".conversation-terminal");
  expect(pre?.textContent).toContain("test line 30");
  expect(pre?.textContent).not.toContain("test line 01");
  expect(screen.getByTitle("已运行时间").textContent).toBe("00:12");
  const summary = within(screen.getByRole("region", { name: "后台任务" }));
  expect(
    summary.getByRole("button", { name: /1 个定时等待 · 剩余 01:30/ }),
  ).toBeTruthy();
  act(() => vi.advanceTimersByTime(1_000));
  fireEvent.click(
    summary.getByRole("button", { name: /1 个定时等待 · 剩余 01:29/ }),
  );
  expect(
    screen
      .getByRole("button", { name: /^定时等待 · 剩余 01:29/ })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  if (!pre) throw new Error("Missing live terminal");
  let outputHeight = 500;
  Object.defineProperties(pre, {
    clientHeight: { get: () => 180 },
    scrollHeight: { get: () => outputHeight },
  });
  fireEvent.click(screen.getByRole("button", { name: "展开全部 30 行" }));
  expect(pre.textContent).toContain("test line 01");
  expect(pre.scrollTop).toBe(500);

  function commandOutput(seq: number, log: string) {
    return wp62Event(seq, {
      type: "toolCallUpdated",
      itemId: "cmd",
      status: "inProgress",
      title: null,
      output: { terminal: { output: log, exitCode: null } },
      locations: null,
    });
  }
  pre.scrollTop = 12;
  outputHeight = 520;
  const next = commandOutput(6, `${output}\nnext line`);
  act(() => seedTranscript([...events, next]));
  expect(pre.scrollTop).toBe(12);
  expect(pre.textContent).toContain("next line");
  pre.scrollTop = 340;
  outputHeight = 540;
  const latest = commandOutput(7, `${output}\nnext line\nlatest line`);
  act(() => seedTranscript([...events, next, latest]));
  expect(pre.scrollTop).toBe(540);
  act(() =>
    seedTranscript([
      ...events,
      next,
      latest,
      wp62Event(8, {
        type: "turnCompleted",
        turnId: "turn-1",
        stopReason: "endTurn",
        usage: null,
        durationMs: 2_000,
      }),
    ]),
  );
  expect(screen.getByText("定时等待完成 · 检查进度")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "后台任务" })).toBeNull();
});

describe("ConversationView density modes and activity folding", () => {
  test("compact mode folds activity steps by default, keeps pending approval & error visible, and preserves expanded state during streaming", async () => {
    const events = makeBaseEvents();
    // Slice before pending approval so we can stream a new step into the same activity group first.
    const streamingPrefix = events.slice(0, 10);
    seedTranscript(streamingPrefix);

    const { container } = render(<ConversationView taskId={TASK_ID} />);

    const groupToggle = await screen.findByRole("button", {
      name: /已执行 5 步 · 思考 1 · 读取 1 · 编辑 1 · 命令 1 · 审批 1/,
    });
    expect(groupToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("pnpm test")).toBeNull();

    // Expand the activity group.
    fireEvent.click(groupToggle);
    expect(groupToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("pnpm test")).toBeTruthy();

    // Stream a new running tool step onto the same group -> expanded state must remain true!
    const nextToolEvent: TaskEventEnvelope = {
      taskId: TASK_ID,
      turnId: "turn-1",
      seq: 11,
      ts: 1950,
      event: {
        type: "toolCallStarted",
        itemId: "t-stream-2",
        kind: "execute",
        title: "cargo clippy",
        input: { CommandLine: "cargo clippy" },
        locations: [],
      },
    };
    act(() => {
      seedTranscript([...streamingPrefix, nextToolEvent]);
    });

    const updatedToggle = screen.getByRole("button", {
      name: /正在执行（共 6 步）· 运行 cargo clippy/,
    });
    expect(updatedToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("cargo clippy")).toBeTruthy();

    // Full transcript with pending approval + error + final reply: pending approval and error are never folded.
    act(() => {
      seedTranscript(events);
    });
    expect(screen.getByText("执行破坏性迁移命令")).toBeTruthy();
    expect(screen.getByText("Mock runtime warning card")).toBeTruthy();
    expect(screen.getByText("已完成过程折叠与密度切换改造。")).toBeTruthy();

    // Collapse the group again.
    const collapsedToggle = screen.getByRole("button", {
      name: /已执行 5 步/,
    });
    fireEvent.click(collapsedToggle);
    expect(collapsedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(
      container.querySelector(".conversation-activity-group-body"),
    ).toBeNull();
  });

  test("balanced and detailed modes respond immediately and detailed defaults to expanded thinking, tool input, and output", async () => {
    seedTranscript(makeBaseEvents());
    render(<ConversationView taskId={TASK_ID} />);

    // Compact initially: reasoning body hidden inside collapsed group.
    expect(
      screen.queryByText(
        "先读取 rows.ts 与 ConversationView.tsx 核对分组规则。",
      ),
    ).toBeNull();

    // Switch to balanced: individual single-line steps rendered, details collapsed.
    await act(async () => {
      await useSettingsStore.getState().setConversationDensity("balanced");
    });
    expect(screen.getByText("pnpm test")).toBeTruthy();
    expect(
      screen.queryByText("Test Files  1 passed", { exact: false }),
    ).toBeNull();

    // Switch to detailed: reasoning body, tool input <details open>, and terminal output expanded by default.
    await act(async () => {
      await useSettingsStore.getState().setConversationDensity("detailed");
    });
    expect(
      screen.getByText("先读取 rows.ts 与 ConversationView.tsx 核对分组规则。"),
    ).toBeTruthy();
    expect(screen.getByText(/Test Files\s+1 passed/)).toBeTruthy();

    const inputSummary = screen.getAllByText("输入")[0];
    const detailsEl = inputSummary.closest("details");
    expect(detailsEl?.open).toBe(true);

    // User can still manually collapse an individual reasoning row in detailed mode.
    const reasoningToggle = screen.getByRole("button", { name: /思考 1\.2s/ });
    expect(reasoningToggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(reasoningToggle);
    expect(reasoningToggle.getAttribute("aria-expanded")).toBe("false");
  });

  test("streaming agent message uses sr-only status instead of visible blue caret and hides bottom actions until done", () => {
    const base = { taskId: TASK_ID, turnId: "turn-1" };
    seedTranscript([
      {
        ...base,
        seq: 1,
        ts: 1000,
        event: {
          type: "messageDelta",
          itemId: "msg-stream",
          text: "正在流式输出正文第一行",
        },
      },
    ]);

    const { container } = render(<ConversationView taskId={TASK_ID} />);
    expect(container.querySelector(".conversation-stream-caret")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("正在输出");
    expect(container.querySelector(".conversation-message-actions")).toBeNull();

    act(() => {
      seedTranscript(
        [
          {
            ...base,
            seq: 1,
            ts: 1000,
            event: {
              type: "messageDelta",
              itemId: "msg-stream",
              text: "正在流式输出正文第一行",
            },
          },
          {
            ...base,
            seq: 2,
            ts: 1100,
            event: { type: "messageDone", itemId: "msg-stream" },
          },
        ],
        "running",
      );
    });

    // Turn is still running without a turnSeparator: actions stay hidden.
    expect(container.querySelector(".conversation-message-actions")).toBeNull();

    act(() => {
      seedTranscript(
        [
          {
            ...base,
            seq: 1,
            ts: 1000,
            event: {
              type: "messageDelta",
              itemId: "msg-stream",
              text: "正在流式输出正文第一行",
            },
          },
          {
            ...base,
            seq: 2,
            ts: 1100,
            event: { type: "messageDone", itemId: "msg-stream" },
          },
          {
            ...base,
            seq: 3,
            ts: 1200,
            event: {
              type: "turnCompleted",
              turnId: "turn-1",
              stopReason: "endTurn",
              usage: null,
              durationMs: 200,
            },
          },
        ],
        "idle",
      );
    });

    expect(
      container.querySelector(".conversation-message-actions"),
    ).not.toBeNull();
  });

  test("only shows agent message actions on the final reply of a completed turn (hiding while running and on intermediate progress)", () => {
    const turn1 = { taskId: TASK_ID, turnId: "turn-1" };
    const turn2 = { taskId: TASK_ID, turnId: "turn-2" };

    const turn1ProgressAndTool: TaskEventEnvelope[] = [
      {
        ...turn1,
        seq: 1,
        ts: 1000,
        event: {
          type: "turnStarted",
          turnId: "turn-1",
          content: [{ text: { text: "请分析仓库并修复问题" } }],
        },
      },
      {
        ...turn1,
        seq: 2,
        ts: 1100,
        event: {
          type: "messageDelta",
          itemId: "msg-progress",
          text: "我先检查一下相关代码。",
        },
      },
      {
        ...turn1,
        seq: 3,
        ts: 1150,
        event: { type: "messageDone", itemId: "msg-progress" },
      },
    ];

    // 1. While running (including starting / awaitingApproval), finished intermediate message hides actions.
    seedTranscript(turn1ProgressAndTool, "running");
    const { container } = render(
      <TooltipProvider>
        <ConversationView taskId={TASK_ID} />
      </TooltipProvider>,
    );
    const agentArticles = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>(".conversation-agent"),
      );

    expect(agentArticles()).toHaveLength(1);
    expect(
      agentArticles()[0].querySelector(".conversation-message-actions"),
    ).toBeNull();

    for (const activeStatus of ["starting", "awaitingApproval"] as const) {
      act(() => seedTranscript(turn1ProgressAndTool, activeStatus));
      expect(
        agentArticles()[0].querySelector(".conversation-message-actions"),
      ).toBeNull();
    }

    // 2. Follow-up tool step + second intermediate agent reply + final agent reply + turnCompleted:
    //    only the final reply gets Copy / Fork / Timestamp.
    const completedTurn1: TaskEventEnvelope[] = [
      ...turn1ProgressAndTool,
      {
        ...turn1,
        seq: 4,
        ts: 1200,
        event: {
          type: "toolCallStarted",
          itemId: "tool-1",
          kind: "read",
          title: "Read src/app.ts",
          input: { Path: "src/app.ts" },
          locations: [],
        },
      },
      {
        ...turn1,
        seq: 5,
        ts: 1250,
        event: {
          type: "toolCallUpdated",
          itemId: "tool-1",
          status: "completed",
          title: null,
          output: { text: { text: "ok" } },
          locations: null,
        },
      },
      {
        ...turn1,
        seq: 6,
        ts: 1300,
        event: {
          type: "messageDelta",
          itemId: "msg-mid-2",
          text: "已经定位到根因，准备给出结论。",
        },
      },
      {
        ...turn1,
        seq: 7,
        ts: 1350,
        event: { type: "messageDone", itemId: "msg-mid-2" },
      },
      {
        ...turn1,
        seq: 8,
        ts: 1400,
        event: {
          type: "messageDelta",
          itemId: "msg-final-1",
          text: "问题已修复，详见改动。",
        },
      },
      {
        ...turn1,
        seq: 9,
        ts: 1450,
        event: { type: "messageDone", itemId: "msg-final-1" },
      },
      {
        ...turn1,
        seq: 10,
        ts: 1500,
        event: {
          type: "turnCompleted",
          turnId: "turn-1",
          stopReason: "endTurn",
          usage: null,
          durationMs: 500,
        },
      },
    ];

    act(() => seedTranscript(completedTurn1, "idle"));

    const afterTurn1 = agentArticles();
    expect(afterTurn1).toHaveLength(3);
    expect(
      afterTurn1[0].querySelector(".conversation-message-actions"),
    ).toBeNull();
    expect(
      afterTurn1[1].querySelector(".conversation-message-actions"),
    ).toBeNull();
    const finalActions = afterTurn1[2].querySelector(
      ".conversation-message-actions",
    );
    expect(finalActions).not.toBeNull();
    expect(
      within(afterTurn1[2]).getByRole("button", { name: "复制回复" }),
    ).toBeTruthy();
    expect(
      within(afterTurn1[2]).getByRole("button", { name: "分支到新聊天" }),
    ).toBeTruthy();
    expect(
      afterTurn1[2].querySelector("time.conversation-message-time"),
    ).not.toBeNull();

    // 3. Turn 2 starts and is running: Turn 1 final reply KEEPS actions, Turn 2 reply HIDES actions.
    const withRunningTurn2: TaskEventEnvelope[] = [
      ...completedTurn1,
      {
        ...turn2,
        seq: 11,
        ts: 2000,
        event: {
          type: "turnStarted",
          turnId: "turn-2",
          content: [{ text: { text: "继续补充测试" } }],
        },
      },
      {
        ...turn2,
        seq: 12,
        ts: 2100,
        event: {
          type: "messageDelta",
          itemId: "msg-turn2-wip",
          text: "正在补充单测。",
        },
      },
      {
        ...turn2,
        seq: 13,
        ts: 2150,
        event: { type: "messageDone", itemId: "msg-turn2-wip" },
      },
    ];

    act(() => seedTranscript(withRunningTurn2, "running"));

    const duringTurn2 = agentArticles();
    expect(duringTurn2).toHaveLength(4);
    expect(
      duringTurn2[2].querySelector(".conversation-message-actions"),
    ).not.toBeNull();
    expect(
      duringTurn2[3].querySelector(".conversation-message-actions"),
    ).toBeNull();

    // 4. Imported / historical idle turn without turnSeparator shows actions on final reply only.
    act(() => seedTranscript(withRunningTurn2, "idle"));
    const idleHistory = agentArticles();
    expect(
      idleHistory[2].querySelector(".conversation-message-actions"),
    ).not.toBeNull();
    expect(
      idleHistory[3].querySelector(".conversation-message-actions"),
    ).not.toBeNull();
  });

  test("AppearanceSection switches conversationDensity immediately and SettingsNav matches new keywords", async () => {
    seedTranscript(makeBaseEvents());
    render(
      <TooltipProvider>
        <AppearanceSection />
        <ConversationView taskId={TASK_ID} />
      </TooltipProvider>,
    );

    const group = screen.getByRole("radiogroup", { name: "会话信息密度" });
    const compactRadio = within(group).getByRole<HTMLInputElement>("radio", {
      name: /精简（默认）/,
    });
    expect(compactRadio.checked).toBe(true);

    fireEvent.click(within(group).getByRole("radio", { name: /详细/ }));
    await waitFor(() =>
      expect(useSettingsStore.getState().settings.conversationDensity).toBe(
        "detailed",
      ),
    );
    expect(
      screen.getByText("先读取 rows.ts 与 ConversationView.tsx 核对分组规则。"),
    ).toBeTruthy();

    fireEvent.click(within(group).getByRole("radio", { name: /标准/ }));
    await waitFor(() =>
      expect(useSettingsStore.getState().settings.conversationDensity).toBe(
        "balanced",
      ),
    );

    for (const kw of ["信息密度", "折叠", "工具"]) {
      const hits = filterSettingsCategories(kw);
      expect(hits.some((item) => item.category.id === "appearance")).toBe(true);
    }
  });
});

function makeTurnEvents(
  taskId: string,
  turnCount: number,
  startTurn = 1,
  startSeq = 1,
): TaskEventEnvelope[] {
  const events: TaskEventEnvelope[] = [];
  let seq = startSeq;
  for (let i = 0; i < turnCount; i += 1) {
    const turnNum = startTurn + i;
    const turnId = `turn-${turnNum}`;
    const ts = 1_700_000_000_000 + turnNum * 60_000;
    events.push({
      taskId,
      turnId,
      seq: seq++,
      ts,
      event: {
        type: "turnStarted",
        turnId,
        content: [{ text: { text: `第 ${turnNum} 轮问题` } }],
      },
    });
    events.push({
      taskId,
      turnId,
      seq: seq++,
      ts: ts + 1000,
      event: {
        type: "messageDelta",
        itemId: `msg-${turnNum}`,
        text: `第 ${turnNum} 轮详细回答内容`,
      },
    });
    events.push({
      taskId,
      turnId,
      seq: seq++,
      ts: ts + 1500,
      event: { type: "messageDone", itemId: `msg-${turnNum}` },
    });
    events.push({
      taskId,
      turnId,
      seq: seq++,
      ts: ts + 2000,
      event: {
        type: "turnCompleted",
        turnId,
        stopReason: "endTurn",
        usage: null,
        durationMs: 2000,
      },
    });
  }
  return events;
}

describe("WP-81 conversation scroll restore and follow stability", () => {
  test("stays at latest bottom without false unseen badge after long<->short task switch with clamp, cancelled first rAF, and height growth", async () => {
    const longTaskId = "task-wp81-long-switch";
    const shortTaskId = "task-wp81-short-switch";

    const initialLongEvents = makeTurnEvents(longTaskId, 60, 1, 1);
    const shortEvents = makeTurnEvents(shortTaskId, 1, 1, 1);
    const initialLongState = applySequentialEvents(
      createTranscriptState(longTaskId),
      initialLongEvents,
    );
    const shortState = applySequentialEvents(
      createTranscriptState(shortTaskId),
      shortEvents,
    );

    const longTask: Task = {
      ...sampleTask,
      id: longTaskId,
      title: "百轮长会话",
      status: "idle",
      lastEventSeq: initialLongState.lastSeq,
    };
    const shortTask: Task = {
      ...sampleTask,
      id: shortTaskId,
      title: "短会话",
      status: "idle",
      lastEventSeq: shortState.lastSeq,
    };

    let currentHeight = 12_000;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("conversation-scroll")
          ? currentHeight
          : 900;
      },
    );

    // Control rAF deterministically so we can test clamp + cancelled first rAF.
    let nextRafId = 1;
    const rafQueue = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      rafQueue.delete(id);
    });
    const flushOneFrame = () => {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(performance.now());
    };

    useTasksStore.setState({ tasks: [longTask, shortTask], ready: true });
    useTranscriptStore.setState((store) => ({
      tasks: {
        ...store.tasks,
        [longTaskId]: {
          ...initialLongState,
          loading: false,
          ready: true,
          error: null,
        },
        [shortTaskId]: {
          ...shortState,
          loading: false,
          ready: true,
          error: null,
        },
      },
    }));

    const { rerender } = render(
      <TooltipProvider>
        <ConversationView taskId={longTaskId} />
      </TooltipProvider>,
    );
    const scroll = screen.getByTestId("conversation-scroll");

    // Settle initial long conversation to bottom (2 frames).
    act(() => flushOneFrame());
    act(() => flushOneFrame());
    expect(scroll.scrollTop).toBe(12_000);
    expect(
      screen.queryByRole("button", { name: /回到底部|条新内容/ }),
    ).toBeNull();

    // Switch to short conversation: height shrinks and browser clamps scrollTop to 0.
    currentHeight = 600;
    rerender(
      <TooltipProvider>
        <ConversationView taskId={shortTaskId} />
      </TooltipProvider>,
    );
    scroll.scrollTop = 0;
    fireEvent.scroll(scroll);
    act(() => flushOneFrame());
    act(() => flushOneFrame());

    // Long conversation receives 50 new turns in the background and begins incremental sync (ready: false first).
    const extraLongEvents = makeTurnEvents(
      longTaskId,
      50,
      61,
      initialLongState.lastSeq + 1,
    );
    const updatedLongState = applySequentialEvents(
      initialLongState,
      extraLongEvents,
    );
    useTasksStore.setState({
      tasks: [
        { ...longTask, lastEventSeq: updatedLongState.lastSeq },
        shortTask,
      ],
    });
    useTranscriptStore.setState((store) => ({
      tasks: {
        ...store.tasks,
        [longTaskId]: {
          ...initialLongState,
          loading: false,
          ready: false,
          error: null,
        },
      },
    }));

    // Switch back to long conversation.
    currentHeight = 12_000;
    rerender(
      <TooltipProvider>
        <ConversationView taskId={longTaskId} />
      </TooltipProvider>,
    );

    // 1. Browser fires scroll event from clamped scrollTop during restore before first rAF runs.
    scroll.scrollTop = 0;
    fireEvent.scroll(scroll);

    // 2. Dependency change (ready: false -> true + new replies + height growth) cancels first rAF!
    currentHeight = 22_000;
    act(() => {
      useTranscriptStore.setState((store) => ({
        tasks: {
          ...store.tasks,
          [longTaskId]: {
            ...updatedLongState,
            loading: false,
            ready: true,
            error: null,
          },
        },
      }));
    });

    // 3. Flush the two settle frames: restoreRef must NOT have been lost, and scroll must land at 22_000.
    act(() => flushOneFrame());
    // Simulate virtual measurement expanding scrollHeight further between frame 1 and frame 2.
    currentHeight = 24_500;
    act(() => flushOneFrame());

    expect(scroll.scrollTop).toBe(24_500);
    expect(
      screen.queryByRole("button", { name: /回到底部|条新内容/ }),
    ).toBeNull();
  });

  test("stays in follow mode when content grows or virtual row height increases with delta >= 0 and distance > 80px", async () => {
    const taskId = "task-wp81-content-growth";
    const events = makeTurnEvents(taskId, 10, 1, 1);
    const state = applySequentialEvents(createTranscriptState(taskId), events);
    useTasksStore.setState({
      tasks: [{ ...sampleTask, id: taskId, lastEventSeq: state.lastSeq }],
      ready: true,
    });
    useTranscriptStore.setState((store) => ({
      tasks: {
        ...store.tasks,
        [taskId]: { ...state, loading: false, ready: true, error: null },
      },
    }));

    let height = 2000;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("conversation-scroll") ? height : 900;
      },
    );

    render(
      <TooltipProvider>
        <ConversationView taskId={taskId} />
      </TooltipProvider>,
    );
    const scroll = screen.getByTestId("conversation-scroll");
    await waitFor(() => expect(scroll.scrollTop).toBe(2000));

    // Align at browser bottom edge (distance = 0).
    scroll.scrollTop = 1100;
    fireEvent.scroll(scroll);
    expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();

    // Content height jumps significantly (distance becomes 1595px > 80px) with non-negative scroll delta.
    height = 3600;
    scroll.scrollTop = 1105;
    fireEvent.scroll(scroll);
    expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();

    // True manual upward scroll still exits follow mode immediately.
    scroll.scrollTop = 1080;
    fireEvent.scroll(scroll);
    expect(screen.getByRole("button", { name: "回到底部" })).toBeTruthy();
  });

  test("preserves deliberate historical scroll position across task switches and yields immediately on user wheel during restore", async () => {
    const historyTaskId = "task-wp81-history-memory";
    const otherTaskId = "task-wp81-other-memory";
    const historyEvents = makeTurnEvents(historyTaskId, 30, 1, 1);
    const otherEvents = makeTurnEvents(otherTaskId, 2, 1, 1);
    const historyState = applySequentialEvents(
      createTranscriptState(historyTaskId),
      historyEvents,
    );
    const otherState = applySequentialEvents(
      createTranscriptState(otherTaskId),
      otherEvents,
    );

    let height = 8000;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("conversation-scroll") ? height : 900;
      },
    );

    useTasksStore.setState({
      tasks: [
        {
          ...sampleTask,
          id: historyTaskId,
          status: "idle",
          lastEventSeq: historyState.lastSeq,
        },
        {
          ...sampleTask,
          id: otherTaskId,
          status: "idle",
          lastEventSeq: otherState.lastSeq,
        },
      ],
      ready: true,
    });
    useTranscriptStore.setState((store) => ({
      tasks: {
        ...store.tasks,
        [historyTaskId]: {
          ...historyState,
          loading: false,
          ready: true,
          error: null,
        },
        [otherTaskId]: {
          ...otherState,
          loading: false,
          ready: true,
          error: null,
        },
      },
    }));

    const { rerender } = render(
      <TooltipProvider>
        <ConversationView taskId={historyTaskId} />
      </TooltipProvider>,
    );
    const scroll = screen.getByTestId("conversation-scroll");
    await waitFor(() => expect(scroll.scrollTop).toBe(8000));

    // User deliberately scrolls up to historical position 1400.
    scroll.scrollTop = 7100;
    fireEvent.scroll(scroll);
    scroll.scrollTop = 1400;
    fireEvent.scroll(scroll);
    expect(screen.getByRole("button", { name: "回到底部" })).toBeTruthy();

    // Switch away to other task and back to history task.
    height = 700;
    rerender(
      <TooltipProvider>
        <ConversationView taskId={otherTaskId} />
      </TooltipProvider>,
    );
    await waitFor(() => expect(scroll.scrollTop).toBe(700));

    height = 8000;
    rerender(
      <TooltipProvider>
        <ConversationView taskId={historyTaskId} />
      </TooltipProvider>,
    );
    await waitFor(() => expect(scroll.scrollTop).toBe(1400));
    expect(screen.getByRole("button", { name: "回到底部" })).toBeTruthy();

    // Clicking scroll-to-bottom settles cleanly at bottom.
    fireEvent.click(screen.getByRole("button", { name: "回到底部" }));
    await waitFor(() => expect(scroll.scrollTop).toBe(8000));
    expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();

    // Verify immediate user takeover during the 2-frame restore window via wheel event.
    let nextRafId = 1;
    const rafQueue = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      rafQueue.delete(id);
    });

    height = 700;
    rerender(
      <TooltipProvider>
        <ConversationView taskId={otherTaskId} />
      </TooltipProvider>,
    );
    height = 8000;
    rerender(
      <TooltipProvider>
        <ConversationView taskId={historyTaskId} />
      </TooltipProvider>,
    );

    // Run only frame 1, then user wheels up before frame 2 arrives.
    const frame1 = [...rafQueue.entries()];
    rafQueue.clear();
    act(() => {
      for (const [, cb] of frame1) cb(performance.now());
    });
    expect(scroll.scrollTop).toBe(7100);

    fireEvent.wheel(scroll, { deltaY: -120 });
    scroll.scrollTop = 6950;
    fireEvent.scroll(scroll);

    // Any remaining frames must not pull scrollTop back to bottom.
    const remaining = [...rafQueue.entries()];
    rafQueue.clear();
    act(() => {
      for (const [, cb] of remaining) cb(performance.now());
    });
    expect(scroll.scrollTop).toBe(6950);
    expect(screen.getByRole("button", { name: "回到底部" })).toBeTruthy();
  });

  test("waits for transcript.ready before clearing restore, converges across multi-frame height changes, and ignores virtualizer height-shrink clamps", async () => {
    const taskId = "task-multipage-settle-clamp";
    const page1Events = makeTurnEvents(taskId, 8, 1, 1);
    const page1State = applySequentialEvents(
      createTranscriptState(taskId),
      page1Events,
    );
    const fullEvents = makeTurnEvents(taskId, 24, 9, page1State.lastSeq + 1);
    const fullState = applySequentialEvents(page1State, fullEvents);

    let nextRafId = 1;
    const rafQueue = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      rafQueue.delete(id);
    });
    const flushOneFrame = () => {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(performance.now());
    };

    let currentHeight = 4000;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("conversation-scroll")
          ? currentHeight
          : 900;
      },
    );

    useTasksStore.setState({
      tasks: [{ ...sampleTask, id: taskId, lastEventSeq: fullState.lastSeq }],
      ready: true,
    });
    // Start with partial page 1 (ready: false) to verify restoreRef is NOT cleared prematurely.
    useTranscriptStore.setState((store) => ({
      tasks: {
        ...store.tasks,
        [taskId]: { ...page1State, loading: false, ready: false, error: null },
      },
    }));

    render(
      <TooltipProvider>
        <ConversationView taskId={taskId} />
      </TooltipProvider>,
    );
    const scroll = screen.getByTestId("conversation-scroll");

    // Flush frames during partial page 1 load.
    act(() => flushOneFrame());
    act(() => flushOneFrame());
    expect(scroll.scrollTop).toBe(4000);

    // Full multi-page transcript finishes loading (ready: true) with larger height.
    currentHeight = 18_000;
    act(() => {
      useTranscriptStore.setState((store) => ({
        tasks: {
          ...store.tasks,
          [taskId]: { ...fullState, loading: false, ready: true, error: null },
        },
      }));
    });

    // Simulate virtualizer row measurement changing height across frames 1 -> 2 -> 3 -> 4.
    act(() => flushOneFrame());
    currentHeight = 21_000;
    act(() => flushOneFrame());
    currentHeight = 19_500;
    act(() => flushOneFrame());
    // Frame 4 sees stabilized 19_500 and completes bottom settle.
    act(() => flushOneFrame());

    expect(scroll.scrollTop).toBe(19_500);
    expect(
      screen.queryByRole("button", { name: /回到底部|条新内容/ }),
    ).toBeNull();

    // Simulate browser clamping scrollTop downward when a virtual row shrinks height
    // with NO user wheel/pointer/keyboard input: must stay in follow mode.
    scroll.scrollTop = 18_600;
    fireEvent.scroll(scroll);
    expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();

    currentHeight = 18_200;
    scroll.scrollTop = 17_200;
    fireEvent.scroll(scroll);
    expect(
      screen.queryByRole("button", { name: /回到底部|条新内容/ }),
    ).toBeNull();

    // Genuine manual upward scroll (height unchanged) must still exit follow mode immediately.
    scroll.scrollTop = 16_500;
    fireEvent.scroll(scroll);
    expect(screen.getByRole("button", { name: "回到底部" })).toBeTruthy();
  });
});

describe("WP-93 overlay auto-hiding ConversationScrollbar", () => {
  function setupScrollbarTask(
    taskId: string,
    scrollHeightRef: { value: number },
  ) {
    const events = makeTurnEvents(taskId, 24, 1, 1);
    const state = applySequentialEvents(createTranscriptState(taskId), events);
    useTasksStore.setState({
      tasks: [{ ...sampleTask, id: taskId, lastEventSeq: state.lastSeq }],
      ready: true,
    });
    useTranscriptStore.setState((store) => ({
      tasks: {
        ...store.tasks,
        [taskId]: { ...state, loading: false, ready: true, error: null },
      },
    }));
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("conversation-scroll")
          ? scrollHeightRef.value
          : 900;
      },
    );
    rectSpy?.mockImplementation(function (this: HTMLElement) {
      const isTrack = this.classList.contains("conversation-scrollbar");
      const isScroll = this.classList.contains("conversation-scroll");
      const top = isTrack ? 4 : 0;
      const height = isScroll ? 900 : isTrack ? 892 : 48;
      return {
        width: isTrack ? 16 : 760,
        height,
        top,
        left: isTrack ? 744 : 0,
        bottom: top + height,
        right: 760,
        x: isTrack ? 744 : 0,
        y: top,
        toJSON: () => ({}),
      };
    });
  }

  test("stays hidden at rest, fades in on scroll, auto-hides after idle delay, and stays visible while hovered", async () => {
    const taskId = "task-wp93-scrollbar-visibility";
    const heightRef = { value: 2700 };
    setupScrollbarTask(taskId, heightRef);

    render(
      <TooltipProvider>
        <ConversationView taskId={taskId} />
      </TooltipProvider>,
    );

    const scroll = screen.getByTestId("conversation-scroll");
    await waitFor(() => expect(scroll.scrollTop).toBe(2700));

    const scrollbar = screen.getByTestId("conversation-scrollbar");
    expect(scrollbar.getAttribute("data-visible")).toBe("false");

    // Use fake timeouts only so React and scroll events stay synchronous.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    // Scrolling reveals the overlay scrollbar immediately.
    scroll.scrollTop = 1200;
    fireEvent.scroll(scroll);
    expect(scrollbar.getAttribute("data-visible")).toBe("true");

    // Still visible before idle timeout elapses, then hides cleanly after 900ms.
    act(() => vi.advanceTimersByTime(600));
    expect(scrollbar.getAttribute("data-visible")).toBe("true");
    act(() => vi.advanceTimersByTime(400));
    expect(scrollbar.getAttribute("data-visible")).toBe("false");

    // Hovering the right-edge hotzone reveals immediately and hides on leave.
    fireEvent.mouseEnter(scrollbar);
    expect(scrollbar.getAttribute("data-visible")).toBe("true");
    expect(scrollbar.getAttribute("data-hovered")).toBe("true");

    // Scrolling while hovered keeps the scrollbar visible past the scroll timeout until mouse leaves.
    scroll.scrollTop = 1000;
    fireEvent.scroll(scroll);
    act(() => vi.advanceTimersByTime(1200));
    expect(scrollbar.getAttribute("data-visible")).toBe("true");

    fireEvent.mouseLeave(scrollbar);
    expect(scrollbar.getAttribute("data-hovered")).toBe("false");
    expect(scrollbar.getAttribute("data-visible")).toBe("false");
  });

  test("thumb drag and track click update scrollTop proportionally and upward drag exits auto-follow without snapping back", async () => {
    const taskId = "task-wp93-scrollbar-drag";
    const observers = new Map<Element, ResizeObserverCallback>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(target: Element) {
          observers.set(target, this.callback);
        }
        unobserve(target: Element) {
          observers.delete(target);
        }
        disconnect() {}
      },
    );

    const heightRef = { value: 2700 };
    setupScrollbarTask(taskId, heightRef);

    render(
      <TooltipProvider>
        <ConversationView taskId={taskId} />
      </TooltipProvider>,
    );

    const scroll = screen.getByTestId("conversation-scroll");
    await waitFor(() => expect(scroll.scrollTop).toBe(2700));

    // Align at browser bottom edge (maxScrollTop = 2700 - 900 = 1800).
    scroll.scrollTop = 1800;
    fireEvent.scroll(scroll);
    expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();

    const scrollbar = screen.getByTestId("conversation-scrollbar");
    const thumb = screen.getByTestId("conversation-scrollbar-thumb");
    // thumbHeight = round((900 / 2700) * 892) = 297; maxThumbTop = 892 - 297 = 595.
    expect(thumb.style.height).toBe("297px");

    // Drag thumb upward by half of maxThumbTop (~297.5px) -> scrollTop should move to ~900 and exit follow mode.
    fireEvent.pointerDown(thumb, { button: 0, pointerId: 1, clientY: 600 });
    expect(scrollbar.getAttribute("data-dragging")).toBe("true");
    expect(scrollbar.getAttribute("data-visible")).toBe("true");

    fireEvent.pointerMove(window, { pointerId: 1, clientY: 302.5 });
    expect(Math.round(scroll.scrollTop)).toBe(900);
    expect(screen.getByRole("button", { name: "回到底部" })).toBeTruthy();

    fireEvent.pointerUp(window, { pointerId: 1, clientY: 302.5 });
    expect(scrollbar.getAttribute("data-dragging")).toBe("false");

    // Streaming height growth while unfollowed must NOT pull scrollTop back to bottom.
    heightRef.value = 3100;
    act(() => observers.get(scroll)?.([], {} as ResizeObserver));
    expect(Math.round(scroll.scrollTop)).toBe(900);
    expect(screen.getByRole("button", { name: "回到底部" })).toBeTruthy();

    // Clicking near the top of the track jumps cleanly toward the top.
    fireEvent.pointerDown(scrollbar, { button: 0, pointerId: 2, clientY: 10 });
    expect(scroll.scrollTop).toBe(0);
    expect(screen.getByRole("button", { name: "回到底部" })).toBeTruthy();

    // Clicking near the bottom of the track scrolls to the bottom and re-engages auto-follow.
    fireEvent.pointerDown(scrollbar, { button: 0, pointerId: 3, clientY: 890 });
    expect(scroll.scrollTop).toBe(2200);
    expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();
  });

  test("does not render overlay scrollbar when content does not overflow", async () => {
    const taskId = "task-wp93-scrollbar-no-overflow";
    const heightRef = { value: 600 };
    setupScrollbarTask(taskId, heightRef);

    render(
      <TooltipProvider>
        <ConversationView taskId={taskId} />
      </TooltipProvider>,
    );

    const scroll = screen.getByTestId("conversation-scroll");
    await waitFor(() => expect(scroll.scrollTop).toBe(600));
    expect(screen.queryByTestId("conversation-scrollbar")).toBeNull();
  });
});

describe("WP-96 single hibernated session notice", () => {
  test("renders the hibernated notice once when ConversationView and Composer are mounted together", () => {
    seedTranscript(makeBaseEvents(), "disconnected");
    useUiStore.setState({ selectedTaskId: TASK_ID, view: "main" });

    const { container } = render(
      <TooltipProvider>
        <ConversationView taskId={TASK_ID} />
        <Composer />
      </TooltipProvider>,
    );

    const notices = screen.getAllByText("会话已休眠，发送消息将自动恢复。");
    expect(notices).toHaveLength(1);
    expect(container.querySelector(".conversation-session-banner")).toBeNull();
    expect(notices[0].getAttribute("role")).toBe("status");
  });

  test("retains the hibernated banner in compact ConversationView without Composer", () => {
    seedTranscript(makeBaseEvents(), "disconnected");
    useUiStore.setState({ selectedTaskId: TASK_ID, view: "compare" });

    const { container } = render(
      <TooltipProvider>
        <ConversationView taskId={TASK_ID} compact />
      </TooltipProvider>,
    );

    const notices = screen.getAllByText("会话已休眠，发送消息将自动恢复。");
    expect(notices).toHaveLength(1);
    expect(
      container.querySelector(".conversation-session-banner"),
    ).toBeTruthy();
  });
});

describe("WP-98 in-conversation find bar", () => {
  const FIND_TASK_ID = "task-find-wp98";

  function findEvent(
    seq: number,
    event: TaskEvent,
    taskId = FIND_TASK_ID,
    turnId = "turn-1",
  ): TaskEventEnvelope {
    return { taskId, turnId, seq, ts: 1_700_000_000_000 + seq, event };
  }

  function findTask(id: string, title = "会话内查找"): Task {
    return { ...sampleTask, id, title, status: "idle" };
  }

  function seedFindTask(events: TaskEventEnvelope[], task: Task) {
    const folded = applySequentialEvents(
      createTranscriptState(task.id),
      events,
    );
    useTasksStore.setState((state) => ({
      tasks: [
        ...state.tasks.filter(({ id }) => id !== task.id),
        { ...task, lastEventSeq: folded.lastSeq },
      ],
      ready: true,
    }));
    useTranscriptStore.setState((state) => ({
      tasks: {
        ...state.tasks,
        [task.id]: { ...folded, loading: false, ready: true, error: null },
      },
    }));
  }

  function findEvents(taskId = FIND_TASK_ID): TaskEventEnvelope[] {
    return [
      findEvent(
        1,
        {
          type: "turnStarted",
          turnId: "turn-1",
          content: [{ text: { text: "第一轮 Needle alpha 提示" } }],
        },
        taskId,
      ),
      findEvent(
        2,
        {
          type: "reasoningDelta",
          itemId: "r-1",
          text: "thinking about needle beta",
        },
        taskId,
      ),
      findEvent(
        3,
        { type: "reasoningDone", itemId: "r-1", durationMs: 900 },
        taskId,
      ),
      findEvent(
        4,
        {
          type: "toolCallStarted",
          itemId: "t-1",
          kind: "execute",
          title: "pnpm test",
          input: { CommandLine: "pnpm test" },
          locations: [],
        },
        taskId,
      ),
      findEvent(
        5,
        {
          type: "toolCallUpdated",
          itemId: "t-1",
          status: "completed",
          title: null,
          output: {
            terminal: { output: "needle gamma output", exitCode: 0 },
          },
          locations: null,
        },
        taskId,
      ),
      findEvent(
        6,
        {
          type: "messageDelta",
          itemId: "m-1",
          text: "Agent reply with needle delta",
        },
        taskId,
      ),
      findEvent(7, { type: "messageDone", itemId: "m-1" }, taskId),
    ];
  }

  function openFindBar(): KeyboardEvent {
    const event = new KeyboardEvent("keydown", {
      key: "f",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(event);
    });
    return event;
  }

  function findInput(): HTMLInputElement {
    return within(screen.getByTestId("conversation-find-bar")).getByRole(
      "textbox",
    ) as HTMLInputElement;
  }

  function countText(): string | null {
    return screen.getByTestId("conversation-find-count").textContent;
  }

  test("Ctrl+F opens the bar, focuses the input, and Esc closes it with cleared highlights", async () => {
    seedFindTask(findEvents(), findTask(FIND_TASK_ID));
    const { container } = render(
      <TooltipProvider>
        <ConversationView taskId={FIND_TASK_ID} />
      </TooltipProvider>,
    );

    const shortcut = openFindBar();
    expect(shortcut.defaultPrevented).toBe(true);
    const input = findInput();
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: "needle" } });
    await waitFor(() => expect(countText()).toBe("1 / 4"));
    // Plain-text surfaces render <mark> hits; Markdown bodies are painted
    // through the CSS Custom Highlight API instead.
    expect(
      container.querySelectorAll("mark.conversation-find-mark").length,
    ).toBe(1);
    expect(
      container.querySelector('mark.conversation-find-mark[data-active="true"]')
        ?.textContent,
    ).toBe("Needle");

    // Re-pressing the shortcut focuses and re-selects the existing query.
    input.blur();
    openFindBar();
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("conversation-find-bar")).toBeNull();
    expect(
      container.querySelectorAll("mark.conversation-find-mark"),
    ).toHaveLength(0);
    expect(input.getAttribute("aria-label")).toBeTruthy();
  });

  test("Enter / Shift+Enter cycle matches, auto-expand folded steps, and wrap around", async () => {
    seedFindTask(findEvents(), findTask(FIND_TASK_ID));
    const { container } = render(
      <TooltipProvider>
        <ConversationView taskId={FIND_TASK_ID} />
      </TooltipProvider>,
    );
    openFindBar();
    const input = findInput();
    fireEvent.change(input, { target: { value: "needle" } });
    await waitFor(() => expect(countText()).toBe("1 / 4"));

    const activeRow = () =>
      container
        .querySelector('.conversation-row-content[data-find-active="true"]')
        ?.closest(".conversation-row")
        ?.getAttribute("data-index");

    expect(activeRow()).toBe("0");
    const groupToggle = () =>
      container.querySelector(".conversation-activity-group-toggle");
    expect(groupToggle()?.getAttribute("aria-expanded")).toBe("false");

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(countText()).toBe("2 / 4"));
    expect(activeRow()).toBe("1");
    await waitFor(() =>
      expect(groupToggle()?.getAttribute("aria-expanded")).toBe("true"),
    );
    await waitFor(() =>
      expect(screen.getByText(/thinking about needle beta/)).toBeTruthy(),
    );

    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    await waitFor(() => expect(countText()).toBe("1 / 4"));
    expect(activeRow()).toBe("0");

    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    await waitFor(() => expect(countText()).toBe("4 / 4"));
    expect(activeRow()).toBe("2");

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(countText()).toBe("1 / 4"));
    expect(activeRow()).toBe("0");

    // The step buttons mirror the keyboard behaviour.
    fireEvent.click(
      screen.getByRole("button", { name: /上一个匹配|Previous match/ }),
    );
    await waitFor(() => expect(countText()).toBe("4 / 4"));
    fireEvent.click(
      screen.getByRole("button", { name: /下一个匹配|Next match/ }),
    );
    await waitFor(() => expect(countText()).toBe("1 / 4"));
  });

  test("toggles case sensitivity and matches CJK / regex metacharacters safely", async () => {
    seedFindTask(findEvents(), findTask(FIND_TASK_ID));
    render(
      <TooltipProvider>
        <ConversationView taskId={FIND_TASK_ID} />
      </TooltipProvider>,
    );
    openFindBar();
    const input = findInput();

    fireEvent.change(input, { target: { value: "Needle" } });
    await waitFor(() => expect(countText()).toBe("1 / 4"));

    const caseToggle = screen.getByRole("button", {
      name: /区分大小写|Match case/,
    });
    expect(caseToggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(caseToggle);
    expect(caseToggle.getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(countText()).toBe("1 / 1"));

    fireEvent.change(input, { target: { value: ".*+?[]()" } });
    await waitFor(() => expect(countText()).toBe("0 / 0"));

    fireEvent.change(input, { target: { value: "第一轮" } });
    await waitFor(() => expect(countText()).toBe("1 / 1"));

    fireEvent.change(input, { target: { value: "" } });
    await waitFor(() => expect(countText()).toBe("0 / 0"));
  });

  test("finds hits in unmounted virtual rows and jumps away from the bottom", async () => {
    const taskId = "task-find-virtual";
    const events: TaskEventEnvelope[] = [];
    let seq = 1;
    for (let turn = 1; turn <= 40; turn += 1) {
      const turnId = `turn-${turn}`;
      const ts = 1_700_000_000_000 + turn * 60_000;
      events.push({
        taskId,
        turnId,
        seq: seq++,
        ts,
        event: {
          type: "turnStarted",
          turnId,
          content: [{ text: { text: `第 ${turn} 轮问题` } }],
        },
      });
      events.push({
        taskId,
        turnId,
        seq: seq++,
        ts: ts + 1000,
        event: {
          type: "messageDelta",
          itemId: `msg-${turn}`,
          text: `第 ${turn} 轮回答 needle-${turn}`,
        },
      });
      events.push({
        taskId,
        turnId,
        seq: seq++,
        ts: ts + 1500,
        event: { type: "messageDone", itemId: `msg-${turn}` },
      });
      events.push({
        taskId,
        turnId,
        seq: seq++,
        ts: ts + 2000,
        event: {
          type: "turnCompleted",
          turnId,
          stopReason: "endTurn",
          usage: null,
          durationMs: 2000,
        },
      });
    }
    seedFindTask(events, findTask(taskId, "长会话查找"));

    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("conversation-scroll") ? 9_000 : 900;
      },
    );
    // jsdom has no layout, so virtual rows would all measure 0px and never
    // virtualize; give them a stable measured height.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("conversation-scroll") ? 900 : 48;
      },
    );
    // jsdom has no `Element.scrollTo`, so the virtualizer's scroll requests
    // would be silent no-ops; forward them to `scrollTop` for assertions.
    Object.defineProperty(Element.prototype, "scrollTo", {
      configurable: true,
      writable: true,
      value(this: HTMLElement, options?: ScrollToOptions) {
        this.scrollTop = options?.top ?? 0;
      },
    });

    try {
      const { container } = render(
        <TooltipProvider>
          <ConversationView taskId={taskId} />
        </TooltipProvider>,
      );
      const scroll = screen.getByTestId("conversation-scroll");
      await waitFor(() => expect(scroll.scrollTop).toBeGreaterThan(1_000));

      // 40 hits were indexed from the whole loaded transcript.
      openFindBar();
      const input = findInput();
      fireEvent.change(input, { target: { value: "needle" } });
      await waitFor(() => expect(countText()).toBe("1 / 40"));

      const active = container.querySelector(
        '.conversation-row-content[data-find-active="true"]',
      );
      expect(active).not.toBeNull();
      expect(
        active?.closest(".conversation-row")?.getAttribute("data-index"),
      ).toBe("1");
      // The first hit is far above the bottom: the jump leaves auto-follow.
      await waitFor(() => expect(scroll.scrollTop).toBeLessThan(500));
      expect(
        screen.queryByRole("button", { name: /回到底部|Jump to bottom/ }),
      ).not.toBeNull();

      // Jumping to the previous hit wraps to the last agent reply.
      fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
      await waitFor(() => expect(countText()).toBe("40 / 40"));
      await waitFor(() => expect(scroll.scrollTop).toBeGreaterThan(3_000));
      // jsdom never emits scroll events for programmatic offsets; notify the
      // virtualizer like a real browser would so the target row mounts.
      fireEvent.scroll(scroll);
      await waitFor(() => {
        const activeContent = container.querySelector(
          '.conversation-row-content[data-find-active="true"]',
        );
        expect(activeContent?.textContent).toContain("needle-40");
      });
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollTo");
    }
  });

  test("resets find state when switching tasks instead of leaking matches", async () => {
    const taskA = "task-find-switch-a";
    const taskB = "task-find-switch-b";
    seedFindTask(findEvents(taskA), findTask(taskA, "任务 A"));
    seedFindTask(
      [
        findEvent(
          1,
          {
            type: "turnStarted",
            turnId: "turn-1",
            content: [{ text: { text: "haystack only text" } }],
          },
          taskB,
        ),
        findEvent(
          2,
          { type: "messageDelta", itemId: "m-b", text: "another reply" },
          taskB,
        ),
        findEvent(3, { type: "messageDone", itemId: "m-b" }, taskB),
      ],
      findTask(taskB, "任务 B"),
    );

    const { container, rerender } = render(
      <TooltipProvider>
        <ConversationView taskId={taskA} />
      </TooltipProvider>,
    );
    openFindBar();
    const input = findInput();
    fireEvent.change(input, { target: { value: "needle" } });
    await waitFor(() => expect(countText()).toBe("1 / 4"));
    expect(
      container.querySelectorAll("mark.conversation-find-mark").length,
    ).toBeGreaterThan(0);

    rerender(
      <TooltipProvider>
        <ConversationView taskId={taskB} />
      </TooltipProvider>,
    );
    await waitFor(() =>
      expect(screen.queryByTestId("conversation-find-bar")).toBeNull(),
    );
    expect(
      container.querySelectorAll("mark.conversation-find-mark"),
    ).toHaveLength(0);

    openFindBar();
    const nextInput = findInput();
    expect(nextInput.value).toBe("");
    fireEvent.change(nextInput, { target: { value: "needle" } });
    await waitFor(() => expect(countText()).toBe("0 / 0"));
    fireEvent.change(nextInput, { target: { value: "haystack" } });
    await waitFor(() => expect(countText()).toBe("1 / 1"));
  });

  test("leaves Ctrl+F alone for compact views and open modal dialogs", () => {
    seedFindTask(findEvents(), findTask(FIND_TASK_ID));
    const { rerender } = render(
      <TooltipProvider>
        <ConversationView taskId={FIND_TASK_ID} compact />
      </TooltipProvider>,
    );
    expect(openFindBar().defaultPrevented).toBe(false);
    expect(screen.queryByTestId("conversation-find-bar")).toBeNull();

    rerender(
      <TooltipProvider>
        <ConversationView taskId={FIND_TASK_ID} />
      </TooltipProvider>,
    );

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    try {
      expect(openFindBar().defaultPrevented).toBe(false);
      expect(screen.queryByTestId("conversation-find-bar")).toBeNull();
    } finally {
      dialog.remove();
    }

    expect(openFindBar().defaultPrevented).toBe(true);
    expect(screen.getByTestId("conversation-find-bar")).toBeTruthy();
  });
});

describe("ConversationView auto-mark-read", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSettingsStore.setState((state) => ({
      ...state,
      ready: true,
      settings: {
        ...state.settings,
        locale: "zh-CN",
        conversationDensity: "compact",
      },
    }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function seedReadTask(task: Task) {
    useTasksStore.setState({ tasks: [task], ready: true });
    useUiStore.setState({
      view: "main",
      selectedTaskId: task.id,
      pendingScrollTarget: null,
    });
    const transcript = applySequentialEvents(
      { ...createTranscriptState(task.id), ready: true },
      makeBaseEvents().map((env) => ({ ...env, taskId: task.id })),
    );
    useTranscriptStore.setState({ tasks: { [task.id]: transcript } });
  }

  test("marks the active conversation read immediately when focused in the foreground", async () => {
    const unreadTask: Task = {
      ...sampleTask,
      id: "task-auto-read-fg",
      status: "idle",
      unread: false,
    };
    seedReadTask(unreadTask);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const updateSpy = vi
      .spyOn(api, "taskUpdate")
      .mockImplementation(async (id, patch) => ({
        ...unreadTask,
        id,
        unread: patch.unread ?? false,
        updatedAt: unreadTask.updatedAt + 2,
      }));

    render(
      <TooltipProvider>
        <ConversationView />
      </TooltipProvider>,
    );
    expect(updateSpy).not.toHaveBeenCalled();

    // Task completes while the user is actively viewing it in a focused window.
    act(() => {
      useTasksStore.getState().upsert({
        ...unreadTask,
        unread: true,
        updatedAt: unreadTask.updatedAt + 1,
      });
    });

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith("task-auto-read-fg", {
        unread: false,
      });
    });
    expect(useTasksStore.getState().tasks[0]?.unread).toBe(false);
  });

  test("keeps unread while unfocused and marks read on wheel interaction or window focus", async () => {
    const taskId = "task-auto-read-bg";
    const baseTask: Task = {
      ...sampleTask,
      id: taskId,
      status: "idle",
      unread: true,
    };
    seedReadTask(baseTask);
    let focused = false;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    const updateSpy = vi
      .spyOn(api, "taskUpdate")
      .mockImplementation(async (id, patch) => ({
        ...baseTask,
        id,
        unread: patch.unread ?? false,
        updatedAt: baseTask.updatedAt + 10,
      }));

    const { container } = render(
      <TooltipProvider>
        <ConversationView />
      </TooltipProvider>,
    );

    // Programmatic scroll while unfocused must NOT clear the unread dot.
    const scroller = screen.getByTestId("conversation-scroll");
    fireEvent.scroll(scroller);
    expect(updateSpy).not.toHaveBeenCalled();

    // User wheeling over the conversation clears unread immediately.
    const root = container.querySelector(".conversation-view") as HTMLElement;
    fireEvent.wheel(root);
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith(taskId, { unread: false });
    });

    // Next turn finishes while unfocused again; returning window focus clears unread.
    updateSpy.mockClear();
    act(() => {
      useTasksStore.getState().upsert({
        ...baseTask,
        unread: true,
        updatedAt: baseTask.updatedAt + 20,
        lastEventSeq: baseTask.lastEventSeq + 1,
      });
    });
    expect(updateSpy).not.toHaveBeenCalled();

    focused = true;
    fireEvent(window, new Event("focus"));
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith(taskId, { unread: false });
    });
  });

  test("does not auto-mark-read in compact compare columns or non-main views", () => {
    const taskId = "task-auto-read-guard";
    const unreadTask: Task = {
      ...sampleTask,
      id: taskId,
      status: "idle",
      unread: true,
    };
    seedReadTask(unreadTask);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const updateSpy = vi.spyOn(api, "taskUpdate");

    const { rerender } = render(
      <TooltipProvider>
        <ConversationView taskId={taskId} compact />
      </TooltipProvider>,
    );
    expect(updateSpy).not.toHaveBeenCalled();

    act(() => {
      useUiStore.setState({ view: "board" });
    });
    rerender(
      <TooltipProvider>
        <ConversationView />
      </TooltipProvider>,
    );
    expect(updateSpy).not.toHaveBeenCalled();
  });

  test("expanding a collapsed user message in mid-history preserves scroll position without resetting virtualizer cache", async () => {
    const taskId = "task-expand-preserves-scroll";
    const events: TaskEventEnvelope[] = [];
    let seq = 1;
    for (let turn = 1; turn <= 12; turn += 1) {
      const turnId = `turn-expand-${turn}`;
      const text =
        turn === 6
          ? Array.from(
              { length: 24 },
              (_, line) => `第 6 轮长消息 SQL 行 ${line + 1}`,
            ).join("\n")
          : `第 ${turn} 轮提问`;
      events.push({
        taskId,
        seq: seq++,
        ts: 1_000 + seq * 10,
        turnId,
        event: {
          type: "turnStarted",
          turnId,
          content: [{ text: { text } }],
        },
      });
      events.push({
        taskId,
        seq: seq++,
        ts: 1_000 + seq * 10,
        turnId,
        event: {
          type: "messageDone",
          itemId: `msg-${turn}`,
          text: `第 ${turn} 轮回复内容`,
        },
      });
      events.push({
        taskId,
        seq: seq++,
        ts: 1_000 + seq * 10,
        turnId,
        event: {
          type: "turnCompleted",
          turnId,
          stopReason: "endTurn",
          durationMs: 100,
        },
      });
    }

    const baseTask: Task = {
      ...sampleTask,
      id: taskId,
      status: "idle",
      unread: false,
      lastEventSeq: seq - 1,
    };
    useTasksStore.setState({ tasks: [baseTask], ready: true });
    useUiStore.setState({ view: "main", selectedTaskId: taskId });
    const state = applySequentialEvents(createTranscriptState(taskId), events);
    useTranscriptStore.setState({
      tasks: { [taskId]: { ...state, ready: true, loading: false } },
    });
    vi.spyOn(api, "taskEvents").mockImplementation(async (_id, afterSeq) =>
      events.filter((event) => event.seq > afterSeq),
    );

    // Simulate a scrolled-up long conversation where historical rows have large measured heights.
    let virtualScrollHeight = 6000;
    const observers: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private callback: ResizeObserverCallback) {
          observers.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        if (this.classList.contains("conversation-scroll")) return 600;
        if (this.classList.contains("conversation-user-body")) return 140;
        return 100;
      },
    );
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        if (this.classList.contains("conversation-scroll")) {
          return virtualScrollHeight;
        }
        if (this.classList.contains("conversation-user-body")) return 1200;
        return 100;
      },
    );
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.classList.contains("conversation-scroll")) {
          return new DOMRect(0, 0, 800, 600);
        }
        if (this.classList.contains("conversation-user-body")) {
          const expanded = this.getAttribute("data-expanded") === "true";
          return new DOMRect(0, 200, 420, expanded ? 1200 : 140);
        }
        if (this.classList.contains("conversation-row")) {
          const hasExpanded = Boolean(
            this.querySelector('.conversation-user-body[data-expanded="true"]'),
          );
          return new DOMRect(0, 180, 800, hasExpanded ? 1240 : 180);
        }
        return new DOMRect(0, 0, 800, 100);
      },
    );

    render(
      <TooltipProvider>
        <ConversationView taskId={taskId} />
      </TooltipProvider>,
    );

    const scroll = screen.getByTestId("conversation-scroll");
    // Wait for initial bottom settle, then scroll up into the middle of the conversation.
    await waitFor(() => expect(scroll.scrollTop).toBeGreaterThan(0));
    fireEvent.wheel(scroll);
    scroll.scrollTop = 2400;
    fireEvent.scroll(scroll);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "回到底部" })).toBeTruthy();
    });

    const expandBtns = screen.getAllByRole("button", { name: "展开全部" });
    expect(expandBtns.length).toBeGreaterThan(0);

    // Click "展开全部" and fire ResizeObserver as the expanded bubble grows.
    virtualScrollHeight = 7060;
    fireEvent.click(expandBtns[0]);
    act(() => {
      for (const cb of observers) {
        cb([], {} as ResizeObserver);
      }
    });
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => requestAnimationFrame(resolve));

    // Must remain anchored near 2400 (NOT jumped to bottom 7060!) and keep "回到底部" visible.
    expect(scroll.scrollTop).toBe(2400);
    expect(screen.getByRole("button", { name: "回到底部" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "收起消息" })).toBeTruthy();
  });
});
