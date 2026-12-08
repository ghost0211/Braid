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
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { createMockApi } from "../../lib/ipc/mock";
import { useProvidersStore } from "../../stores/providers";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { InfoPanel } from "../changes/InfoPanel";
import { clearProviderModelsCache } from "../composer/options";
import { ConversationHeader } from "../conversation/ConversationHeader";
import {
  defaultProviderConfig,
  useProviderConfigsStore,
} from "../settings/provider-meta";
import { HandoffDialog } from "./HandoffDialog";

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
  useProviderConfigsStore.setState(useProviderConfigsStore.getInitialState());
  useProvidersStore.setState(useProvidersStore.getInitialState());
  useTasksStore.setState(useTasksStore.getInitialState());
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
