import type { ProviderInventory, SlashCommand, Task } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type ReactElement, useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { PromptEditor } from "../composer/PromptEditor";
import { emptyDraft, type PromptDraft } from "../composer/prompt";
import {
  isFavoriteCommand,
  toggleFavoriteCommand,
} from "../composer/suggestions";
import { InfoPanel } from "./InfoPanel";

function renderWithUi(element: ReactElement) {
  return render(
    <TooltipProvider>
      {element}
      <ToastViewport />
    </TooltipProvider>,
  );
}

function PromptEditorHarness({
  commands,
}: {
  commands: readonly SlashCommand[];
}) {
  const [draft, setDraft] = useState<PromptDraft>(emptyDraft);
  return (
    <PromptEditor
      kind="task"
      label="测试输入"
      submitLabel="发送"
      workspaceId="ws-braid"
      imageSupport={false}
      commands={commands}
      draft={draft}
      update={(fn) => setDraft(fn)}
      onSubmit={() => {}}
    />
  );
}

function makeTask(overrides: Partial<Task>): Task {
  const now = Date.now();
  return {
    id: "task-inv-codex",
    workspaceId: "ws-erow-api",
    title: "Codex 能力清单测试任务",
    provider: "codex",
    model: "codex/gpt-6-luna",
    mode: "default",
    effort: "medium",
    approvalPolicy: "ask",
    status: "idle",
    unread: false,
    cwd: "D:\\proj\\erow-api",
    worktree: null,
    providerSessionId: "thr-inv-1",
    diffStats: { files: 0, additions: 0, deletions: 0 },
    pinned: false,
    archived: false,
    createdAt: now,
    updatedAt: now,
    lastEventSeq: 0,
    ...overrides,
  };
}

beforeEach(async () => {
  localStorage.clear();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  await Promise.all([
    useProvidersStore.getState().load(),
    useWorkspacesStore.getState().load(),
    useTasksStore.getState().load(),
  ]);
  await useSettingsStore.getState().save({ locale: "zh-CN" });
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  useDraftsStore.setState({ drafts: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await useSettingsStore.getState().save({ locale: "zh-CN" });
  useUiStore.setState({
    view: "main",
    selectedTaskId: null,
    rightTab: "info",
    rightPanelPayload: undefined,
  });
});

describe("WP-116 AgentInventorySection & grouped slash completion", () => {
  test("InfoPanel loads Agent capabilities on demand, shows Skills/MCP(including failed)/Slash Commands, refreshes, stars, and inserts into composer", async () => {
    const codexTask = makeTask({ id: "task-inv-codex", provider: "codex" });
    useTasksStore.getState().upsert(codexTask);
    act(() => {
      useUiStore.getState().selectTask(codexTask.id);
    });

    const invSpy = vi.spyOn(api, "providerInventory");
    vi.spyOn(api, "taskEvents").mockResolvedValue([]);
    vi.spyOn(api, "diagnosticsRawLog").mockResolvedValue(
      "C:\\logs\\codex.jsonl",
    );

    const { container } = renderWithUi(
      <>
        <textarea data-braid-composer-input="" aria-label="模拟输入框" />
        <InfoPanel />
      </>,
    );

    const section = await screen.findByRole("region", {
      name: "Agent 能力清单",
    });
    const toggleBtn = within(section).getByRole("button", {
      name: "展开或收起 Agent 能力",
    });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    // On-demand: does not call providerInventory until expanded.
    expect(invSpy).not.toHaveBeenCalled();

    // Expand section -> loads Codex mock inventory.
    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(invSpy).toHaveBeenCalledTimes(1);
      expect(invSpy).toHaveBeenCalledWith("codex", "ws-erow-api");
    });

    // Skills section renders enabled + disabled skills with source and inputHint.
    expect(
      (await within(section).findAllByText("/review-pr")).length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      within(section).getAllByText("[pr-number]").length,
    ).toBeGreaterThanOrEqual(1);
    expect(within(section).getByText("/release-check")).toBeTruthy();
    expect(within(section).getByText("/legacy-lint")).toBeTruthy();
    expect(within(section).getByText("已禁用")).toBeTruthy();

    const disabledSkillBtn = within(section).getByRole("button", {
      name: "将 /legacy-lint 插入输入框",
    });
    expect((disabledSkillBtn as HTMLButtonElement).disabled).toBe(true);

    // MCP Servers section renders connected + tool count, failed + error detail, disconnected.
    expect(within(section).getByText("context7")).toBeTruthy();
    expect(within(section).getByText("已连接")).toBeTruthy();
    expect(within(section).getByText("4 个工具")).toBeTruthy();
    expect(within(section).getByText("postgres-readonly")).toBeTruthy();
    expect(within(section).getByText("连接失败")).toBeTruthy();
    expect(
      within(section).getByText("Connection refused on 127.0.0.1:5432"),
    ).toBeTruthy();
    expect(within(section).getByText("playwright")).toBeTruthy();
    expect(within(section).getByText("未连接")).toBeTruthy();

    // Slash Commands section renders built-ins with category tags and parameter hints.
    expect(within(section).getByText("/compact")).toBeTruthy();
    expect(within(section).getByText("/review")).toBeTruthy();
    expect(
      within(section).getByText("[branch:<分支名> | 审阅说明]"),
    ).toBeTruthy();

    // Starring a skill persists favorites and updates aria-pressed.
    const favBtn = within(section).getByRole("button", {
      name: "收藏 /release-check",
    });
    expect(favBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(favBtn);
    expect(isFavoriteCommand("release-check")).toBe(true);
    expect(
      within(section)
        .getByRole("button", { name: "取消收藏 /release-check" })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    // Clicking a skill inserts `/release-check ` into the active task draft and focuses composer.
    const insertSkillBtn = within(section).getByRole("button", {
      name: "将 /release-check 插入输入框",
    });
    fireEvent.click(insertSkillBtn);
    expect(useDraftsStore.getState().drafts[codexTask.id]?.text).toBe(
      "/release-check ",
    );
    expect(
      document.activeElement?.hasAttribute("data-braid-composer-input"),
    ).toBe(true);

    // Clicking a slash command when draft has text prepends `/compact `.
    useDraftsStore.getState().update(codexTask.id, (d) => ({
      ...d,
      text: "保留关键决策",
    }));
    const insertCmdBtn = within(section).getByRole("button", {
      name: "将 /compact 插入输入框",
    });
    fireEvent.click(insertCmdBtn);
    expect(useDraftsStore.getState().drafts[codexTask.id]?.text).toBe(
      "/compact 保留关键决策",
    );

    // Manual refresh triggers a new providerInventory fetch and reflects updated MCP list.
    const refreshedInventory: ProviderInventory = {
      providerId: "codex",
      skills: [],
      mcpServers: [
        {
          name: "refreshed-mcp",
          status: "connected",
          toolCount: 9,
          error: null,
        },
      ],
      commands: [],
      supportsMcpInspection: true,
      fetchedAt: Date.now(),
    };
    invSpy.mockResolvedValueOnce(refreshedInventory);
    fireEvent.click(
      within(section).getByRole("button", { name: "刷新 Agent 能力" }),
    );
    expect(await within(section).findByText("refreshed-mcp")).toBeTruthy();
    expect(within(section).getByText("9 个工具")).toBeTruthy();
    expect(invSpy).toHaveBeenCalledTimes(2);

    // Every button inside the rendered section has an accessible name (a11y check).
    for (const button of container.querySelectorAll("button")) {
      const name =
        (button.textContent ?? "").trim() ||
        (button.getAttribute("aria-label") ?? "").trim();
      expect(name.length).toBeGreaterThan(0);
    }
  });

  test("honestly displays unsupported MCP notice for agents without MCP inspection in both zh-CN and en", async () => {
    const agyTask = makeTask({
      id: "task-inv-agy",
      workspaceId: "ws-braid",
      provider: "agy",
      providerSessionId: "agy-inv-1",
    });
    useTasksStore.getState().upsert(agyTask);
    act(() => {
      useUiStore.getState().selectTask(agyTask.id);
    });

    vi.spyOn(api, "taskEvents").mockResolvedValue([]);
    vi.spyOn(api, "diagnosticsRawLog").mockResolvedValue("C:\\logs\\agy.jsonl");

    renderWithUi(<InfoPanel />);
    const section = await screen.findByRole("region", {
      name: "Agent 能力清单",
    });
    fireEvent.click(
      within(section).getByRole("button", { name: "展开或收起 Agent 能力" }),
    );

    expect(
      await within(section).findByText("当前 Agent 未开放 MCP 状态查询"),
    ).toBeTruthy();
    expect(
      within(section).getAllByText("/stitch::generate-design").length,
    ).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await useSettingsStore.getState().save({ locale: "en" });
    });
    expect(
      screen.getByText("This Agent does not expose MCP server inspection"),
    ).toBeTruthy();
    expect(screen.getByText("Agent Capabilities")).toBeTruthy();
  });

  test("PromptEditor renders grouped slash command headings, favorite badge, and parameter hints with keyboard selection", async () => {
    toggleFavoriteCommand("review-pr");

    const commands: SlashCommand[] = [
      { name: "compact", description: "压缩上下文", inputHint: null },
      {
        name: "review-pr",
        description: "审阅 PR",
        inputHint: "[pr-number]",
      },
      {
        name: "deploy",
        description: "[项目] 发布到预发环境",
        inputHint: "<env>",
      },
      {
        name: "stitch::generate-design",
        description: "生成界面方案",
        inputHint: null,
      },
    ];

    renderWithUi(<PromptEditorHarness commands={commands} />);
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "测试输入",
    });
    fireEvent.focus(textarea);
    fireEvent.change(textarea, { target: { value: "/", selectionStart: 1 } });

    const listbox = await screen.findByRole("listbox", { name: "可用命令" });
    expect(
      within(listbox).getByText("已收藏", {
        selector: ".prompt-suggestion-group",
      }),
    ).toBeTruthy();
    expect(
      within(listbox).getByText("技能", {
        selector: ".prompt-suggestion-group",
      }),
    ).toBeTruthy();
    expect(
      within(listbox).getByText("项目 / 扩展", {
        selector: ".prompt-suggestion-group",
      }),
    ).toBeTruthy();
    expect(
      within(listbox).getByText("内置命令", {
        selector: ".prompt-suggestion-group",
      }),
    ).toBeTruthy();
    expect(within(listbox).getByText("[pr-number]")).toBeTruthy();
    expect(within(listbox).getByText("<env>")).toBeTruthy();

    const options = within(listbox).getAllByRole("option");
    expect(options.map((el) => el.textContent)).toEqual([
      expect.stringMatching(/^\/review-pr/),
      expect.stringMatching(/^\/stitch::generate-design/),
      expect.stringMatching(/^\/deploy/),
      expect.stringMatching(/^\/compact/),
    ]);

    // ArrowDown moves selection cleanly across group headers to second option and Enter inserts it.
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(options[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("/stitch::generate-design ");
  });
});
