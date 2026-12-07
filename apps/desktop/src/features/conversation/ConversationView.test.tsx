import type { Task, TaskEventEnvelope } from "@braid/protocol-ts";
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
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import {
  applySequentialEvents,
  createTranscriptState,
  useTranscriptStore,
} from "../../stores/transcript";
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

function seedTranscript(events: TaskEventEnvelope[]) {
  const folded = applySequentialEvents(createTranscriptState(TASK_ID), events);
  useTasksStore.setState({
    tasks: [{ ...sampleTask, lastEventSeq: folded.lastSeq }],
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
  localStorage.clear();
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
        {
          ...base,
          seq: 2,
          ts: 1100,
          event: { type: "messageDone", itemId: "msg-stream" },
        },
      ]);
    });

    expect(
      container.querySelector(".conversation-message-actions"),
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
