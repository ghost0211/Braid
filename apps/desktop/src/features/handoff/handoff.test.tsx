import type { HandoffPreview, ProviderInfo, Task } from "@braid/protocol-ts";
import {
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
import { createMockApi } from "../../lib/ipc/mock";
import { usePinnedContextStore } from "../../stores/pinned-context";
import { useProvidersStore } from "../../stores/providers";
import { useTasksStore } from "../../stores/tasks";
import {
  applySequentialEvents,
  createTranscriptState,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { InfoPanel } from "../changes/InfoPanel";
import { clearProviderModelsCache } from "../composer/options";
import { ConversationHeader } from "../conversation/ConversationHeader";
import { ConversationView } from "../conversation/ConversationView";
import {
  defaultProviderConfig,
  useProviderConfigsStore,
} from "../settings/provider-meta";
import { HandoffDialog } from "./HandoffDialog";
import {
  buildHandoffSummary,
  DEFAULT_HANDOFF_SELECTION,
  estimateTokens,
  sanitizeMarkdownFilename,
} from "./handoff-builder";

const originalSummary = "## 原任务目标\n\n完成登录方案\n\n## 补充说明";
const preview: HandoffPreview = {
  title: "登录方案 · 转交",
  summary: originalSummary,
  changedFiles: ["src/login.ts"],
  hasWorktree: true,
  canCreateWorktree: true,
};
const source: Task = {
  id: "handoff-source",
  workspaceId: "handoff-workspace",
  title: "登录方案",
  provider: "agy",
  model: null,
  mode: null,
  effort: null,
  approvalPolicy: "ask",
  status: "idle",
  unread: false,
  cwd: "D:/示例 工作树",
  worktree: {
    path: "D:/示例 工作树",
    branch: "braid/login",
    baseBranch: "main",
    baseCommit: "12345678",
  },
  providerSessionId: "source-session",
  diffStats: { files: 1, additions: 5, deletions: 0 },
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 2,
  lastEventSeq: 0,
};

function provider(id: string, displayName: string): ProviderInfo {
  return {
    id,
    displayName,
    status: "ready",
    version: null,
    executable: null,
    capabilities: {
      loadSession: true,
      setModel: true,
      setMode: false,
      images: false,
      slashCommands: false,
      plan: true,
      usage: false,
    },
    statusDetail: null,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearProviderModelsCache();
  usePinnedContextStore.setState({ byTask: {} });
  usePinnedContextStore.persist.clearStorage();
  localStorage.clear();
  useProviderConfigsStore.setState(useProviderConfigsStore.getInitialState());
  useProvidersStore.setState(useProvidersStore.getInitialState());
  useTasksStore.setState(useTasksStore.getInitialState());
  useTranscriptStore.setState(useTranscriptStore.getInitialState());
  useUiStore.setState(useUiStore.getInitialState());
  useWorkspacesStore.setState(useWorkspacesStore.getInitialState());
});

test("opens from the header, edits the preview, switches provider options and navigates both ways", async () => {
  const providers = [
    provider("agy", "Antigravity"),
    provider("codex", "Codex"),
    provider("opencode", "OpenCode"),
    provider("pi", "Pi"),
    provider("mock", "Mock"),
    provider("claude", "Disabled provider"),
    provider("ssh:host-a:codex", "Remote Codex"),
  ];
  useProvidersStore.setState({ providers });
  useProviderConfigsStore.setState({
    loaded: Object.fromEntries(providers.map(({ id }) => [id, true])),
    configs: {
      claude: { ...defaultProviderConfig, enabled: false },
      pi: { ...defaultProviderConfig, disabledModels: ["hidden"] },
    },
  });
  useTasksStore.setState({ tasks: [source], ready: true });
  useUiStore.getState().selectTask(source.id);

  const generate = vi
    .spyOn(api, "taskHandoffPreview")
    .mockResolvedValueOnce(preview)
    .mockResolvedValue({
      ...preview,
      summary: `${originalSummary}\n补充仓库改动`,
    });
  vi.spyOn(api, "providerModels").mockImplementation(async (id) =>
    id === "pi"
      ? [
          { id: "hidden", displayName: "Hidden", isDefault: true, efforts: [] },
          {
            id: "pi-fast",
            displayName: "Pi Fast",
            isDefault: false,
            efforts: ["low"],
          },
          {
            id: "pi-deep",
            displayName: "Pi Deep",
            isDefault: false,
            efforts: ["medium", "high"],
          },
        ]
      : [],
  );
  const edited = `${originalSummary}\n请先补登录回归测试。`;
  const child: Task = {
    ...source,
    id: "handoff-child",
    title: "登录回归测试",
    provider: "pi",
    parent: { taskId: source.id, kind: "handoff", turnId: "turn-1" },
  };
  const handoff = vi.spyOn(api, "taskHandoff").mockResolvedValue(child);

  render(
    <TooltipProvider>
      <ConversationHeader />
      <InfoPanel />
    </TooltipProvider>,
  );
  fireEvent.keyDown(screen.getByRole("button", { name: "更多任务操作" }), {
    key: "Enter",
  });
  fireEvent.click(await screen.findByRole("menuitem", { name: "转交给…" }));
  const dialog = within(await screen.findByRole("dialog", { name: "转交给…" }));
  const summary = dialog.getByRole("textbox", {
    name: "交接说明",
  }) as HTMLTextAreaElement;
  await waitFor(() => expect(summary.value).toBe(originalSummary));
  expect(generate).toHaveBeenCalledWith(source.id);
  expect(dialog.getByRole("textbox", { name: "新任务标题" })).toHaveProperty(
    "value",
    preview.title,
  );
  const target = dialog.getByRole("combobox", { name: "目标 Provider" });
  expect(
    within(target)
      .getAllByRole("option")
      .map((option) => option.textContent),
  ).toEqual(["Antigravity", "Codex", "OpenCode", "Pi", "Mock"]);
  fireEvent.change(target, { target: { value: "pi" } });
  await dialog.findByRole("option", { name: "Pi Deep" });
  expect(dialog.queryByRole("option", { name: "Hidden" })).toBeNull();
  fireEvent.change(dialog.getByRole("combobox", { name: "模型" }), {
    target: { value: "pi-deep" },
  });
  fireEvent.change(dialog.getByRole("combobox", { name: "思考档位" }), {
    target: { value: "high" },
  });
  fireEvent.change(dialog.getByRole("combobox", { name: "权限策略" }), {
    target: { value: "autoEdit" },
  });
  fireEvent.change(dialog.getByRole("combobox", { name: "工作目录" }), {
    target: { value: "newWorktree" },
  });
  fireEvent.click(dialog.getByRole("button", { name: "重新生成" }));
  await waitFor(() => expect(summary.value).toContain("补充仓库改动"));
  fireEvent.change(summary, { target: { value: edited } });
  fireEvent.change(dialog.getByRole("textbox", { name: "新任务标题" }), {
    target: { value: child.title },
  });
  fireEvent.click(dialog.getByRole("button", { name: "转交并打开" }));
  await screen.findByRole("heading", { name: child.title });
  expect(useUiStore.getState().selectedTaskId).toBe(child.id);
  expect(handoff).toHaveBeenCalledExactlyOnceWith({
    sourceTaskId: source.id,
    targetProvider: "pi",
    model: "pi-deep",
    effort: "high",
    approvalPolicy: "autoEdit",
    worktreeMode: "newWorktree",
    title: child.title,
    handoffPrompt: edited,
  });
  fireEvent.click(
    within(screen.getByRole("banner")).getByRole("button", {
      name: "转交自 登录方案",
    }),
  );
  expect(useUiStore.getState().selectedTaskId).toBe(source.id);
  fireEvent.click(
    within(screen.getByRole("banner")).getByRole("button", {
      name: "已转交至 登录回归测试",
    }),
  );
  expect(useUiStore.getState().selectedTaskId).toBe(child.id);
  fireEvent.click(
    within(screen.getByRole("region", { name: "任务信息" })).getByRole(
      "button",
      { name: "转交自 登录方案" },
    ),
  );
  expect(useUiStore.getState().selectedTaskId).toBe(source.id);
});

test("filters SSH targets to the same host and disables transfer during an active turn", async () => {
  useProvidersStore.setState({
    providers: [
      provider("ssh:host-a:agy", "Remote Antigravity"),
      provider("ssh:host-a:codex", "Remote Codex"),
      provider("ssh:host-b:codex", "Other Host Codex"),
      provider("codex", "Local Codex"),
    ],
  });
  vi.spyOn(api, "taskHandoffPreview").mockResolvedValue({
    ...preview,
    canCreateWorktree: false,
  });
  render(
    <HandoffDialog
      task={{ ...source, provider: "ssh:host-a:agy", status: "running" }}
      onClose={vi.fn()}
    />,
  );
  expect(
    (await screen.findAllByRole("option")).some(
      ({ textContent }) => textContent === "Remote Codex",
    ),
  ).toBe(true);
  expect(screen.queryByRole("option", { name: "Other Host Codex" })).toBeNull();
  expect(screen.queryByRole("option", { name: "Local Codex" })).toBeNull();
  expect(
    screen.queryByRole("option", { name: "新建独立 Worktree" }),
  ).toBeNull();
  expect(screen.getByRole("button", { name: "转交并打开" })).toHaveProperty(
    "disabled",
    true,
  );
});

test("the web mock preserves the prompt and lineage on scratch handoff and fork", async () => {
  const mock = createMockApi({ speed: 1000 });
  const root = await mock.taskCreate({
    workspaceId: "__scratch__",
    provider: "agy",
    approvalPolicy: "ask",
    title: "自由聊天",
    useWorktree: false,
    initialPrompt: [],
  });
  const generated = await mock.taskHandoffPreview(root.id);
  expect(generated.summary).not.toContain("## 当前代码改动");
  expect(generated.canCreateWorktree).toBe(false);
  const child = await mock.taskHandoff({
    sourceTaskId: root.id,
    targetProvider: "mock",
    approvalPolicy: "ask",
    handoffPrompt: "这是一条编辑后的交接说明",
  });
  expect(child.cwd).toBe(root.cwd);
  expect(child.parent).toEqual({
    taskId: root.id,
    kind: "handoff",
    turnId: null,
  });
  const envelopes = await mock.taskEvents(child.id, 0, 100);
  expect(
    envelopes.some(
      ({ event }) =>
        event.type === "turnStarted" &&
        event.content.some(
          (block) =>
            "text" in block && block.text.text === "这是一条编辑后的交接说明",
        ),
    ),
  ).toBe(true);
  const fork = await mock.taskFork(root.id);
  expect(fork.parent).toEqual({ taskId: root.id, kind: "fork", turnId: null });
});

const richPreview: HandoffPreview = {
  title: "登录方案 · 转交",
  summary: originalSummary,
  changedFiles: ["src/login.ts", "src/otp.ts"],
  hasWorktree: true,
  canCreateWorktree: true,
  sections: {
    goal: "实现支持 OTP 的登录流程并保持向后兼容",
    userConstraints: [
      "严格遵守 tokens.css 变量，不硬编码颜色",
      "禁止修改 SQLite 表结构",
    ],
    recentTurns: [
      "第 1 轮 · 用户：实现 OTP 登录\n助手：已完成基础表单与校验逻辑。",
      "第 2 轮 · 用户：补齐异常分支单测\n助手：已添加 3 个边界测试。",
    ],
    plan: "进度：1 / 2 已完成\n\n- [x] 实现 OTP 校验\n- [ ]（进行中） 补全回归测试",
    diff: "- src/login.ts（+42 / −8）\n\n```diff\n+export function verifyOtp(code: string) { return code.length === 6; }\n```",
    latestTestResult:
      "命令：pnpm vitest run login.test.ts\n状态：失败（exit 1）\n\n```text\nFAIL src/login.test.ts > rejects expired token\n```",
    openIssues: [
      "[进行中计划] 补全回归测试",
      "失败工具：pnpm vitest run login.test.ts（exit 1）",
    ],
    toolHistory:
      "- [✓] read: src/login.ts\n- [✓] edit: src/login.ts\n- [✗] execute: pnpm vitest run login.test.ts (exit 1)",
  },
};

function parseEstimatedTokens(dialog: ReturnType<typeof within>): number {
  const badge = dialog.getByText(/约 [\d,]+ tokens/);
  const match = /约 ([\d,]+) tokens/.exec(badge.textContent ?? "");
  return Number((match?.[1] ?? "0").replace(/,/g, ""));
}

test("assembles structured sections with pinned context, updates token estimate live, protects manual edits, and submits", async () => {
  useProvidersStore.setState({
    providers: [provider("agy", "Antigravity"), provider("codex", "Codex")],
  });
  useTasksStore.setState({ tasks: [source], ready: true });
  usePinnedContextStore.getState().pinItem(source.id, {
    itemId: "u-pin-1",
    seq: 3,
    role: "user",
    text: "核心约束：OTP 过期时间必须保持 120 秒",
  });
  usePinnedContextStore.getState().pinItem(source.id, {
    itemId: "a-pin-2",
    seq: 8,
    role: "agent",
    text: "已确认后端无需新增表迁移",
  });

  vi.spyOn(api, "taskHandoffPreview").mockResolvedValue(richPreview);
  vi.spyOn(api, "providerModels").mockResolvedValue([]);
  const child: Task = {
    ...source,
    id: "handoff-structured-child",
    title: "登录方案 · 转交",
    provider: "codex",
    parent: { taskId: source.id, kind: "handoff", turnId: "turn-2" },
  };
  const handoff = vi.spyOn(api, "taskHandoff").mockResolvedValue(child);
  const onClose = vi.fn();

  render(
    <TooltipProvider>
      <HandoffDialog task={source} onClose={onClose} />
      <ToastViewport />
    </TooltipProvider>,
  );

  const dialog = within(await screen.findByRole("dialog", { name: "转交给…" }));
  const summary = dialog.getByRole("textbox", {
    name: "交接说明",
  }) as HTMLTextAreaElement;

  await waitFor(() =>
    expect(summary.value).toContain("核心约束：OTP 过期时间必须保持 120 秒"),
  );
  expect(summary.value).toContain("已确认后端无需新增表迁移");
  expect(summary.value).toContain("严格遵守 tokens.css 变量");
  expect(summary.value).toContain("verifyOtp");
  expect(summary.value).toContain("rejects expired token");
  // Tool history is unchecked by default.
  const toolHistoryBox = dialog.getByRole("checkbox", {
    name: /全部工具执行记录/,
  }) as HTMLInputElement;
  expect(toolHistoryBox.checked).toBe(false);
  expect(summary.value).not.toContain("## 工具执行记录");

  const initialTokens = parseEstimatedTokens(dialog);
  expect(initialTokens).toBeGreaterThan(50);

  // Unchecking diff removes the diff block and lowers token budget.
  const diffBox = dialog.getByRole("checkbox", {
    name: /已修改文件与 Diff/,
  }) as HTMLInputElement;
  expect(diffBox.checked).toBe(true);
  fireEvent.click(diffBox);
  expect(summary.value).not.toContain("verifyOtp");
  const withoutDiffTokens = parseEstimatedTokens(dialog);
  expect(withoutDiffTokens).toBeLessThan(initialTokens);

  // Checking tool history includes it and raises token budget.
  fireEvent.click(toolHistoryBox);
  expect(summary.value).toContain("## 工具执行记录");
  expect(summary.value).toContain("read: src/login.ts");
  const withToolHistoryTokens = parseEstimatedTokens(dialog);
  expect(withToolHistoryTokens).toBeGreaterThan(withoutDiffTokens);

  // Manual edits are preserved when toggling checkboxes until user clicks rebuild.
  const manualText = `${summary.value}\n\n自定义补充说明：优先修登录过期测试。`;
  fireEvent.change(summary, { target: { value: manualText } });
  const planBox = dialog.getByRole("checkbox", {
    name: /当前计划与进度/,
  }) as HTMLInputElement;
  fireEvent.click(planBox);
  expect(summary.value).toBe(manualText);
  expect(
    dialog.getByText("正文已手工修改，切换模块暂不会覆盖你的内容。"),
  ).toBeTruthy();

  fireEvent.click(dialog.getByRole("button", { name: "按勾选重新生成" }));
  expect(summary.value).not.toContain("## 当前计划与进度");
  expect(summary.value).not.toContain("自定义补充说明");
  expect(
    dialog.queryByText("正文已手工修改，切换模块暂不会覆盖你的内容。"),
  ).toBeNull();

  // Submit transfers the rebuilt summary to target provider.
  fireEvent.click(dialog.getByRole("button", { name: "转交并打开" }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(handoff).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      sourceTaskId: source.id,
      targetProvider: "codex",
      handoffPrompt: summary.value,
    }),
  );
});

test("copies dev notes to clipboard and saves as a Markdown file", async () => {
  useProvidersStore.setState({
    providers: [provider("agy", "Antigravity"), provider("codex", "Codex")],
  });
  vi.spyOn(api, "taskHandoffPreview").mockResolvedValue(richPreview);
  vi.spyOn(api, "providerModels").mockResolvedValue([]);

  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });

  const createObjectURL = vi.fn(() => "blob:handoff-md");
  const revokeObjectURL = vi.fn();
  Object.defineProperty(URL, "createObjectURL", {
    value: createObjectURL,
    configurable: true,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    value: revokeObjectURL,
    configurable: true,
  });

  let downloadedName = "";
  const clickSpy = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(function (this: HTMLAnchorElement) {
      downloadedName = this.download;
    });

  render(
    <TooltipProvider>
      <HandoffDialog task={source} onClose={vi.fn()} />
      <ToastViewport />
    </TooltipProvider>,
  );

  const dialog = within(await screen.findByRole("dialog", { name: "转交给…" }));
  await waitFor(() =>
    expect(
      (dialog.getByRole("textbox", { name: "交接说明" }) as HTMLTextAreaElement)
        .value,
    ).toContain("实现支持 OTP 的登录流程"),
  );

  fireEvent.click(dialog.getByRole("button", { name: "复制为开发说明" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
  const copied = writeText.mock.calls[0]?.[0] as string;
  expect(copied).toContain("# 登录方案 · 转交");
  expect(copied).toContain("来源任务: 登录方案");
  expect(copied).toContain("目标 Agent: Codex");
  expect(copied).toContain("实现支持 OTP 的登录流程");

  fireEvent.click(dialog.getByRole("button", { name: "保存为 Markdown" }));
  expect(createObjectURL).toHaveBeenCalledTimes(1);
  expect(clickSpy).toHaveBeenCalledTimes(1);
  expect(downloadedName).toBe("登录方案-·-转交.md");
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:handoff-md");
});

test("ConversationView message action bars pin and unpin messages into pinned-context store", async () => {
  const origClientHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientHeight",
  );
  const origClientWidth = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientWidth",
  );
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 900,
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 760,
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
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
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(api, "taskEvents").mockResolvedValue([]);
  try {
    const taskWithEvents: Task = { ...source, lastEventSeq: 4 };
    useTasksStore.setState({ tasks: [taskWithEvents], ready: true });
    useUiStore.getState().selectTask(taskWithEvents.id);
    const transcript = applySequentialEvents(
      createTranscriptState(taskWithEvents.id),
      [
        {
          taskId: taskWithEvents.id,
          seq: 1,
          ts: 1_700_000_000_000,
          turnId: "turn-1",
          event: {
            type: "turnStarted",
            turnId: "turn-1",
            content: [{ text: { text: "请严格保证跨 Agent 交接契约兼容" } }],
          },
        },
        {
          taskId: taskWithEvents.id,
          seq: 2,
          ts: 1_700_000_001_000,
          turnId: "turn-1",
          event: {
            type: "messageDelta",
            itemId: "agent-msg-1",
            text: "已在 HandoffPreview 末尾追加可选 sections 字段。",
          },
        },
        {
          taskId: taskWithEvents.id,
          seq: 3,
          ts: 1_700_000_002_000,
          turnId: "turn-1",
          event: {
            type: "messageDone",
            itemId: "agent-msg-1",
          },
        },
        {
          taskId: taskWithEvents.id,
          seq: 4,
          ts: 1_700_000_003_000,
          turnId: "turn-1",
          event: {
            type: "turnCompleted",
            turnId: "turn-1",
            stopReason: "endTurn",
            usage: null,
            durationMs: 25,
          },
        },
      ],
    );
    useTranscriptStore.setState({
      tasks: {
        [taskWithEvents.id]: {
          ...transcript,
          ready: true,
          loading: false,
          error: null,
        },
      },
    });

    render(
      <TooltipProvider>
        <ConversationView taskId={taskWithEvents.id} />
        <ToastViewport />
      </TooltipProvider>,
    );

    const pinButtons = await screen.findAllByRole("button", {
      name: "固定为交接上下文",
    });
    expect(pinButtons).toHaveLength(2);
    expect(pinButtons[0]?.getAttribute("aria-pressed")).toBe("false");

    // Pin both user prompt and assistant conclusion.
    fireEvent.click(pinButtons[0]);
    fireEvent.click(pinButtons[1]);

    const pinned =
      usePinnedContextStore.getState().byTask[taskWithEvents.id] ?? [];
    expect(pinned).toHaveLength(2);
    expect(pinned.map((item) => item.role)).toEqual(["user", "agent"]);
    expect(pinned[0]?.text).toContain("跨 Agent 交接契约兼容");
    expect(pinned[1]?.text).toContain("追加可选 sections 字段");

    const unpinButtons = screen.getAllByRole("button", {
      name: "取消固定交接上下文",
    });
    expect(unpinButtons).toHaveLength(2);
    expect(unpinButtons[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(unpinButtons[0]?.getAttribute("data-pinned")).toBe("true");

    // Unpin the user message and confirm only the agent message remains pinned.
    fireEvent.click(unpinButtons[0]);
    expect(
      usePinnedContextStore
        .getState()
        .byTask[taskWithEvents.id]?.map((p) => p.role),
    ).toEqual(["agent"]);
  } finally {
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
  }
});

test("handoff-builder estimates tokens, sanitizes filenames, and injects pinned items into legacy summaries", () => {
  expect(estimateTokens("")).toBe(0);
  expect(estimateTokens("hello world")).toBeGreaterThan(0);
  expect(
    estimateTokens("中文与 English 混合代码 const x = 1;"),
  ).toBeGreaterThan(estimateTokens("hello world"));

  expect(sanitizeMarkdownFilename("feat: 登录/交接 <v1.38>?")).toBe(
    "feat-登录-交接-v1.38.md",
  );
  expect(sanitizeMarkdownFilename("   ")).toBe("handoff-notes.md");

  const withPins = buildHandoffSummary(
    preview,
    [
      {
        itemId: "m1",
        seq: 1,
        role: "user",
        text: "务必保留旧接口",
        pinnedAt: 100,
      },
    ],
    DEFAULT_HANDOFF_SELECTION,
    "zh-CN",
  );
  expect(withPins).toContain("## 用户固定上下文");
  expect(withPins).toContain("- [用户] 务必保留旧接口");
  expect(withPins.indexOf("## 用户固定上下文")).toBeLessThan(
    withPins.indexOf("## 补充说明"),
  );
});

test("web mock taskHandoffPreview populates structured sections including goal and turns", async () => {
  const mock = createMockApi({ speed: 1000 });
  const workspaces = await mock.workspaceList();
  const created = await mock.taskCreate({
    workspaceId: workspaces[0]?.id ?? "__scratch__",
    provider: "mock",
    approvalPolicy: "ask",
    title: "Mock 结构化交接",
    useWorktree: false,
    initialPrompt: [{ text: { text: "验证 mock 返回结构化 sections" } }],
  });
  const generated = await mock.taskHandoffPreview(created.id);
  expect(generated.sections).toBeTruthy();
  expect(generated.sections?.goal).toContain("验证 mock 返回结构化 sections");
  expect(Array.isArray(generated.sections?.userConstraints)).toBe(true);
  expect(Array.isArray(generated.sections?.recentTurns)).toBe(true);
  expect(Array.isArray(generated.sections?.openIssues)).toBe(true);
});
