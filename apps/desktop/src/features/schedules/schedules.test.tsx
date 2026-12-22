import type { ScheduledTask, ScheduledTaskRun } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../../App";
import { api } from "../../lib/ipc";
import { useSchedulesStore } from "../../stores/schedules";
import { useUiStore } from "../../stores/ui";
import { useProviderConfigsStore } from "../settings/provider-meta";

const waitOptions = { timeout: 5_000 };

function stubDomApis() {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  HTMLElement.prototype.scrollIntoView = vi.fn();
}

beforeEach(() => {
  stubDomApis();
});

test("refreshes the selected run from running to cancelled on schedule_updated", async () => {
  const schedule = (await api.scheduleList()).find(
    ({ id }) => id === "sched-daily-summary",
  );
  if (!schedule) throw new Error("Missing schedule fixture");
  const run: ScheduledTaskRun = {
    id: "wp63-live-run",
    scheduleId: schedule.id,
    taskId: null,
    triggeredBy: "manual",
    status: "running",
    error: null,
    startedAt: Date.now() - 5000,
    finishedAt: null,
  };
  let update: ((schedule: ScheduledTask) => void) | undefined;
  const listen = vi
    .spyOn(api, "onScheduleUpdated")
    .mockImplementation((listener) => {
      update = listener;
      return () => {
        update = undefined;
      };
    });
  const runs = vi.spyOn(api, "scheduleRuns").mockResolvedValue([run]);
  try {
    useUiStore.getState().openSchedules(schedule.id);
    render(<App />);
    const history = await screen.findByRole(
      "region",
      { name: "运行历史" },
      waitOptions,
    );
    expect(
      await within(history).findByText("运行中", {}, waitOptions),
    ).toBeTruthy();
    runs.mockResolvedValue([
      { ...run, status: "cancelled", finishedAt: run.startedAt + 4000 },
    ]);
    act(() => {
      if (!update) throw new Error("Missing schedule subscription");
      update({ ...schedule, lastRunStatus: "cancelled" });
    });
    expect(
      await within(history).findByText("已取消", {}, waitOptions),
    ).toBeTruthy();
    expect(history.textContent).toContain("4s");
  } finally {
    listen.mockRestore();
    runs.mockRestore();
  }
}, 20_000);

afterEach(() => {
  useUiStore.setState({
    view: "main",
    selectedScheduleId: null,
    scheduleDialogOpen: false,
    scheduleDialogInitial: null,
    paletteOpen: false,
    sidebarCollapsed: false,
    sidebarMobileOpen: false,
  });
  useUiStore.getState().resetNavigationHistory();
  useProviderConfigsStore.getState().resetAll();
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

test("removes colliding '新建任务' button from main Sidebar and opens ScheduleFormDialog from Schedules workspace", async () => {
  render(<App />);

  const sidebar = screen.getByRole("complementary", { name: "任务侧栏" });
  expect(within(sidebar).getByRole("button", { name: "新聊天" })).toBeTruthy();
  expect(
    within(sidebar).queryByRole("button", { name: "新建任务" }),
  ).toBeNull();

  // Switch to the dedicated Schedules workspace via the left icon rail.
  fireEvent.click(screen.getByRole("button", { name: "定时任务" }));
  const scheduleSidebar = await screen.findByRole(
    "complementary",
    { name: "定时任务侧栏" },
    waitOptions,
  );
  fireEvent.click(
    within(scheduleSidebar).getByRole("button", { name: "新建任务" }),
  );

  const dialog = await screen.findByRole("dialog", { name: "设置定时任务" });
  expect(within(dialog).getByLabelText("任务说明")).toBeTruthy();

  // Prompt empty => submit button disabled.
  const createBtn = within(dialog).getByRole("button", { name: "创建" });
  expect((createBtn as HTMLButtonElement).disabled).toBe(true);

  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "设置定时任务" })).toBeNull(),
  );
}, 20_000);

test("switches Dock to Schedules workspace, prefills from template, toggles Advanced (filtering disabledModels), and creates schedule", async () => {
  // Disable one model for agy to verify ScheduleFormDialog filters disabledModels.
  await act(async () => {
    useProviderConfigsStore.setState((state) => ({
      configs: {
        ...state.configs,
        agy: {
          processMode: "shared",
          executable: null,
          extraArgs: [],
          env: [],
          enabled: true,
          disabledModels: ["gemini-4-carbon"],
        },
      },
      loaded: { ...state.loaded, agy: true },
    }));
  });

  render(<App />);

  const dockBtn = screen.getByRole("button", { name: "定时任务" });
  fireEvent.click(dockBtn);

  const main = screen.getByRole("main");
  await waitFor(() => expect(main.dataset.view).toBe("schedules"), waitOptions);

  const scheduleSidebar = screen.getByRole("complementary", {
    name: "定时任务侧栏",
  });
  expect(within(main).getByRole("heading", { name: "安排任务" })).toBeTruthy();

  // All 6 quick template cards render.
  const templatesSection = within(main).getByRole("region", {
    name: "定时任务快捷模板",
  });
  expect(within(templatesSection).getAllByRole("button")).toHaveLength(6);

  // Clicking a template card opens dialog with prefilled title, prompt, and repeat settings.
  fireEvent.click(
    within(templatesSection).getByRole("button", {
      name: /定时回归测试巡检/,
    }),
  );

  const dialog = await screen.findByRole("dialog", { name: "设置定时任务" });
  const titleInput = within(dialog).getByLabelText(
    "任务名称",
  ) as HTMLInputElement;
  const promptInput = within(dialog).getByLabelText(
    "任务说明",
  ) as HTMLTextAreaElement;
  const repeatSelect = within(dialog).getByLabelText("重复");
  expect(titleInput.value).toBe("定时回归测试巡检");
  expect(promptInput.value).toContain("运行项目核心单元测试");
  expect(repeatSelect.getAttribute("role")).toBe("combobox");
  expect(repeatSelect.textContent).toContain("工作日");
  expect(
    dialog.querySelectorAll('select:not([aria-hidden="true"])'),
  ).toHaveLength(0);

  // Expand collapsible Advanced section and verify controls & disabledModels filtering.
  const advancedBtn = within(dialog).getByRole("button", { name: "高级" });
  expect(advancedBtn.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(advancedBtn);
  expect(advancedBtn.getAttribute("aria-expanded")).toBe("true");

  expect(within(dialog).getByLabelText("在此电脑上运行（启用）")).toBeTruthy();
  expect(within(dialog).getByLabelText("通知").getAttribute("role")).toBe(
    "combobox",
  );
  expect(within(dialog).getByLabelText("每次运行都开启新聊天")).toBeTruthy();
  expect(
    within(dialog).getByLabelText("Agent / Provider").getAttribute("role"),
  ).toBe("combobox");
  expect(within(dialog).getByLabelText("思考强度").getAttribute("role")).toBe(
    "combobox",
  );
  expect(within(dialog).getByLabelText("审批策略").getAttribute("role")).toBe(
    "combobox",
  );
  expect(
    dialog.querySelectorAll('select:not([aria-hidden="true"])'),
  ).toHaveLength(0);

  // Select agy provider via Radix Select and verify gemini-4-carbon is filtered out.
  const providerSelect = within(dialog).getByLabelText("Agent / Provider");
  fireEvent.keyDown(providerSelect, { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: "agy" }));

  const modelSelect = within(dialog).getByLabelText("模型");
  expect(modelSelect.getAttribute("role")).toBe("combobox");
  fireEvent.keyDown(modelSelect, { key: "Enter" });
  await waitFor(() => {
    const options = screen.getAllByRole("option");
    const labels = options.map((opt) => opt.textContent ?? "");
    expect(labels.some((label) => label.includes("Gemini 4 Neon"))).toBe(true);
    expect(labels.some((label) => label.includes("Gemini 4 Carbon"))).toBe(
      false,
    );
  });
  fireEvent.keyDown(document.activeElement ?? modelSelect, { key: "Escape" });

  // Collapse and re-submit.
  fireEvent.click(advancedBtn);
  expect(advancedBtn.getAttribute("aria-expanded")).toBe("false");

  fireEvent.change(titleInput, { target: { value: "每日回归巡检-自动化" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));

  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "设置定时任务" })).toBeNull(),
  );

  // Newly created schedule appears in sidebar and is selected in detail view.
  await waitFor(() => {
    expect(
      within(scheduleSidebar).getByRole("button", {
        name: /^每日回归巡检-自动化/,
      }),
    ).toBeTruthy();
    expect(
      within(main).getByRole("heading", { name: "每日回归巡检-自动化" }),
    ).toBeTruthy();
  });
}, 20_000);

test("filters and searches schedules in ScheduleSidebar", async () => {
  render(<App />);

  fireEvent.click(screen.getByRole("button", { name: "定时任务" }));
  const scheduleSidebar = await screen.findByRole(
    "complementary",
    { name: "定时任务侧栏" },
    waitOptions,
  );
  await within(scheduleSidebar).findByRole(
    "button",
    { name: /^每日代码变更汇总/ },
    waitOptions,
  );

  // Search box filters by title/prompt.
  fireEvent.click(
    within(scheduleSidebar).getByRole("button", { name: "搜索定时任务" }),
  );
  const searchInput = within(scheduleSidebar).getByRole("searchbox", {
    name: "搜索定时任务",
  });
  fireEvent.change(searchInput, { target: { value: "漏洞" } });
  expect(
    within(scheduleSidebar).queryByRole("button", {
      name: /^每日代码变更汇总/,
    }),
  ).toBeNull();
  expect(
    within(scheduleSidebar).getByRole("button", { name: /^依赖与安全检查/ }),
  ).toBeTruthy();

  fireEvent.click(
    within(scheduleSidebar).getByRole("button", { name: "清空搜索" }),
  );
  expect(
    within(scheduleSidebar).getByRole("button", { name: /^每日代码变更汇总/ }),
  ).toBeTruthy();
}, 20_000);

test("supports toggle switch, run now, jumping to run conversation, editing, and confirmed deletion", async () => {
  render(<App />);

  fireEvent.click(screen.getByRole("button", { name: "定时任务" }));
  const main = screen.getByRole("main");
  await waitFor(() => expect(main.dataset.view).toBe("schedules"), waitOptions);

  const scheduleSidebar = screen.getByRole("complementary", {
    name: "定时任务侧栏",
  });
  const seedItem = await within(scheduleSidebar).findByRole("button", {
    name: /^每日代码变更汇总/,
  });
  fireEvent.click(seedItem);

  await waitFor(() =>
    expect(
      within(main).getByRole("heading", { name: "每日代码变更汇总" }),
    ).toBeTruthy(),
  );

  // Toggle enabled -> paused -> enabled.
  const pauseSwitch = within(main).getByRole("switch", {
    name: "暂停定时任务",
  });
  fireEvent.click(pauseSwitch);
  await waitFor(() =>
    expect(
      within(main).getByRole("switch", { name: "启用定时任务" }),
    ).toBeTruthy(),
  );
  fireEvent.click(within(main).getByRole("switch", { name: "启用定时任务" }));
  await waitFor(() =>
    expect(
      within(main).getByRole("switch", { name: "暂停定时任务" }),
    ).toBeTruthy(),
  );

  // Run now appends a new manual run entry.
  const initialRunsCount =
    useSchedulesStore.getState().runsBySchedule["sched-daily-summary"]
      ?.length ?? 0;
  fireEvent.click(within(main).getByRole("button", { name: "立即运行" }));
  await waitFor(() => {
    const nextRuns =
      useSchedulesStore.getState().runsBySchedule["sched-daily-summary"] ?? [];
    expect(nextRuns.length).toBeGreaterThan(initialRunsCount);
    expect(nextRuns[0].triggeredBy).toBe("manual");
    expect(nextRuns[0].taskId).toBeTruthy();
  });

  // Edit schedule title.
  fireEvent.click(within(main).getByRole("button", { name: "编辑" }));
  const editDialog = await screen.findByRole("dialog", {
    name: "编辑定时任务",
  });
  fireEvent.change(within(editDialog).getByLabelText("任务名称"), {
    target: { value: "每日代码变更汇总（已更新）" },
  });
  fireEvent.click(within(editDialog).getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(
      within(main).getByRole("heading", { name: "每日代码变更汇总（已更新）" }),
    ).toBeTruthy(),
  );

  // Click '查看对话' on a run history entry jumps straight to that conversation.
  const viewChatButtons = within(main).getAllByRole("button", {
    name: "查看对话",
  });
  fireEvent.click(viewChatButtons[0]);
  await waitFor(() => expect(main.dataset.view).toBe("main"));
  expect(useUiStore.getState().selectedTaskId).toBeTruthy();

  // Navigate back to schedules and delete with confirmation.
  fireEvent.click(screen.getByRole("button", { name: "定时任务" }));
  await waitFor(() => expect(main.dataset.view).toBe("schedules"));
  fireEvent.click(within(main).getByRole("button", { name: "删除" }));
  const confirmDialog = await screen.findByRole("dialog", {
    name: "删除定时任务",
  });
  fireEvent.click(
    within(confirmDialog).getByRole("button", { name: "确认删除" }),
  );

  await waitFor(() => {
    expect(
      within(main).getByRole("heading", { name: "安排任务" }),
    ).toBeTruthy();
  });
  expect(
    useSchedulesStore
      .getState()
      .schedules.some((item) => item.id === "sched-daily-summary"),
  ).toBe(false);
}, 20_000);
