import type {
  ModelInfo,
  ProviderUpdateResult,
  SshHostConfig,
} from "@braid/protocol-ts";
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
import { registerCommand } from "../../app/commands";
import {
  bindShortcuts,
  normalizeKeyEventToShortcut,
} from "../../app/shortcuts";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useCustomAcpStore } from "../../stores/custom-acp";
import { useProvidersStore } from "../../stores/providers";
import { bindAppearance, useSettingsStore } from "../../stores/settings";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useUiStore } from "../../stores/ui";
import { ModelEffortPicker } from "../composer/ModelEffortPicker";
import { useProviderModels } from "../composer/options";
import { CommandPalette } from "../palette/CommandPalette";
import { getLinkOpenMode, resetPreviewMemory } from "../preview/url";
import {
  resetUpdaterAdapter,
  setUpdaterAdapter,
  useUpdaterStore,
} from "../updater";
import { SettingsNav, SettingsView, useProviderConfigsStore } from "./index";

let unbindAppearance: (() => void) | undefined;

beforeEach(async () => {
  localStorage.clear();
  resetPreviewMemory(true);
  HTMLElement.prototype.scrollIntoView = vi.fn();
  useProviderConfigsStore.getState().resetAll();
  useProvidersStore.getState().clearModelsCache();
  useProvidersStore.setState({
    updatesByProvider: {},
    checkingUpdates: {},
    updatingProviders: {},
  });
  await useProvidersStore.getState().load();
  await useSettingsStore.getState().save({
    theme: "dark",
    density: "compact",
    fontSize: 13,
    enterToSend: true,
    defaultProvider: "agy",
    defaultModel: null,
    defaultEffort: null,
    defaultApprovalPolicy: "ask",
    maxConcurrentTasks: 4,
    idleReclaimMinutes: 30,
    externalEditor: "code",
    rawLogRetentionDays: 14,
    locale: "zh-CN",
    onboarded: true,
    closeToTray: true,
    conversationDensity: "compact",
    defaultBoardView: "columns",
    defaultDiffMode: "unified",
    defaultUseWorktree: false,
    defaultMergeStrategy: "noFf",
    autoCheckUpdates: true,
    worktreeRoot: null,
    customShortcuts: {},
  });
  useUpdaterStore.getState().reset();
  useUiStore.setState({
    view: "settings",
    selectedTaskId: null,
    settingsCategory: "general",
    settingsOpenNonce: 0,
    sidebarCollapsed: false,
    sidebarMobileOpen: false,
  });
  useUiStore.getState().resetNavigationHistory();
  unbindAppearance = bindAppearance();
});

afterEach(() => {
  dismissToasts();
  unbindAppearance?.();
  unbindAppearance = undefined;
  cleanup();
  resetPreviewMemory(true);
  localStorage.clear();
  resetUpdaterAdapter();
  useUpdaterStore.getState().reset();
  vi.restoreAllMocks();
});

function dismissToasts() {
  for (;;) {
    const dismiss = screen.queryAllByRole("button", { name: "关闭通知" })[0];
    if (!dismiss) break;
    fireEvent.click(dismiss);
  }
}

function renderSettings(
  initialCategory?: Parameters<typeof SettingsView>[0]["initialCategory"],
  options?: { withNav?: boolean; navHidden?: boolean },
) {
  if (initialCategory && options?.withNav) {
    useUiStore.setState({ settingsCategory: initialCategory });
  }
  return render(
    <TooltipProvider>
      {options?.withNav && <SettingsNav />}
      <SettingsView
        initialCategory={options?.withNav ? undefined : initialCategory}
        navHidden={options?.navHidden}
      />
      <ToastViewport />
    </TooltipProvider>,
  );
}

test("general settings persist immediately via useSettingsStore", async () => {
  renderSettings("general");

  const enterSwitch = screen.getByRole("switch", { name: "按 Enter 发送消息" });
  expect(enterSwitch.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(enterSwitch);
  await waitFor(() =>
    expect(useSettingsStore.getState().settings.enterToSend).toBe(false),
  );

  fireEvent.click(screen.getByRole("radio", { name: /全自动/ }));
  await waitFor(() =>
    expect(useSettingsStore.getState().settings.defaultApprovalPolicy).toBe(
      "fullAuto",
    ),
  );
  expect(screen.getByRole("alert").textContent).toContain("全自动模式已启用");

  const editorInput = screen.getByLabelText("外部编辑器命令");
  fireEvent.change(editorInput, {
    target: { value: "C:\\Program Files\\Editor\\editor.exe" },
  });
  await waitFor(() =>
    expect(useSettingsStore.getState().settings.externalEditor).toBe(
      "C:\\Program Files\\Editor\\editor.exe",
    ),
  );

  fireEvent.click(screen.getByRole("button", { name: "增加并发任务上限" }));
  await waitFor(() =>
    expect(useSettingsStore.getState().settings.maxConcurrentTasks).toBe(5),
  );

  const reclaimInput = screen.getByLabelText("空闲回收时间（分钟）");
  fireEvent.change(reclaimInput, { target: { value: "45" } });
  await waitFor(() =>
    expect(useSettingsStore.getState().settings.idleReclaimMinutes).toBe(45),
  );
});

test("defaults follow the selected Agent, filter disabled models and align effort", async () => {
  await useSettingsStore.getState().save({
    defaultModel: "gemini-4-neon",
    defaultEffort: "xHigh",
  });
  const config = await api.providerConfigGet("codex");
  const getConfig = api.providerConfigGet.bind(api);
  vi.spyOn(api, "providerConfigGet").mockImplementation((id) =>
    id === "codex"
      ? Promise.resolve({ ...config, disabledModels: ["gpt-5.3-codex"] })
      : getConfig(id),
  );
  renderSettings("general");
  const agent = screen.getByRole("combobox", { name: "默认 Agent" });
  const model = screen.getByRole("combobox", { name: "默认模型" });
  const effort = screen.getByRole("combobox", { name: "默认思考档位" });
  const open = (trigger: HTMLElement) =>
    fireEvent.keyDown(trigger, { key: "Enter" });
  async function select(trigger: HTMLElement, name: string | RegExp) {
    open(trigger);
    fireEvent.click(await screen.findByRole("option", { name }));
  }

  await waitFor(() => expect(model.textContent).toContain("Gemini 4 Neon"));
  await select(agent, /^Codex/);
  await waitFor(() => expect(model.textContent).toContain("跟随 Agent 默认"));
  expect(useSettingsStore.getState().settings.defaultModel).toBeNull();

  open(model);
  const codexModel = await screen.findByRole("option", {
    name: "GPT-5.2 Codex",
  });
  expect(screen.queryByRole("option", { name: "GPT-5.3 Codex" })).toBeNull();
  expect(screen.queryByRole("option", { name: "Gemini 4 Neon" })).toBeNull();
  fireEvent.click(codexModel);
  await waitFor(() => expect(effort.textContent).toBe("高"));
  expect((await api.settingsGet()).defaultEffort).toBe("high");

  open(effort);
  expect(screen.queryByRole("option", { name: "极高" })).toBeNull();
  expect(screen.queryByRole("option", { name: "最高" })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: "低" }));
  await waitFor(async () =>
    expect(await api.settingsGet()).toMatchObject({
      defaultProvider: "codex",
      defaultModel: "gpt-5.2-codex",
      defaultEffort: "low",
    }),
  );

  const current = await api.settingsGet();
  const freshMock = vi.spyOn(api, "settingsGet").mockResolvedValue({
    ...current,
    defaultProvider: "agy",
    defaultModel: null,
    defaultEffort: null,
  });
  await act(() => useSettingsStore.getState().load());
  expect(useSettingsStore.getState().settings).toEqual(current);
  freshMock.mockRestore();

  await select(agent, /Antigravity/);
  await select(model, "Orchestrator (Carbon)");
  await waitFor(() => expect(effort).toHaveProperty("disabled", true));
  expect(screen.getByText("当前所选模型不支持调整思考档位")).toBeTruthy();
  expect((await api.settingsGet()).defaultEffort).toBeNull();

  await select(agent, "自动选择（首个可用）");
  await waitFor(() => expect(model).toHaveProperty("disabled", true));
  expect(model.textContent).toBe("跟随 Agent 默认");
  expect(screen.getByText("选择具体默认 Agent 后可指定默认模型")).toBeTruthy();
  open(effort);
  expect(
    screen.getAllByRole("option").map((option) => option.textContent),
  ).toEqual(["跟随模型默认", "低", "中", "高", "极高", "最高"]);
});

test("persists both main-window close actions immediately", async () => {
  renderSettings("general");
  const trigger = screen.getByRole("combobox", { name: "关闭主窗口时" });
  const select = async (name: string) => {
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name }));
  };

  expect(trigger.textContent).toContain("最小化到系统托盘（默认）");
  await select("退出应用");
  await waitFor(async () =>
    expect((await api.settingsGet()).closeToTray).toBe(false),
  );
  expect(trigger.textContent).toContain("退出应用");

  await select("最小化到系统托盘（默认）");
  await waitFor(async () =>
    expect((await api.settingsGet()).closeToTray).toBe(true),
  );
  expect(trigger.textContent).toContain("最小化到系统托盘（默认）");
});

test("concurrency limit persists 0 ↔ 1 and clamps typed values at 20", async () => {
  await useSettingsStore.getState().save({ maxConcurrentTasks: 0 });
  renderSettings("general");

  const input = screen.getByRole<HTMLInputElement>("spinbutton", {
    name: "并发任务上限",
  });
  const minus = screen.getByRole<HTMLButtonElement>("button", {
    name: "减少并发任务上限",
  });
  expect(input.value).toBe("0");
  expect(minus.disabled).toBe(true);
  expect(screen.getByText(/设为 0 表示不限制并发/)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "增加并发任务上限" }));
  await waitFor(async () =>
    expect((await api.settingsGet()).maxConcurrentTasks).toBe(1),
  );
  expect(input.value).toBe("1");
  fireEvent.click(minus);
  await waitFor(async () =>
    expect((await api.settingsGet()).maxConcurrentTasks).toBe(0),
  );
  expect(input.value).toBe("0");

  fireEvent.change(input, { target: { value: "25" } });
  fireEvent.blur(input);
  await waitFor(async () =>
    expect((await api.settingsGet()).maxConcurrentTasks).toBe(20),
  );
  expect(input.value).toBe("20");
  fireEvent.change(input, { target: { value: "0" } });
  fireEvent.blur(input);
  await waitFor(async () =>
    expect((await api.settingsGet()).maxConcurrentTasks).toBe(0),
  );
  expect(input.value).toBe("0");
});

test("appearance settings apply theme, density, and font size immediately", async () => {
  renderSettings("appearance");

  fireEvent.click(screen.getByRole("radio", { name: /浅色/ }));
  await waitFor(() =>
    expect(document.documentElement.dataset.theme).toBe("light"),
  );

  fireEvent.click(screen.getByRole("radio", { name: /舒适/ }));
  await waitFor(() =>
    expect(document.documentElement.dataset.density).toBe("comfortable"),
  );

  fireEvent.click(screen.getByRole("button", { name: "15px" }));
  await waitFor(() => {
    expect(useSettingsStore.getState().settings.fontSize).toBe(15);
    expect(document.documentElement.style.getPropertyValue("--font-size")).toBe(
      "15px",
    );
  });
});

function selectEnvTab(name: string | RegExp) {
  const tablist = screen.getByRole("tablist", { name: "运行环境切换" });
  const tab = within(tablist).getByRole("tab", { name });
  fireEvent.click(tab);
  return tab;
}

function selectAgentTab(name: string | RegExp) {
  const tablist = screen.getByRole("tablist", { name: "Agent 列表" });
  const tab = within(tablist).getByRole("tab", { name });
  fireEvent.click(tab);
  return tab;
}

test("provider cards show ready, notLoggedIn, and notInstalled states with config persistence", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  const probeSpy = vi.spyOn(api, "providerProbe");
  const configSetSpy = vi.spyOn(api, "providerConfigSet");

  renderSettings("providers");

  const agyCard = await screen.findByLabelText("Antigravity (agy) 配置卡片");
  await waitFor(() => expect(agyCard.textContent).toContain("5 个模型"));
  expect(agyCard.getAttribute("data-status")).toBe("ready");

  // Copy login command and re-probe on Antigravity.
  fireEvent.click(
    within(agyCard).getByRole("button", {
      name: "复制 Antigravity (agy) 登录命令",
    }),
  );
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("agy login"));

  fireEvent.click(
    within(agyCard).getByRole("button", { name: "重新检测 Antigravity (agy)" }),
  );
  await waitFor(() => expect(probeSpy).toHaveBeenCalledWith("agy"));

  // Update inline processMode + custom executable, then expand advanced args + env.
  fireEvent.click(within(agyCard).getByRole("radio", { name: /每任务独立/ }));
  expect(useProviderConfigsStore.getState().getConfig("agy").processMode).toBe(
    "perTask",
  );

  fireEvent.change(within(agyCard).getByLabelText("自定义可执行路径"), {
    target: { value: "D:\\工具 目录\\agy.exe" },
  });
  fireEvent.click(
    within(agyCard).getByRole("button", { name: /额外启动参数与环境变量/ }),
  );
  fireEvent.change(
    within(agyCard).getByLabelText("额外启动参数（每行一个参数）"),
    { target: { value: "--verbose\n--profile=dev" } },
  );
  fireEvent.click(within(agyCard).getByRole("button", { name: "添加变量" }));
  fireEvent.change(within(agyCard).getByLabelText("环境变量名"), {
    target: { value: "BRAID_LOG" },
  });
  fireEvent.change(within(agyCard).getByLabelText("环境变量值"), {
    target: { value: "debug" },
  });

  const savedConfig = useProviderConfigsStore.getState().getConfig("agy");
  expect(savedConfig).toEqual({
    processMode: "perTask",
    executable: "D:\\工具 目录\\agy.exe",
    extraArgs: ["--verbose", "--profile=dev"],
    env: [{ key: "BRAID_LOG", value: "debug" }],
    enabled: true,
    disabledModels: [],
  });
  const storedRaw = localStorage.getItem("braid:provider-configs");
  expect(storedRaw).toContain("perTask");
  await waitFor(() =>
    expect(configSetSpy).toHaveBeenCalledWith(
      "agy",
      expect.objectContaining({
        processMode: "perTask",
        executable: "D:\\工具 目录\\agy.exe",
      }),
    ),
  );

  // Switch to Claude Code in the left agent rail and test notLoggedIn -> notInstalled -> ready.
  selectAgentTab(/Claude Code/);
  const claudeCard = await screen.findByLabelText("Claude Code 配置卡片");
  expect(claudeCard.getAttribute("data-status")).toBe("notLoggedIn");
  expect(claudeCard.textContent).toContain("claude auth login");

  fireEvent.click(within(claudeCard).getByRole("button", { name: "未安装" }));
  await waitFor(() =>
    expect(claudeCard.getAttribute("data-status")).toBe("notInstalled"),
  );
  expect(claudeCard.textContent).toContain("未安装");

  fireEvent.click(within(claudeCard).getByRole("button", { name: "可用" }));
  await waitFor(() =>
    expect(claudeCard.getAttribute("data-status")).toBe("ready"),
  );
});

test("provider switch persists the disabled state, preserves version, and probes only after re-enabling", async () => {
  const probe = vi.spyOn(api, "providerProbe");
  const save = vi.spyOn(api, "providerConfigSet");
  renderSettings("providers");

  selectAgentTab(/^Codex/);
  const card = await screen.findByLabelText("Codex 配置卡片");
  const toggle = within(card).getByRole<HTMLButtonElement>("switch", {
    name: "启用 Codex",
  });
  const detect = within(card).getByRole<HTMLButtonElement>("button", {
    name: "重新检测 Codex",
  });
  const login = within(card).getByRole<HTMLButtonElement>("button", {
    name: "复制 Codex 登录命令",
  });
  await waitFor(() => expect(toggle.disabled).toBe(false));
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(toggle);
  await waitFor(async () => {
    expect((await api.providerConfigGet("codex")).enabled).toBe(false);
    expect(toggle.disabled).toBe(false);
  });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(within(card).getByText("已停用")).toBeTruthy();
  // Version is preserved so disabling an installed agent never makes it vanish from the rail.
  expect(within(card).getByText("0.174.0")).toBeTruthy();
  expect(
    within(screen.getByRole("tablist", { name: "Agent 列表" })).getByRole(
      "tab",
      { name: /^Codex/ },
    ),
  ).toBeTruthy();
  expect(detect.disabled).toBe(true);
  expect(login.disabled).toBe(true);
  expect(probe).not.toHaveBeenCalled();
  expect(within(card).getByLabelText("自定义可执行路径")).toBeTruthy();

  fireEvent.click(toggle);
  await waitFor(() => expect(card.getAttribute("data-status")).toBe("ready"));
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect((await api.providerConfigGet("codex")).enabled).toBe(true);
  expect(probe).toHaveBeenCalledExactlyOnceWith("codex");
  expect(save.mock.invocationCallOrder[1]).toBeLessThan(
    probe.mock.invocationCallOrder[0],
  );
});

test("shortcuts section lists built-in and registered commands with search filtering", () => {
  const dispose = registerCommand({
    id: "test.custom-shortcut",
    title: "自定义测试动作",
    shortcut: "Ctrl+Shift+T",
    keywords: ["custom"],
    run: () => undefined,
  });

  try {
    renderSettings("shortcuts");
    expect(screen.getByText("命令面板")).toBeTruthy();
    expect(screen.getByText("自定义测试动作")).toBeTruthy();

    const searchInput = screen.getByLabelText("搜索快捷键");
    fireEvent.change(searchInput, { target: { value: "审批" } });
    expect(screen.getByText("快速审批")).toBeTruthy();
    expect(screen.queryByText("命令面板")).toBeNull();

    fireEvent.change(searchInput, { target: { value: "不存在的快捷键" } });
    expect(screen.getByText("没有匹配的快捷键")).toBeTruthy();
  } finally {
    dispose();
  }
});

test("advanced section updates log retention, invokes diagnostics IPC, and opens onboarding", async () => {
  const openDirSpy = vi.spyOn(api, "diagnosticsOpenDir");
  const exportSpy = vi.spyOn(api, "diagnosticsExport");

  renderSettings("advanced");

  expect(screen.getByText(/Braid/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "打开目录" }));
  await waitFor(() => expect(openDirSpy).toHaveBeenCalledWith("data"));

  fireEvent.click(screen.getByRole("button", { name: "日志目录" }));
  await waitFor(() => expect(openDirSpy).toHaveBeenCalledWith("logs"));

  fireEvent.click(screen.getByRole("button", { name: "导出诊断包" }));
  await waitFor(() => expect(exportSpy).toHaveBeenCalledTimes(1));

  fireEvent.click(screen.getByRole("button", { name: "30 天" }));
  await waitFor(() =>
    expect(useSettingsStore.getState().settings.rawLogRetentionDays).toBe(30),
  );

  fireEvent.click(screen.getByRole("button", { name: "打开引导" }));
  expect(useUiStore.getState().view).toBe("onboarding");

  await act(async () => {
    useUiStore.getState().setView("settings");
  });
  fireEvent.click(screen.getByRole("button", { name: "重置并进入" }));
  await waitFor(() => {
    expect(useSettingsStore.getState().settings.onboarded).toBe(false);
    expect(useUiStore.getState().view).toBe("onboarding");
  });
});

test("navigates across all five settings categories via SettingsNav and supports system theme", async () => {
  renderSettings("general", { withNav: true });

  const nav = screen.getByRole("complementary", { name: "设置导航" });
  expect(within(nav).getByText("应用")).toBeTruthy();
  expect(within(nav).getByText("Agent 与连接")).toBeTruthy();
  expect(within(nav).getByText("数据与系统")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "通用" })).toBeTruthy();

  fireEvent.click(within(nav).getByRole("button", { name: "外观" }));
  expect(screen.getByRole("heading", { name: "外观" })).toBeTruthy();
  expect(useUiStore.getState().settingsCategory).toBe("appearance");
  fireEvent.click(screen.getByRole("radio", { name: /跟随系统/ }));
  await waitFor(() =>
    expect(useSettingsStore.getState().settings.theme).toBe("system"),
  );

  fireEvent.click(within(nav).getByRole("button", { name: "Providers" }));
  expect(screen.getByRole("heading", { name: "Providers" })).toBeTruthy();
  expect(useUiStore.getState().settingsCategory).toBe("providers");

  fireEvent.click(within(nav).getByRole("button", { name: "快捷键" }));
  expect(screen.getByRole("heading", { name: "快捷键" })).toBeTruthy();
  expect(useUiStore.getState().settingsCategory).toBe("shortcuts");

  fireEvent.click(within(nav).getByRole("button", { name: "远控与移动端" }));
  expect(screen.getByRole("heading", { name: "远控与移动端" })).toBeTruthy();
  expect(useUiStore.getState().settingsCategory).toBe("remote");

  fireEvent.click(within(nav).getByRole("button", { name: "高级" }));
  expect(screen.getByRole("heading", { name: "高级" })).toBeTruthy();
  expect(useUiStore.getState().settingsCategory).toBe("advanced");
});

test("SettingsNav filters categories by keyword, jumps on Enter, and clears cleanly", () => {
  renderSettings("general", { withNav: true });
  const nav = screen.getByRole("complementary", { name: "设置导航" });
  const search = within(nav).getByLabelText<HTMLInputElement>("搜索设置");

  // Keyword matching a nested setting item in Appearance.
  fireEvent.change(search, { target: { value: "主题" } });
  expect(within(nav).getByRole("button", { name: /外观/ })).toBeTruthy();
  expect(within(nav).getByText("匹配：主题配色")).toBeTruthy();
  expect(within(nav).queryByRole("button", { name: /高级/ })).toBeNull();
  fireEvent.keyDown(search, { key: "Enter" });
  expect(useUiStore.getState().settingsCategory).toBe("appearance");
  expect(screen.getByRole("heading", { name: "外观" })).toBeTruthy();

  expect(
    document.querySelector('[data-setting="theme"].settings-search-hit'),
  ).toBeTruthy();
  // Keyword matching SSH remote hosts under Providers.
  fireEvent.change(search, { target: { value: "SSH" } });
  const providersBtn = within(nav).getByRole("button", { name: /Providers/ });
  expect(within(nav).getByText("匹配：SSH 远程主机与 Agent")).toBeTruthy();
  fireEvent.click(providersBtn);
  expect(useUiStore.getState().settingsCategory).toBe("providers");
  expect(screen.getByRole("heading", { name: "Providers" })).toBeTruthy();

  expect(
    document.querySelector('[data-setting="sshHosts"].settings-search-hit'),
  ).toBeTruthy();
  // Keyword "代理" matches Providers env/proxy config; "日志" matches Advanced.
  fireEvent.change(search, { target: { value: "代理" } });
  expect(within(nav).getByRole("button", { name: /Providers/ })).toBeTruthy();
  fireEvent.change(search, { target: { value: "日志" } });
  expect(within(nav).getByRole("button", { name: /高级/ })).toBeTruthy();
  fireEvent.keyDown(search, { key: "Enter" });
  expect(useUiStore.getState().settingsCategory).toBe("advanced");

  // Searching "Provider" prioritizes direct label match "Providers" on Enter.
  fireEvent.change(search, { target: { value: "Provider" } });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(useUiStore.getState().settingsCategory).toBe("providers");

  // Keyword "Tailscale" and "二维码" match Remote & Mobile gateway settings.
  fireEvent.change(search, { target: { value: "Tailscale" } });
  expect(
    within(nav).getByRole("button", { name: /远控与移动端/ }),
  ).toBeTruthy();
  fireEvent.change(search, { target: { value: "二维码" } });
  expect(
    within(nav).getByRole("button", { name: /远控与移动端/ }),
  ).toBeTruthy();
  fireEvent.keyDown(search, { key: "Enter" });
  expect(useUiStore.getState().settingsCategory).toBe("remote");

  // Unmatched query shows empty state and clear button restores all categories.
  fireEvent.change(search, { target: { value: "完全不存在的配置项" } });
  expect(within(nav).getByText("未找到匹配的设置项")).toBeTruthy();
  fireEvent.click(within(nav).getByRole("button", { name: "清空搜索" }));
  expect(search.value).toBe("");
  expect(within(nav).getByRole("button", { name: "通用" })).toBeTruthy();
  expect(within(nav).getByRole("button", { name: "高级" })).toBeTruthy();

  // Escape clears non-empty search query.
  fireEvent.change(search, { target: { value: "并发" } });
  expect(within(nav).getByText("匹配：并发任务上限")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(search.value).toBe("");
});

test("SettingsNav back button respects navigation history and falls back to task or newTask", () => {
  // Without history and without selected task -> newTask.
  renderSettings("general", { withNav: true });
  fireEvent.click(screen.getByRole("button", { name: "返回" }));
  expect(useUiStore.getState().view).toBe("newTask");
  cleanup();

  // With navigation history from board -> goes back to board and enables forward.
  useUiStore.getState().resetNavigationHistory();
  useUiStore.getState().setView("board");
  useUiStore.getState().openSettings("shortcuts");
  renderSettings(undefined, { withNav: true });
  expect(screen.getByRole("heading", { name: "快捷键" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "返回" }));
  expect(useUiStore.getState().view).toBe("board");
  expect(useUiStore.getState().canGoForward).toBe(true);
});

test("SettingsView shows compact category switcher when sidebar is hidden and switches all categories", () => {
  renderSettings("general", { navHidden: true });
  const bar = screen.getByRole("navigation", { name: "设置分类快捷切换" });

  fireEvent.click(within(bar).getByRole("button", { name: "外观" }));
  expect(screen.getByRole("heading", { name: "外观" })).toBeTruthy();
  fireEvent.click(within(bar).getByRole("button", { name: "Providers" }));
  expect(screen.getByRole("heading", { name: "Providers" })).toBeTruthy();
  fireEvent.click(within(bar).getByRole("button", { name: "快捷键" }));
  expect(screen.getByRole("heading", { name: "快捷键" })).toBeTruthy();
  fireEvent.click(within(bar).getByRole("button", { name: "远控与移动端" }));
  expect(screen.getByRole("heading", { name: "远控与移动端" })).toBeTruthy();
  fireEvent.click(within(bar).getByRole("button", { name: "高级" }));
  expect(screen.getByRole("heading", { name: "高级" })).toBeTruthy();
  fireEvent.click(within(bar).getByRole("button", { name: "通用" }));
  expect(screen.getByRole("heading", { name: "通用" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "展开设置导航" }));
  expect(useUiStore.getState().sidebarCollapsed).toBe(true);
});

test("adds an SSH alias, tests and edits it, and disables and deletes the saved host", async () => {
  renderSettings("providers");
  fireEvent.click(screen.getByRole("button", { name: "添加 SSH 主机" }));
  const editor = screen.getByRole("dialog", { name: "添加 SSH 主机" });
  const alias = await within(editor).findByLabelText("OpenSSH Host 别名");
  fireEvent.change(alias, { target: { value: "dev-gpu" } });
  fireEvent.click(within(editor).getByRole("button", { name: "测试连接" }));
  expect(await within(editor).findByText("SSH 连接成功")).toBeTruthy();
  expect(within(editor).getByText("codex-cli 0.173.0")).toBeTruthy();
  fireEvent.click(within(editor).getByRole("button", { name: "保存主机" }));

  // Saving a newly added host automatically switches to that SSH host environment tab.
  const hostBar = await screen.findByRole("region", {
    name: "dev-gpu SSH 主机",
  });
  try {
    fireEvent.click(within(hostBar).getByRole("button", { name: "编辑" }));
    const edit = screen.getByRole("dialog", { name: "编辑 SSH 主机" });
    fireEvent.change(within(edit).getByLabelText("展示名称"), {
      target: { value: "开发机" },
    });
    fireEvent.click(within(edit).getByRole("button", { name: "保存主机" }));
    const updated = await screen.findByRole("region", {
      name: "开发机 SSH 主机",
    });
    const toggle = within(updated).getByRole("switch", {
      name: "启用 SSH 主机 开发机",
    });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(toggle.getAttribute("aria-checked")).toBe("false"),
    );
    expect((await api.sshHostList())[0].enabled).toBe(false);
    // Disabled SSH host renders a clean disabled state with one-click enable instead of 4 greyed cards.
    expect(screen.getByText("SSH 主机「开发机」已停用")).toBeTruthy();
    expect(screen.getByRole("button", { name: "立即启用主机" })).toBeTruthy();

    fireEvent.click(within(updated).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "移除主机",
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: "开发机 SSH 主机" }),
      ).toBeNull(),
    );
    // Deleting the active SSH host automatically returns to the Local environment tab.
    const envTabs = screen.getByRole("tablist", { name: "运行环境切换" });
    expect(
      within(envTabs)
        .getByRole("tab", { name: /^本机/ })
        .getAttribute("aria-selected"),
    ).toBe("true");
    expect(await api.sshHostList()).toEqual([]);
  } finally {
    for (const host of await api.sshHostList())
      await useSshHostsStore.getState().remove(host.id);
  }
}, 15_000);

test("checks enabled local and remote Agents on entry and forces checks on reprobe", async () => {
  const host: SshHostConfig = {
    id: "update-host",
    name: "更新主机",
    host: "dev-gpu",
    port: null,
    user: null,
    identityFile: null,
    extraSshArgs: [],
    defaultRemoteRoot: null,
    agyCommand: null,
    codexCommand: null,
    enabled: true,
  };
  const hosts = useSshHostsStore.getState();
  await hosts.save(host);
  await hosts.save({
    ...host,
    id: "disabled-update-host",
    name: "停用主机",
    enabled: false,
  });
  await useProvidersStore.getState().load();
  useProvidersStore.setState(({ providers }) => ({
    providers: providers.map((provider) =>
      provider.id === "mock"
        ? { ...provider, status: "notInstalled", version: null }
        : provider,
    ),
  }));
  const check = vi.spyOn(api, "providerCheckUpdate");
  try {
    renderSettings("providers");
    await waitFor(() =>
      expect(check.mock.calls.map(([id]) => id).sort()).toEqual([
        "agy",
        "claude",
        "codex",
        "ssh:update-host:agy",
        "ssh:update-host:claude",
        "ssh:update-host:codex",
        "ssh:update-host:opencode",
        "ssh:update-host:pi",
      ]),
    );
    selectAgentTab(/^Codex/);
    const local = within(
      await screen.findByRole("article", { name: "Codex 配置卡片" }),
    );
    expect(
      await local.findByRole("button", { name: "更新至 0.175.0" }),
    ).toBeTruthy();

    await act(async () => useProvidersStore.getState().checkUpdate("codex"));
    expect(check.mock.calls.filter(([id]) => id === "codex")).toHaveLength(1);

    // Switch to 更新主机 environment tab and select remote Codex.
    selectEnvTab(/更新主机/);
    selectAgentTab(/Codex · 更新主机/);
    const remote = within(
      await screen.findByRole("article", { name: "Codex · 更新主机 配置卡片" }),
    );
    expect(
      await remote.findByRole("button", { name: "更新至 0.175.0" }),
    ).toBeTruthy();

    fireEvent.click(
      remote.getByRole("button", { name: "重新检测 Codex · 更新主机" }),
    );
    await waitFor(() =>
      expect(
        check.mock.calls.filter(([id]) => id === "ssh:update-host:codex"),
      ).toHaveLength(2),
    );
    fireEvent.click(screen.getByRole("button", { name: "全部重新检测" }));
    await waitFor(() => {
      expect(check.mock.calls.filter(([id]) => id === "codex")).toHaveLength(2);
      expect(
        check.mock.calls.filter(([id]) => id === "ssh:update-host:agy"),
      ).toHaveLength(2);
    });
  } finally {
    dismissToasts();
    cleanup();
    await hosts.remove("update-host");
    await hosts.remove("disabled-update-host");
  }
});

test("locks only the updating card and refreshes its version and models on success", async () => {
  const old = (await api.providerList()).find(({ id }) => id === "codex");
  if (!old) throw new Error("Expected mock Codex");
  let finish!: (result: ProviderUpdateResult) => void;
  const result = new Promise<ProviderUpdateResult>((resolve) => {
    finish = resolve;
  });
  const update = vi.spyOn(api, "providerUpdate").mockReturnValue(result);
  const models = vi.spyOn(api, "providerModels");
  renderSettings("providers");

  selectAgentTab(/^Codex/);
  const codex = within(
    await screen.findByRole("article", { name: "Codex 配置卡片" }),
  );
  fireEvent.click(await codex.findByRole("button", { name: "更新至 0.175.0" }));
  expect(update).toHaveBeenCalledWith("codex");
  expect(
    codex.getByRole<HTMLButtonElement>("button", { name: "更新中…" }).disabled,
  ).toBe(true);
  expect(
    codex.getByRole<HTMLButtonElement>("button", { name: "重新检测 Codex" })
      .disabled,
  ).toBe(true);
  expect(
    codex.getByRole<HTMLButtonElement>("switch", { name: "启用 Codex" })
      .disabled,
  ).toBe(true);

  // Switching to Antigravity while Codex is updating confirms other agents remain unlocked.
  selectAgentTab(/Antigravity/);
  const agy = within(
    await screen.findByRole("article", { name: "Antigravity (agy) 配置卡片" }),
  );
  expect(
    agy.getByRole<HTMLButtonElement>("button", {
      name: "重新检测 Antigravity (agy)",
    }).disabled,
  ).toBe(false);

  // Switch back to Codex and resolve the update.
  selectAgentTab(/^Codex/);
  const codexAgain = within(
    await screen.findByRole("article", { name: "Codex 配置卡片" }),
  );
  await act(async () =>
    finish({
      provider: { ...old, version: "0.175.0" },
      previousVersion: old.version,
      newVersion: "0.175.0",
      updated: true,
      output: null,
    }),
  );
  expect(await codexAgain.findByText("0.175.0")).toBeTruthy();
  expect(
    codexAgain.queryByRole("button", { name: /^(更新中…|更新至 )/ }),
  ).toBeNull();
  expect(await screen.findByText("Codex 已更新至 0.175.0")).toBeTruthy();
  expect(models).toHaveBeenCalledWith("codex", true);
});

test("reports update failure and leaves the action available for retry", async () => {
  vi.spyOn(api, "providerUpdate").mockRejectedValue({
    message: "当前有运行中的 Codex 任务，请等待完成或停止后再更新。",
  });
  renderSettings("providers");
  selectAgentTab(/^Codex/);
  const codex = within(
    await screen.findByRole("article", { name: "Codex 配置卡片" }),
  );
  fireEvent.click(await codex.findByRole("button", { name: "更新至 0.175.0" }));
  expect(
    await screen.findByText(
      "当前有运行中的 Codex 任务，请等待完成或停止后再更新。",
    ),
  ).toBeTruthy();
  const retry = await codex.findByRole<HTMLButtonElement>("button", {
    name: "更新至 0.175.0",
  });
  expect(retry.disabled).toBe(false);
  expect(codex.getByText("0.174.0")).toBeTruthy();
});

test("SSH host tab manages independent remote Antigravity and Codex agents with per-agent toggle memory and config persistence", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  await useSshHostsStore.getState().save({
    id: "gpu-node",
    name: "GPU 开发机",
    host: "dev-gpu",
    port: 2222,
    user: "dev",
    identityFile: null,
    extraSshArgs: [],
    defaultRemoteRoot: "/home/dev/projects",
    agyCommand: "/usr/local/bin/agy",
    codexCommand: null,
    enabled: true,
  });
  await useProvidersStore.getState().load();

  try {
    renderSettings("providers");
    selectEnvTab(/GPU 开发机/);

    const hostBar = await screen.findByRole("region", {
      name: "GPU 开发机 SSH 主机",
    });
    const remoteAgyCard = await screen.findByLabelText(
      "Antigravity · GPU 开发机 配置卡片",
    );
    const agyToggle = within(remoteAgyCard).getByRole<HTMLButtonElement>(
      "switch",
      { name: "启用 Antigravity · GPU 开发机" },
    );
    await waitFor(() => expect(agyToggle.disabled).toBe(false));

    // Remote login command copies SSH login guidance.
    fireEvent.click(
      within(remoteAgyCard).getByRole("button", {
        name: "复制 Antigravity · GPU 开发机 远端登录命令",
      }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "ssh -t -p 2222 dev@dev-gpu /usr/local/bin/agy login --no-browser",
      ),
    );

    // Disable only remote Codex; remote Antigravity remains ready.
    selectAgentTab(/Codex · GPU 开发机/);
    const remoteCodexCard = await screen.findByLabelText(
      "Codex · GPU 开发机 配置卡片",
    );
    const codexToggle = within(remoteCodexCard).getByRole<HTMLButtonElement>(
      "switch",
      { name: "启用 Codex · GPU 开发机" },
    );
    await waitFor(() => expect(codexToggle.disabled).toBe(false));
    fireEvent.click(codexToggle);
    await waitFor(async () => {
      expect(codexToggle.getAttribute("aria-checked")).toBe("false");
      expect((await api.providerConfigGet("ssh:gpu-node:codex")).enabled).toBe(
        false,
      );
    });
    expect(remoteCodexCard.getAttribute("data-status")).toBe("disabled");

    selectAgentTab(/Antigravity · GPU 开发机/);
    expect(
      (
        await screen.findByLabelText("Antigravity · GPU 开发机 配置卡片")
      ).getAttribute("data-status"),
    ).toBe("ready");

    // Disable host master switch: shows clean disabled state without stacking 4 built-in cards.
    const hostToggle = within(hostBar).getByRole("switch", {
      name: "启用 SSH 主机 GPU 开发机",
    });
    fireEvent.click(hostToggle);
    await waitFor(() =>
      expect(hostToggle.getAttribute("aria-checked")).toBe("false"),
    );
    expect(screen.getByText("SSH 主机「GPU 开发机」已停用")).toBeTruthy();
    expect(
      screen.queryByLabelText("Antigravity · GPU 开发机 配置卡片"),
    ).toBeNull();

    // Re-enable host master switch: Antigravity recovers while Codex remembers its disabled state.
    fireEvent.click(hostToggle);
    await waitFor(() =>
      expect(hostToggle.getAttribute("aria-checked")).toBe("true"),
    );
    const restoredAgyCard = await screen.findByLabelText(
      "Antigravity · GPU 开发机 配置卡片",
    );
    await waitFor(() =>
      expect(restoredAgyCard.getAttribute("data-status")).toBe("ready"),
    );

    selectAgentTab(/Codex · GPU 开发机/);
    const restoredCodexCard = await screen.findByLabelText(
      "Codex · GPU 开发机 配置卡片",
    );
    expect(restoredCodexCard.getAttribute("data-status")).toBe("disabled");
    expect(
      within(restoredCodexCard)
        .getByRole("switch", { name: "启用 Codex · GPU 开发机" })
        .getAttribute("aria-checked"),
    ).toBe("false");

    // Remote card launch config persists independently.
    selectAgentTab(/Antigravity · GPU 开发机/);
    const agyForEdit = await screen.findByLabelText(
      "Antigravity · GPU 开发机 配置卡片",
    );
    fireEvent.click(
      within(agyForEdit).getByRole("radio", { name: /每任务独立/ }),
    );
    fireEvent.change(within(agyForEdit).getByLabelText("自定义远端命令路径"), {
      target: { value: "/opt/agy-nightly/bin/agy" },
    });
    fireEvent.click(
      within(agyForEdit).getByRole("button", {
        name: /额外启动参数与环境变量/,
      }),
    );
    fireEvent.change(
      within(agyForEdit).getByLabelText("额外启动参数（每行一个参数）"),
      { target: { value: "--verbose" } },
    );
    await waitFor(async () => {
      const cfg = await api.providerConfigGet("ssh:gpu-node:agy");
      expect(cfg.processMode).toBe("perTask");
      expect(cfg.executable).toBe("/opt/agy-nightly/bin/agy");
      expect(cfg.extraArgs).toEqual(["--verbose"]);
    });
    expect(
      (await api.providerConfigGet("ssh:gpu-node:codex")).processMode,
    ).toBe("shared");
  } finally {
    await useSshHostsStore.getState().remove("gpu-node");
  }
}, 15_000);

test("ProviderCard shows expanded model grid by default, persists disabledModels, warns when all disabled, and supports 全部启用", async () => {
  await useSshHostsStore.getState().save({
    id: "model-host",
    name: "模型主机",
    host: "dev-gpu",
    port: null,
    user: null,
    identityFile: null,
    extraSshArgs: [],
    defaultRemoteRoot: null,
    agyCommand: null,
    codexCommand: null,
    enabled: true,
  });
  await useProvidersStore.getState().load();

  try {
    renderSettings("providers");

    // 1. Local agy detail pane has models expanded by default.
    const agyCard = await screen.findByLabelText("Antigravity (agy) 配置卡片");
    await waitFor(() =>
      expect(agyCard.textContent).toContain("可用模型（已启用 5 / 共 5）"),
    );
    expect(within(agyCard).getByText("默认")).toBeTruthy();

    const orchestratorSwitch = within(agyCard).getByRole("switch", {
      name: "启用模型 Orchestrator (Carbon)",
    });
    fireEvent.click(orchestratorSwitch);
    await waitFor(async () => {
      expect((await api.providerConfigGet("agy")).disabledModels).toEqual([
        "gemini-pro-orchestrator",
      ]);
    });
    expect(agyCard.textContent).toContain("可用模型（已启用 4 / 共 5）");
    expect(agyCard.textContent).toContain("4 / 5 个模型");

    fireEvent.click(within(agyCard).getByRole("button", { name: "全部启用" }));
    await waitFor(async () => {
      expect((await api.providerConfigGet("agy")).disabledModels).toEqual([]);
    });
    expect(agyCard.textContent).toContain("可用模型（已启用 5 / 共 5）");

    // 2. Remote Codex detail pane: disable all models shows warning.
    selectEnvTab(/模型主机/);
    selectAgentTab(/Codex · 模型主机/);
    const remoteCodexCard = await screen.findByLabelText(
      "Codex · 模型主机 配置卡片",
    );
    await waitFor(() =>
      expect(remoteCodexCard.textContent).toContain(
        "可用模型（已启用 2 / 共 2）",
      ),
    );
    fireEvent.click(
      within(remoteCodexCard).getByRole("switch", {
        name: "启用模型 GPT-5.3 Codex",
      }),
    );
    fireEvent.click(
      within(remoteCodexCard).getByRole("switch", {
        name: "启用模型 GPT-5.2 Codex",
      }),
    );
    await waitFor(async () => {
      expect(
        (await api.providerConfigGet("ssh:model-host:codex")).disabledModels,
      ).toEqual(["gpt-5.3-codex", "gpt-5.2-codex"]);
    });
    expect(
      within(remoteCodexCard).getByText(
        "已停用全部模型，新建任务时将无法选择该 Agent 的模型。",
      ),
    ).toBeTruthy();
  } finally {
    await useSshHostsStore.getState().remove("model-host");
  }
}, 15_000);

test("WP-60 settings persist board/diff defaults, worktree defaults, auto-update toggle, real worktreePrune toast, and SettingsNav search hits", async () => {
  // 1. Appearance: defaultBoardView & defaultDiffMode
  const { unmount: unmountAppearance } = renderSettings("appearance");
  fireEvent.click(screen.getByRole("radio", { name: /紧凑表格/ }));
  await waitFor(async () => {
    expect(useSettingsStore.getState().settings.defaultBoardView).toBe("table");
    expect((await api.settingsGet()).defaultBoardView).toBe("table");
  });

  fireEvent.click(screen.getByRole("radio", { name: /并排视图/ }));
  await waitFor(async () => {
    expect(useSettingsStore.getState().settings.defaultDiffMode).toBe("split");
    expect((await api.settingsGet()).defaultDiffMode).toBe("split");
  });
  unmountAppearance();

  // 2. General: defaultUseWorktree & defaultMergeStrategy
  const { unmount: unmountGeneral } = renderSettings("general");
  const wtSwitch = screen.getByRole("switch", {
    name: "新建 Git 任务默认启用 Worktree",
  });
  expect(wtSwitch.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(wtSwitch);
  await waitFor(async () => {
    expect(useSettingsStore.getState().settings.defaultUseWorktree).toBe(true);
    expect((await api.settingsGet()).defaultUseWorktree).toBe(true);
  });

  const strategyTrigger = screen.getByRole("combobox", {
    name: "Worktree 默认合并策略",
  });
  expect(strategyTrigger.textContent).toContain("保留分支历史（--no-ff）");
  fireEvent.keyDown(strategyTrigger, { key: "Enter" });
  fireEvent.click(
    await screen.findByRole("option", { name: "压缩为单个提交（--squash）" }),
  );
  await waitFor(async () => {
    expect(useSettingsStore.getState().settings.defaultMergeStrategy).toBe(
      "squash",
    );
    expect((await api.settingsGet()).defaultMergeStrategy).toBe("squash");
  });
  unmountGeneral();

  // 3. Advanced: app updates version, autoCheckUpdates toggle, manual check, and real worktreePrune
  const checkUpdate = vi.fn().mockResolvedValue(null);
  setUpdaterAdapter({
    isDesktopRuntime: () => true,
    isDevBuild: () => false,
    getCurrentVersion: async () => "0.1.0-alpha.3",
    checkUpdate,
    relaunchApp: async () => undefined,
    openExternalUrl: async () => undefined,
  });
  const pruneSpy = vi
    .spyOn(api, "worktreePrune")
    .mockResolvedValueOnce({
      removedWorktrees: 2,
      prunedRepos: 3,
      errors: [],
    })
    .mockResolvedValueOnce({
      removedWorktrees: 0,
      prunedRepos: 2,
      errors: ["repo-x failed"],
    });

  const { unmount: unmountAdvanced } = renderSettings("advanced");
  await waitFor(() =>
    expect(screen.getByText(/当前版本：v0\.1\.0-alpha\.3/)).toBeTruthy(),
  );
  expect(screen.queryByText(/（M2）/)).toBeNull();

  const autoUpdateSwitch = screen.getByRole("switch", {
    name: "启动时自动检查更新",
  });
  expect(autoUpdateSwitch.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(autoUpdateSwitch);
  await waitFor(async () => {
    expect(useSettingsStore.getState().settings.autoCheckUpdates).toBe(false);
    expect((await api.settingsGet()).autoCheckUpdates).toBe(false);
  });

  fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
  await waitFor(() => {
    expect(checkUpdate).toHaveBeenCalledTimes(1);
    expect(useUpdaterStore.getState().dialogOpen).toBe(true);
  });

  const drainToasts = () => {
    while (screen.queryAllByRole("button", { name: "关闭通知" }).length > 0) {
      for (const closeBtn of screen.queryAllByRole("button", {
        name: "关闭通知",
      })) {
        fireEvent.click(closeBtn);
      }
    }
  };
  drainToasts();

  const pruneBtn = screen.getByRole("button", { name: "清理 worktree" });
  fireEvent.click(pruneBtn);
  await waitFor(() => {
    expect(pruneSpy).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText("已清理 2 个孤立 worktree，整理 3 个仓库"),
    ).toBeTruthy();
  });

  drainToasts();

  fireEvent.click(pruneBtn);
  await waitFor(() => {
    expect(pruneSpy).toHaveBeenCalledTimes(2);
    expect(
      screen.getByText(
        "未发现孤立 worktree，已整理 2 个仓库（部分项跳过：1 个错误）",
      ),
    ).toBeTruthy();
  });
  unmountAdvanced();

  // 4. SettingsNav keyword search hits for WP-54 & WP-60 settings
  renderSettings("general", { withNav: true });
  const nav = screen.getByRole("complementary", { name: "设置导航" });
  const search = within(nav).getByLabelText<HTMLInputElement>("搜索设置");

  fireEvent.change(search, { target: { value: "托盘" } });
  expect(within(nav).getByText("匹配：关闭主窗口时")).toBeTruthy();

  fireEvent.change(search, { target: { value: "合并策略" } });
  expect(within(nav).getByText("匹配：Worktree 默认合并策略")).toBeTruthy();

  fireEvent.change(search, { target: { value: "紧凑表格" } });
  expect(within(nav).getByText("匹配：看板默认视图")).toBeTruthy();

  fireEvent.change(search, { target: { value: "并排" } });
  expect(within(nav).getByText("匹配：Diff 默认展示模式")).toBeTruthy();

  fireEvent.change(search, { target: { value: "检查更新" } });
  expect(within(nav).getByText("匹配：应用更新")).toBeTruthy();
});

function LivePickerHarness({ providerId = "agy" }: { providerId?: string }) {
  const provider = useProvidersStore((state) =>
    state.providers.find((item) => item.id === providerId),
  );
  const { models } = useProviderModels(providerId);
  return (
    <div data-testid="live-picker-harness">
      <ModelEffortPicker
        provider={provider}
        models={models}
        selectedModelId={models[0]?.id ?? null}
        selectedEffort={null}
        triggerAriaLabel="测试实时模型选择器"
        onSelectModel={() => undefined}
        onSelectEffort={() => undefined}
      />
    </div>
  );
}

test("WP-67 refresh models button forces fresh fetch on local and SSH cards, preserves old list on error, counts only active models, and syncs live ModelEffortPicker", async () => {
  await useSshHostsStore.getState().save({
    id: "wp67-host",
    name: "刷新测试机",
    host: "dev-gpu",
    port: null,
    user: null,
    identityFile: null,
    extraSshArgs: [],
    defaultRemoteRoot: null,
    agyCommand: null,
    codexCommand: null,
    enabled: true,
  });
  await useProvidersStore.getState().load();

  // Seed stale disabled IDs alongside 1 real model ID before shrinking list.
  await useProviderConfigsStore.getState().updateConfig("agy", {
    disabledModels: ["removed-legacy-model", "another-stale-model"],
  });

  const agyRefreshed: ModelInfo[] = [
    {
      id: "gemini-4-neon",
      displayName: "Gemini 4 Neon",
      efforts: ["low", "medium", "high", "xHigh"],
      isDefault: true,
    },
    {
      id: "gemini-4-scoped-fresh",
      displayName: "Gemini 4 Scoped Fresh",
      efforts: ["medium", "high"],
      isDefault: false,
    },
    {
      id: "claude-opus-5-5",
      displayName: "Claude Opus 5.5",
      efforts: ["low", "medium", "high"],
      isDefault: false,
    },
  ];
  const remoteCodexRefreshed: ModelInfo[] = [
    {
      id: "gpt-5.4-codex-fresh",
      displayName: "GPT-5.4 Codex Fresh",
      efforts: ["low", "high"],
      isDefault: true,
    },
  ];

  let resolveAgyRefresh: ((value: ModelInfo[]) => void) | undefined;
  let agyRefreshCalls = 0;
  const origProviderModels = api.providerModels.bind(api);
  const modelsSpy = vi
    .spyOn(api, "providerModels")
    .mockImplementation((providerId, refresh) => {
      if (providerId === "agy" && refresh) {
        agyRefreshCalls += 1;
        if (agyRefreshCalls === 1) {
          return new Promise<ModelInfo[]>((resolve) => {
            resolveAgyRefresh = resolve;
          });
        }
        return Promise.reject(new Error("CLI refresh timeout"));
      }
      if (providerId === "ssh:wp67-host:codex" && refresh) {
        return Promise.resolve(
          remoteCodexRefreshed.map((m) => ({ ...m, efforts: [...m.efforts] })),
        );
      }
      return origProviderModels(providerId, refresh);
    });

  try {
    render(
      <TooltipProvider>
        <SettingsView initialCategory="providers" />
        <LivePickerHarness />
        <ToastViewport />
      </TooltipProvider>,
    );

    const drainToasts = () => {
      while (screen.queryAllByRole("button", { name: "关闭通知" }).length > 0) {
        for (const closeBtn of screen.queryAllByRole("button", {
          name: "关闭通知",
        })) {
          fireEvent.click(closeBtn);
        }
      }
    };
    drainToasts();

    const agyCard = await screen.findByLabelText("Antigravity (agy) 配置卡片");
    await waitFor(() =>
      expect(agyCard.textContent).toContain("可用模型（已启用 5 / 共 5）"),
    );

    // 1. Stale disabledModels IDs must NOT skew enabled count or trigger false 「全部启用」.
    expect(
      within(agyCard).queryByRole("button", { name: "全部启用" }),
    ).toBeNull();

    // 2. Click 「更新模型列表」 on local agy card -> loading state, refresh=true, toast & live picker sync.
    const agyRefreshBtn = within(agyCard).getByRole<HTMLButtonElement>(
      "button",
      {
        name: "更新 Antigravity (agy) 模型列表",
      },
    );
    expect(agyRefreshBtn.textContent).toContain("更新模型列表");
    fireEvent.click(agyRefreshBtn);

    await waitFor(() => {
      expect(agyRefreshBtn.disabled).toBe(true);
      expect(agyRefreshBtn.textContent).toContain("更新中…");
    });
    expect(modelsSpy).toHaveBeenCalledWith("agy", true);

    await act(async () => {
      resolveAgyRefresh?.(
        agyRefreshed.map((m) => ({ ...m, efforts: [...m.efforts] })),
      );
    });

    await waitFor(() => {
      expect(agyRefreshBtn.disabled).toBe(false);
      expect(agyCard.textContent).toContain("可用模型（已启用 3 / 共 3）");
      expect(agyCard.textContent).toContain("3 个模型");
      expect(
        screen.getByText("已更新 Antigravity (agy) 模型列表（共 3 个）"),
      ).toBeTruthy();
    });
    // Still no false 「全部启用」 despite stale IDs in disabledModels.
    expect(
      within(agyCard).queryByRole("button", { name: "全部启用" }),
    ).toBeNull();

    // Verify mounted ModelEffortPicker immediately displays the newly refreshed model!
    fireEvent.click(screen.getByRole("button", { name: "测试实时模型选择器" }));
    fireEvent.click(
      await screen.findByRole("button", { name: /切换模型：Gemini 4 Neon/ }),
    );
    expect(
      await screen.findByRole("button", { name: "Gemini 4 Scoped Fresh" }),
    ).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });

    // 3. Refresh failure reports error toast AND preserves the existing 3 models.
    drainToasts();
    fireEvent.click(agyRefreshBtn);
    await waitFor(() => {
      expect(screen.getByText(/CLI refresh timeout/)).toBeTruthy();
    });
    expect(agyCard.textContent).toContain("可用模型（已启用 3 / 共 3）");
    expect(useProvidersStore.getState().modelsByProvider.agy).toHaveLength(3);

    // 4. SSH remote Provider detail pane also has 「更新模型列表」 and updates its model list.
    drainToasts();
    selectEnvTab(/刷新测试机/);
    selectAgentTab(/Codex · 刷新测试机/);
    const remoteCodexCard = await screen.findByLabelText(
      "Codex · 刷新测试机 配置卡片",
    );
    await waitFor(() =>
      expect(remoteCodexCard.textContent).toContain(
        "可用模型（已启用 2 / 共 2）",
      ),
    );
    const remoteRefreshBtn = within(remoteCodexCard).getByRole("button", {
      name: "更新 Codex · 刷新测试机 模型列表",
    });
    fireEvent.click(remoteRefreshBtn);
    await waitFor(() => {
      expect(modelsSpy).toHaveBeenCalledWith("ssh:wp67-host:codex", true);
      expect(remoteCodexCard.textContent).toContain(
        "可用模型（已启用 1 / 共 1）",
      );
      expect(
        screen.getByText("已更新 Codex · 刷新测试机 模型列表（共 1 个）"),
      ).toBeTruthy();
    });
    drainToasts();
  } finally {
    await useSshHostsStore.getState().remove("wp67-host");
  }
}, 15_000);

test("FR-SET-03: custom shortcut recording, validation, conflict blocking, single/all reset, bindShortcuts, and CommandPalette sync", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  expect(
    normalizeKeyEventToShortcut(
      new KeyboardEvent("keydown", { key: "Escape" }),
    ),
  ).toBeNull();
  expect(
    normalizeKeyEventToShortcut(new KeyboardEvent("keydown", { key: "Enter" })),
  ).toBeNull();
  expect(
    normalizeKeyEventToShortcut(new KeyboardEvent("keydown", { key: "k" })),
  ).toBeNull();
  expect(
    normalizeKeyEventToShortcut(
      new KeyboardEvent("keydown", { key: "k", ctrlKey: true, shiftKey: true }),
    ),
  ).toBe("Ctrl+Shift+K");
  expect(
    normalizeKeyEventToShortcut(new KeyboardEvent("keydown", { key: "F2" })),
  ).toBe("F2");

  const unbind = bindShortcuts();
  try {
    render(
      <TooltipProvider>
        <SettingsView />
        <CommandPalette />
        <ToastViewport />
      </TooltipProvider>,
    );
    act(() => {
      useUiStore.getState().openSettings("shortcuts");
    });

    // Built-in entries show "内置" badge and have no record button.
    const taskIndexRow = document.querySelector<HTMLElement>(
      '[data-shortcut-id="nav.task-index"]',
    );
    expect(taskIndexRow?.textContent).toContain("内置");
    expect(
      taskIndexRow
        ? within(taskIndexRow).queryByRole("button", { name: /录制/ })
        : null,
    ).toBeNull();

    // Start recording for "命令面板" (shell.palette).
    const paletteRow = document.querySelector<HTMLElement>(
      '[data-shortcut-id="shell.palette"]',
    );
    if (!paletteRow) throw new Error("Missing shell.palette shortcut row");
    fireEvent.click(
      within(paletteRow).getByRole("button", { name: "录制 命令面板 快捷键" }),
    );
    expect(
      within(paletteRow).getByRole("button", {
        name: "按下新快捷键，Esc 取消",
      }),
    ).toBeTruthy();

    // While recording, pressing Ctrl+B must NOT toggle sidebar AND must be blocked as conflicting with "折叠侧栏".
    const collapsedBefore = useUiStore.getState().sidebarCollapsed;
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(useUiStore.getState().sidebarCollapsed).toBe(collapsedBefore);
    expect(within(paletteRow).getByRole("alert").textContent).toContain(
      "快捷键 Ctrl+B 已被「折叠侧栏」占用",
    );

    // Conflict with built-in range Ctrl+1..9 is also rejected.
    fireEvent.keyDown(window, { key: "1", ctrlKey: true });
    expect(within(paletteRow).getByRole("alert").textContent).toContain(
      "快捷键 Ctrl+1 已被「切换到第 N 个任务」占用",
    );

    // Bare Enter / unmodified key is rejected.
    fireEvent.keyDown(window, { key: "Enter" });
    expect(within(paletteRow).getByRole("alert").textContent).toContain(
      "Ctrl / Alt / Meta",
    );

    // Valid unused combo Ctrl+Shift+P saves cleanly and updates store & CommandPalette badge.
    fireEvent.keyDown(window, { key: "p", ctrlKey: true, shiftKey: true });
    await waitFor(() =>
      expect(
        useSettingsStore.getState().settings.customShortcuts["shell.palette"],
      ).toBe("Ctrl+Shift+P"),
    );
    expect(paletteRow.textContent).toContain("已自定义");
    expect(paletteRow.textContent).toContain("Ctrl+Shift+P");

    // Global shortcut now triggers CommandPalette with Ctrl+Shift+P (and NOT old Ctrl+K).
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await Promise.resolve();
    expect(useUiStore.getState().paletteOpen).toBe(false);

    fireEvent.keyDown(window, { key: "p", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(useUiStore.getState().paletteOpen).toBe(true));

    // CommandPalette shows updated badge for "打开命令面板".
    const paletteDialog = await screen.findByRole("dialog", {
      name: "命令面板",
    });
    expect(paletteDialog.textContent).toContain("Ctrl+Shift+P");

    // Pressing Ctrl+Shift+P again closes the palette.
    fireEvent.keyDown(window, { key: "p", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(useUiStore.getState().paletteOpen).toBe(false));

    // Record a second custom shortcut (shell.sidebar -> Alt+B) and test single reset + reset all.
    const sidebarRow = document.querySelector<HTMLElement>(
      '[data-shortcut-id="shell.sidebar"]',
    );
    if (!sidebarRow) throw new Error("Missing shell.sidebar shortcut row");
    fireEvent.click(
      within(sidebarRow).getByRole("button", { name: "录制 折叠侧栏 快捷键" }),
    );
    fireEvent.keyDown(window, { key: "b", altKey: true });
    await waitFor(() =>
      expect(
        useSettingsStore.getState().settings.customShortcuts["shell.sidebar"],
      ).toBe("Alt+B"),
    );

    // Single reset restores shell.palette back to Ctrl+K while keeping shell.sidebar customized.
    fireEvent.click(
      within(paletteRow).getByRole("button", {
        name: "恢复 命令面板 默认快捷键",
      }),
    );
    await waitFor(() =>
      expect(useSettingsStore.getState().settings.customShortcuts).toEqual({
        "shell.sidebar": "Alt+B",
      }),
    );

    // Reset all clears all remaining custom shortcuts.
    fireEvent.click(screen.getByRole("button", { name: "全部恢复默认" }));
    await waitFor(() =>
      expect(useSettingsStore.getState().settings.customShortcuts).toEqual({}),
    );
  } finally {
    unbind();
    vi.unstubAllGlobals();
  }
}, 15_000);

test("WP-76: AdvancedSection validates, persists, and resets custom worktreeRoot and SettingsNav finds it", async () => {
  renderSettings("general", { withNav: true });
  const nav = screen.getByRole("complementary", { name: "设置导航" });
  const navSearch = within(nav).getByLabelText<HTMLInputElement>("搜索设置");

  fireEvent.change(navSearch, { target: { value: "根目录" } });
  expect(within(nav).getByText("匹配：Worktree 根目录")).toBeTruthy();
  fireEvent.keyDown(navSearch, { key: "Enter" });
  expect(useUiStore.getState().settingsCategory).toBe("advanced");

  const input =
    await screen.findByLabelText<HTMLInputElement>("Worktree 根目录");
  const saveBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: "保存",
  });
  const resetBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: "恢复默认",
  });

  // Invalid relative path displays inline alert and does not save.
  fireEvent.change(input, { target: { value: "relative/wt" } });
  fireEvent.click(saveBtn);
  await waitFor(() => {
    const fieldError = document.querySelector(".settings-field-error");
    expect(fieldError?.textContent).toContain("绝对路径");
  });
  expect(useSettingsStore.getState().settings.worktreeRoot).toBeNull();

  // Valid absolute path persists to store.
  fireEvent.change(input, { target: { value: "D:\\CustomWorktrees\\Braid" } });
  fireEvent.click(saveBtn);
  await waitFor(() =>
    expect(useSettingsStore.getState().settings.worktreeRoot).toBe(
      "D:\\CustomWorktrees\\Braid",
    ),
  );
  expect(resetBtn.disabled).toBe(false);

  // Reset restores default null.
  fireEvent.click(resetBtn);
  await waitFor(() =>
    expect(useSettingsStore.getState().settings.worktreeRoot).toBeNull(),
  );
  expect(input.value).toBe("");
}, 15_000);

test("WP-80: locale row shows decorative Globe icon, bilingual signpost in zh-CN/en, and autonym picker options", async () => {
  renderSettings("general", { withNav: true });

  // Chinese mode shows "界面语言 / Language" with decorative Globe icon.
  const zhLabelText = screen.getByText("界面语言 / Language");
  const labelContainer = zhLabelText.closest(".settings-row-label");
  expect(labelContainer).not.toBeNull();
  const globeIcon = labelContainer?.querySelector("svg.lucide-globe");
  expect(globeIcon).not.toBeNull();
  expect(globeIcon?.getAttribute("aria-hidden")).toBe("true");

  const localeSelect = screen.getByRole("combobox", {
    name: "界面语言 / Language",
  });
  expect(localeSelect.textContent).toContain("简体中文");

  // Options stay in native autonyms and switching immediately updates to English bilingual signpost.
  fireEvent.keyDown(localeSelect, { key: "Enter" });
  expect(await screen.findByRole("option", { name: "简体中文" })).toBeTruthy();
  const enOption = screen.getByRole("option", { name: "English" });
  fireEvent.click(enOption);

  await waitFor(() => {
    expect(useSettingsStore.getState().settings.locale).toBe("en");
    expect(screen.getByText("Interface Language / 语言")).toBeTruthy();
  });

  const enSelect = screen.getByRole("combobox", {
    name: "Interface Language / 语言",
  });
  expect(enSelect.textContent).toContain("English");
  const enGlobeIcon = screen
    .getByText("Interface Language / 语言")
    .closest(".settings-row-label")
    ?.querySelector("svg.lucide-globe");
  expect(enGlobeIcon?.getAttribute("aria-hidden")).toBe("true");

  // SettingsNav still matches language setting with both Chinese and English queries.
  const nav = screen.getByRole("complementary", {
    name: "Settings navigation",
  });
  const navSearch =
    within(nav).getByLabelText<HTMLInputElement>("Search settings");
  fireEvent.change(navSearch, { target: { value: "语言" } });
  expect(within(nav).getByRole("button", { name: /General/ })).toBeTruthy();
  fireEvent.change(navSearch, { target: { value: "language" } });
  expect(within(nav).getByRole("button", { name: /General/ })).toBeTruthy();
});

test("WP-83: SSH host tab exposes Antigravity, Codex, and Pi with piCommand edit, Pi version test result, toggle, and model refresh", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  await useSshHostsStore.getState().save({
    id: "ubuntu-pi-box",
    name: "Ubuntu 开发机",
    host: "ubuntu-dev",
    port: 2222,
    user: "ubuntu",
    identityFile: null,
    extraSshArgs: [],
    defaultRemoteRoot: "/home/ubuntu/work",
    agyCommand: null,
    codexCommand: null,
    piCommand: null,
    enabled: true,
  });
  await useProvidersStore.getState().load();

  const modelsSpy = vi.spyOn(api, "providerModels");
  try {
    renderSettings("providers");
    selectEnvTab(/Ubuntu 开发机/);

    const hostBar = await screen.findByRole("region", {
      name: "Ubuntu 开发机 SSH 主机",
    });

    // Antigravity, Codex, and Pi tabs appear in the left rail; Pi detail shows ssh:pi.
    const agentRail = screen.getByRole("tablist", { name: "Agent 列表" });
    expect(
      within(agentRail).getByRole("tab", {
        name: /Antigravity · Ubuntu 开发机/,
      }),
    ).toBeTruthy();
    expect(
      within(agentRail).getByRole("tab", { name: /Codex · Ubuntu 开发机/ }),
    ).toBeTruthy();
    selectAgentTab(/Pi · Ubuntu 开发机/);
    const remotePiCard = await screen.findByLabelText(
      "Pi · Ubuntu 开发机 配置卡片",
    );
    expect(within(remotePiCard).getByText("ssh:pi")).toBeTruthy();

    // Test Connection displays Pi version alongside OS/Home/Git/Antigravity/Codex.
    fireEvent.click(within(hostBar).getByRole("button", { name: "测试连接" }));
    const connStatus = await within(hostBar).findByRole("status");
    expect(within(connStatus).getByText("Pi")).toBeTruthy();
    expect(within(connStatus).getByText("1.8.0")).toBeTruthy();

    // Editing the host supports configuring piCommand and updates remote Pi login command.
    fireEvent.click(within(hostBar).getByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog");
    const piCmdInput =
      within(dialog).getByLabelText<HTMLInputElement>("远端 pi 命令");
    expect(piCmdInput.placeholder).toBe("pi");
    fireEvent.change(piCmdInput, {
      target: { value: "/home/ubuntu/.bun/bin/pi" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存主机" }));

    await waitFor(() =>
      expect(
        useSshHostsStore
          .getState()
          .hosts.find(({ id }) => id === "ubuntu-pi-box")?.piCommand,
      ).toBe("/home/ubuntu/.bun/bin/pi"),
    );

    const updatedPiCard = await screen.findByLabelText(
      "Pi · Ubuntu 开发机 配置卡片",
    );
    expect(
      within(updatedPiCard).getByText("/home/ubuntu/.bun/bin/pi"),
    ).toBeTruthy();
    fireEvent.click(
      within(updatedPiCard).getByRole("button", {
        name: "复制 Pi · Ubuntu 开发机 远端登录命令",
      }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "ssh -t -p 2222 ubuntu@ubuntu-dev /home/ubuntu/.bun/bin/pi auth login --no-browser <provider>",
      ),
    );

    // Refreshing models on remote Pi invokes providerModels(id, true) and shows Pi models directly.
    const refreshModelsBtn = within(updatedPiCard).getByRole("button", {
      name: "更新 Pi · Ubuntu 开发机 模型列表",
    });
    fireEvent.click(refreshModelsBtn);
    await waitFor(() =>
      expect(modelsSpy).toHaveBeenCalledWith("ssh:ubuntu-pi-box:pi", true),
    );
    expect(await within(updatedPiCard).findByText("GPT-6 Luna")).toBeTruthy();

    // Independent enable switch disables only remote Pi without disabling Antigravity or Codex.
    const piToggle = within(updatedPiCard).getByRole<HTMLButtonElement>(
      "switch",
      { name: "启用 Pi · Ubuntu 开发机" },
    );
    await waitFor(() => expect(piToggle.disabled).toBe(false));
    fireEvent.click(piToggle);
    await waitFor(async () => {
      expect(piToggle.getAttribute("aria-checked")).toBe("false");
      expect(
        (await api.providerConfigGet("ssh:ubuntu-pi-box:pi")).enabled,
      ).toBe(false);
    });
    expect(updatedPiCard.getAttribute("data-status")).toBe("disabled");
    selectAgentTab(/Antigravity · Ubuntu 开发机/);
    expect(
      (
        await screen.findByLabelText("Antigravity · Ubuntu 开发机 配置卡片")
      ).getAttribute("data-status"),
    ).toBe("ready");
    selectAgentTab(/Codex · Ubuntu 开发机/);
    expect(
      (
        await screen.findByLabelText("Codex · Ubuntu 开发机 配置卡片")
      ).getAttribute("data-status"),
    ).toBe("ready");
  } finally {
    dismissToasts();
    cleanup();
    await useSshHostsStore.getState().remove("ubuntu-pi-box");
  }
}, 15_000);

test("WP-85: SSH host tab exposes all four built-in agents including OpenCode with opencodeCommand and version probe", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  await useSshHostsStore.getState().save({
    id: "ubuntu-oc-box",
    name: "Ubuntu 开发机",
    host: "ubuntu-oc",
    port: 2222,
    user: "ubuntu",
    identityFile: null,
    extraSshArgs: [],
    defaultRemoteRoot: "/home/ubuntu/work",
    agyCommand: null,
    codexCommand: null,
    opencodeCommand: null,
    piCommand: null,
    enabled: true,
  });
  await useProvidersStore.getState().load();

  const modelsSpy = vi.spyOn(api, "providerModels");
  try {
    renderSettings("providers");
    selectEnvTab(/Ubuntu 开发机/);

    const hostBar = await screen.findByRole("region", {
      name: "Ubuntu 开发机 SSH 主机",
    });

    // All four built-in remote agent tabs render in the left rail.
    const agentRail = screen.getByRole("tablist", { name: "Agent 列表" });
    expect(
      within(agentRail).getByRole("tab", {
        name: /Antigravity · Ubuntu 开发机/,
      }),
    ).toBeTruthy();
    expect(
      within(agentRail).getByRole("tab", { name: /Codex · Ubuntu 开发机/ }),
    ).toBeTruthy();
    expect(
      within(agentRail).getByRole("tab", { name: /Pi · Ubuntu 开发机/ }),
    ).toBeTruthy();
    selectAgentTab(/OpenCode · Ubuntu 开发机/);
    const remoteOpenCodeCard = await screen.findByLabelText(
      "OpenCode · Ubuntu 开发机 配置卡片",
    );
    expect(within(remoteOpenCodeCard).getByText("ssh:opencode")).toBeTruthy();

    // Test Connection displays OpenCode version alongside Git / Antigravity / Codex / Pi.
    fireEvent.click(within(hostBar).getByRole("button", { name: "测试连接" }));
    const connStatus = await within(hostBar).findByRole("status");
    expect(within(connStatus).getByText("OpenCode")).toBeTruthy();
    expect(within(connStatus).getByText("opencode v2.4.5")).toBeTruthy();

    // Editing the host configures opencodeCommand and updates the remote login command.
    fireEvent.click(within(hostBar).getByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog");
    const ocCmdInput =
      within(dialog).getByLabelText<HTMLInputElement>("远端 opencode 命令");
    expect(ocCmdInput.placeholder).toBe("opencode");
    fireEvent.change(ocCmdInput, {
      target: { value: "/home/ubuntu/.local/bin/opencode" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存主机" }));

    await waitFor(() =>
      expect(
        useSshHostsStore
          .getState()
          .hosts.find(({ id }) => id === "ubuntu-oc-box")?.opencodeCommand,
      ).toBe("/home/ubuntu/.local/bin/opencode"),
    );

    const updatedOcCard = await screen.findByLabelText(
      "OpenCode · Ubuntu 开发机 配置卡片",
    );
    expect(
      within(updatedOcCard).getByText("/home/ubuntu/.local/bin/opencode"),
    ).toBeTruthy();
    fireEvent.click(
      within(updatedOcCard).getByRole("button", {
        name: "复制 OpenCode · Ubuntu 开发机 远端登录命令",
      }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "ssh -t -p 2222 ubuntu@ubuntu-oc /home/ubuntu/.local/bin/opencode auth login",
      ),
    );

    // Refreshing models on remote OpenCode fetches OpenCode models directly in the expanded grid.
    const refreshModelsBtn = within(updatedOcCard).getByRole("button", {
      name: "更新 OpenCode · Ubuntu 开发机 模型列表",
    });
    fireEvent.click(refreshModelsBtn);
    await waitFor(() =>
      expect(modelsSpy).toHaveBeenCalledWith(
        "ssh:ubuntu-oc-box:opencode",
        true,
      ),
    );
    expect(
      await within(updatedOcCard).findByText("OpenCode / Big Pickle"),
    ).toBeTruthy();

    // Independent toggle disables only remote OpenCode.
    const ocToggle = within(updatedOcCard).getByRole<HTMLButtonElement>(
      "switch",
      { name: "启用 OpenCode · Ubuntu 开发机" },
    );
    await waitFor(() => expect(ocToggle.disabled).toBe(false));
    fireEvent.click(ocToggle);
    await waitFor(async () => {
      expect(ocToggle.getAttribute("aria-checked")).toBe("false");
      expect(
        (await api.providerConfigGet("ssh:ubuntu-oc-box:opencode")).enabled,
      ).toBe(false);
    });
    expect(updatedOcCard.getAttribute("data-status")).toBe("disabled");
    selectAgentTab(/Antigravity · Ubuntu 开发机/);
    expect(
      (
        await screen.findByLabelText("Antigravity · Ubuntu 开发机 配置卡片")
      ).getAttribute("data-status"),
    ).toBe("ready");
    selectAgentTab(/Codex · Ubuntu 开发机/);
    expect(
      (
        await screen.findByLabelText("Codex · Ubuntu 开发机 配置卡片")
      ).getAttribute("data-status"),
    ).toBe("ready");
    selectAgentTab(/Pi · Ubuntu 开发机/);
    expect(
      (
        await screen.findByLabelText("Pi · Ubuntu 开发机 配置卡片")
      ).getAttribute("data-status"),
    ).toBe("ready");
  } finally {
    dismissToasts();
    cleanup();
    await useSshHostsStore.getState().remove("ubuntu-oc-box");
  }
}, 15_000);

test("WP-93: hides undetected built-in agents by default, graduates custom executable overrides, and preserves disabled installed agents", async () => {
  // Replace seeded undetected built-ins with two deterministic fixtures (one enabled, one disabled).
  useProvidersStore.setState(({ providers }) => ({
    providers: [
      ...providers.filter((p) => p.id !== "kimi" && p.id !== "minimax"),
      {
        id: "opencode",
        displayName: "OpenCode",
        status: "notInstalled",
        version: null,
        executable: null,
        capabilities: {
          loadSession: false,
          setModel: false,
          setMode: false,
          images: false,
          slashCommands: false,
          plan: false,
          usage: false,
        },
        statusDetail: null,
      },
      {
        id: "pi",
        displayName: "Pi",
        status: "notInstalled",
        version: null,
        executable: null,
        capabilities: {
          loadSession: false,
          setModel: false,
          setMode: false,
          images: false,
          slashCommands: false,
          plan: false,
          usage: false,
        },
        statusDetail: "已停用",
      },
    ],
  }));
  await useProviderConfigsStore
    .getState()
    .updateConfig("pi", { enabled: false });

  renderSettings("providers");

  const agentRail = screen.getByRole("tablist", { name: "Agent 列表" });
  // Detected built-ins are visible; undetected OpenCode & Pi do NOT appear in main list or right pane.
  expect(
    within(agentRail).getByRole("tab", { name: /Antigravity/ }),
  ).toBeTruthy();
  expect(within(agentRail).getByRole("tab", { name: /^Codex/ })).toBeTruthy();
  expect(within(agentRail).queryByRole("tab", { name: /OpenCode/ })).toBeNull();
  expect(within(agentRail).queryByRole("tab", { name: /^Pi/ })).toBeNull();
  expect(screen.queryByText("未检测到")).toBeNull();

  // Collapsed bottom micro-entry shows count and opens undetected agents on demand.
  const hiddenToggle = screen.getByRole("button", {
    name: "其他内置 Agent (2)",
  });
  expect(hiddenToggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(hiddenToggle);
  expect(hiddenToggle.getAttribute("aria-expanded")).toBe("true");

  const ocTab = within(agentRail).getByRole("tab", { name: /OpenCode/ });
  fireEvent.click(ocTab);
  const ocDetail = await screen.findByLabelText("OpenCode 配置卡片");
  fireEvent.change(within(ocDetail).getByLabelText("自定义可执行路径"), {
    target: { value: "C:\\tools\\opencode.exe" },
  });

  // Once a custom executable path is configured, OpenCode graduates into the primary list (only 1 hidden remains).
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "其他内置 Agent (1)" }),
    ).toBeTruthy(),
  );
  // Collapsing the micro-entry keeps OpenCode visible in the primary rail.
  fireEvent.click(screen.getByRole("button", { name: "其他内置 Agent (1)" }));
  expect(within(agentRail).getByRole("tab", { name: /OpenCode/ })).toBeTruthy();
  expect(within(agentRail).queryByRole("tab", { name: /^Pi/ })).toBeNull();

  // Clicking 全部重新检测 still probes enabled undetected built-ins so newly installed CLIs surface automatically.
  await useProviderConfigsStore
    .getState()
    .updateConfig("pi", { enabled: true });
  const probeSpy = vi.spyOn(api, "providerProbe");
  fireEvent.click(screen.getByRole("button", { name: "全部重新检测" }));
  await waitFor(() => expect(probeSpy).toHaveBeenCalledWith("pi"));
});

test("WP-104: Kimi Code and MiniMax Code stay folded until detected, then expose official install/login guidance", async () => {
  // Seeded mock starts with both Kimi Code and MiniMax Code undetected (auto-disabled);
  // mark MiniMax as detected-but-not-logged-in and enabled to verify both folded and login-guidance states.
  await useProviderConfigsStore
    .getState()
    .updateConfig("minimax", { enabled: true });
  useProvidersStore.setState(({ providers }) => ({
    providers: providers.map((provider) =>
      provider.id === "minimax"
        ? {
            ...provider,
            status: "notLoggedIn",
            version: "1.0.0",
            executable: "mcode",
            statusDetail: null,
            capabilities: {
              ...provider.capabilities,
              loadSession: true,
              setModel: true,
              setMode: true,
              slashCommands: true,
            },
          }
        : provider,
    ),
  }));
  renderSettings("providers");
  const agentRail = screen.getByRole("tablist", { name: "Agent 列表" });

  // Detected-but-not-logged-in MiniMax Code is visible with the official login command.
  fireEvent.click(within(agentRail).getByRole("tab", { name: /MiniMax Code/ }));
  const minimaxCard = await screen.findByLabelText("MiniMax Code 配置卡片");
  expect(
    within(minimaxCard).getByText("mcode login", { selector: "code" }),
  ).toBeTruthy();
  expect(
    within(minimaxCard).getByRole("button", {
      name: "复制 MiniMax Code 登录命令",
    }),
  ).toBeTruthy();

  // Undetected Kimi Code stays hidden behind the WP-93 collapsed micro-entry,
  // defaults to disabled, and still exposes its official install guidance.
  expect(
    within(agentRail).queryByRole("tab", { name: /Kimi Code/ }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "其他内置 Agent (1)" }));
  fireEvent.click(within(agentRail).getByRole("tab", { name: /Kimi Code/ }));
  const kimiCard = await screen.findByLabelText("Kimi Code 配置卡片");
  await waitFor(() =>
    expect(
      within(kimiCard)
        .getByRole("switch", { name: "启用 Kimi Code" })
        .getAttribute("aria-checked"),
    ).toBe("false"),
  );
  expect(within(kimiCard).getByText(/@moonshot-ai\/kimi-code/)).toBeTruthy();

  // A configured executable graduates Kimi Code into the primary rail.
  fireEvent.change(within(kimiCard).getByLabelText("自定义可执行路径"), {
    target: { value: "C:\\tools\\kimi.cmd" },
  });
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: /其他内置 Agent/ })).toBeNull(),
  );
  expect(
    within(agentRail).getByRole("tab", { name: /Kimi Code/ }),
  ).toBeTruthy();
});

test("WP-93: top env tabs, keyboard nav, per-env agent selection memory, and custom ACP env binding with orphan fallback", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  await useSshHostsStore.getState().save({
    id: "ubuntu-wp93",
    name: "Ubuntu Dev",
    host: "ubuntu-wp93.local",
    port: 22,
    user: "dev",
    identityFile: null,
    extraSshArgs: [],
    defaultRemoteRoot: "/home/dev/work",
    agyCommand: null,
    codexCommand: null,
    opencodeCommand: null,
    piCommand: null,
    enabled: true,
  });
  await useProvidersStore.getState().load();

  try {
    renderSettings("providers");

    const envTablist = screen.getByRole("tablist", { name: "运行环境切换" });
    const localTab = within(envTablist).getByRole("tab", { name: /^本机/ });
    const sshTab = within(envTablist).getByRole("tab", { name: /Ubuntu Dev/ });
    expect(localTab.getAttribute("aria-selected")).toBe("true");

    // Select Codex in Local via vertical ArrowDown keyboard nav on the left rail.
    const agyTab = within(
      screen.getByRole("tablist", { name: "Agent 列表" }),
    ).getByRole("tab", { name: /Antigravity/ });
    fireEvent.keyDown(agyTab, { key: "ArrowDown" });
    expect(await screen.findByLabelText("Codex 配置卡片")).toBeTruthy();

    // Switch to Ubuntu Dev via horizontal ArrowRight on the env tablist.
    fireEvent.keyDown(localTab, { key: "ArrowRight" });
    expect(sshTab.getAttribute("aria-selected")).toBe("true");
    expect(
      await screen.findByRole("region", { name: "Ubuntu Dev SSH 主机" }),
    ).toBeTruthy();

    // Select Pi in Ubuntu Dev, then switch back to Local and back to Ubuntu Dev -> both remember their selection.
    selectAgentTab(/Pi · Ubuntu Dev/);
    expect(
      await screen.findByLabelText("Pi · Ubuntu Dev 配置卡片"),
    ).toBeTruthy();

    fireEvent.click(localTab);
    expect(await screen.findByLabelText("Codex 配置卡片")).toBeTruthy();

    fireEvent.click(sshTab);
    expect(
      await screen.findByLabelText("Pi · Ubuntu Dev 配置卡片"),
    ).toBeTruthy();

    // Add a custom ACP agent from Ubuntu Dev -> dialog pre-selects ubuntu-wp93 and adds it to Ubuntu Dev's rail.
    fireEvent.click(screen.getByRole("button", { name: "添加自定义 Agent" }));
    const acpDialog = within(screen.getByRole("dialog"));
    expect(acpDialog.getByLabelText<HTMLSelectElement>("运行位置").value).toBe(
      "ubuntu-wp93",
    );
    fireEvent.change(acpDialog.getByLabelText("展示名称"), {
      target: { value: "Hermes Dev" },
    });
    fireEvent.change(acpDialog.getByLabelText("可执行命令"), {
      target: { value: "/home/dev/.local/bin/hermes" },
    });
    fireEvent.click(acpDialog.getByRole("button", { name: "保存" }));

    const hermesCard = await screen.findByLabelText("Hermes Dev 配置卡片");
    expect(
      within(hermesCard).getByText("ssh:ubuntu-wp93:acp:hermes-dev"),
    ).toBeTruthy();

    // Delete Ubuntu Dev host -> auto-falls back to Local tab and retains orphaned Hermes Dev in Local rail for editing/deletion.
    const hostBar = screen.getByRole("region", { name: "Ubuntu Dev SSH 主机" });
    fireEvent.click(within(hostBar).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "移除主机",
      }),
    );
    await waitFor(() =>
      expect(
        within(screen.getByRole("tablist", { name: "运行环境切换" }))
          .getByRole("tab", { name: /^本机/ })
          .getAttribute("aria-selected"),
      ).toBe("true"),
    );
    const localRail = screen.getByRole("tablist", { name: "Agent 列表" });
    expect(
      within(localRail).getByRole("tab", { name: /Hermes Dev/ }),
    ).toBeTruthy();
  } finally {
    for (const item of useCustomAcpStore.getState().items) {
      await useCustomAcpStore
        .getState()
        .remove(item.id)
        .catch(() => undefined);
    }
    for (const host of await api.sshHostList()) {
      await useSshHostsStore
        .getState()
        .remove(host.id)
        .catch(() => undefined);
    }
    vi.unstubAllGlobals();
  }
}, 15_000);

test("WP-93: empty detected environment shows clean guidance and one-click access to hidden built-ins", async () => {
  useProvidersStore.setState(({ providers }) => ({
    providers: providers.map((provider) => ({
      ...provider,
      status: "notInstalled",
      version: null,
      executable: null,
    })),
  }));

  renderSettings("providers");

  expect(screen.getByText("当前环境未检测到可用 Agent")).toBeTruthy();
  expect(screen.queryByText("未检测到")).toBeNull();

  // Clicking 配置未检测内置项 expands hidden built-ins and opens the first one for manual path configuration.
  fireEvent.click(screen.getByRole("button", { name: "配置未检测内置项" }));
  expect(
    await screen.findByLabelText("Antigravity (agy) 配置卡片"),
  ).toBeTruthy();
});

test("environment worktree override is displayed without saving it", async () => {
  vi.spyOn(api, "settingsEnvOverrides").mockResolvedValue({
    worktreeRootOverride: "D:/团队 工作树",
  });
  renderSettings("advanced");
  await screen.findByText(/已被环境变量 BRAID_WORKTREE_DIR 覆盖/);
  const field = screen.getByDisplayValue<HTMLInputElement>("D:/团队 工作树");
  expect(field.readOnly).toBe(true);
  expect(useSettingsStore.getState().settings.worktreeRoot).toBeNull();
});

test("editor saves only the latest draft on blur", async () => {
  renderSettings("general");
  const field = screen.getByLabelText("外部编辑器命令");
  const write = vi.spyOn(api, "settingsSet");
  for (const value of ["e", "ed", "edit"])
    fireEvent.change(field, { target: { value } });
  expect(write).not.toHaveBeenCalled();
  fireEvent.blur(field);
  await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
  expect(write.mock.calls[0][0].externalEditor).toBe("edit");
});

test("retention only saves a completed day count", async () => {
  renderSettings("advanced");
  const field = screen.getByLabelText("原始协议日志保留天数");
  const write = vi.spyOn(api, "settingsSet");
  for (const value of ["3", "36", "365", "3650"])
    fireEvent.change(field, { target: { value } });
  expect(write).not.toHaveBeenCalled();
  fireEvent.blur(field);
  await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
  expect(write.mock.calls[0][0].rawLogRetentionDays).toBe(3650);
});

test("general settings link open mode selector persists and is searchable in SettingsNav", async () => {
  renderSettings("general", { withNav: true });

  const search = screen.getByRole("searchbox", { name: "搜索设置" });
  fireEvent.change(search, { target: { value: "内置浏览器" } });
  expect(
    await screen.findByRole("button", { name: /网页链接打开方式/ }),
  ).toBeTruthy();

  const trigger = screen.getByRole("combobox", { name: "网页链接打开方式" });
  expect(trigger.textContent).toContain("仅本地地址用内置预览（默认）");
  expect(getLinkOpenMode()).toBe("localPreview");

  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.click(
    await screen.findByRole("option", { name: "总是使用系统默认浏览器" }),
  );
  expect(getLinkOpenMode()).toBe("system");

  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.click(
    await screen.findByRole("option", { name: "总是使用内置预览" }),
  );
  expect(getLinkOpenMode()).toBe("alwaysPreview");
});

test("WP-109: SSH host tab exposes Claude Code with claudeCommand, version probe, remote login command, and independent controls", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  await useSshHostsStore.getState().save({
    id: "ubuntu-claude-box",
    name: "Ubuntu 开发机",
    host: "ubuntu-claude",
    port: 2222,
    user: "ubuntu",
    identityFile: null,
    extraSshArgs: [],
    defaultRemoteRoot: "/home/ubuntu/work",
    agyCommand: null,
    codexCommand: null,
    claudeCommand: null,
    opencodeCommand: null,
    piCommand: null,
    enabled: true,
  });
  await useProvidersStore.getState().load();

  const modelsSpy = vi.spyOn(api, "providerModels");
  try {
    renderSettings("providers");
    selectEnvTab(/Ubuntu 开发机/);

    const hostBar = await screen.findByRole("region", {
      name: "Ubuntu 开发机 SSH 主机",
    });

    // All five built-in remote agent tabs render in the left rail, including Claude Code.
    const agentRail = screen.getByRole("tablist", { name: "Agent 列表" });
    expect(
      within(agentRail).getByRole("tab", {
        name: /Antigravity · Ubuntu 开发机/,
      }),
    ).toBeTruthy();
    expect(
      within(agentRail).getByRole("tab", { name: /Codex · Ubuntu 开发机/ }),
    ).toBeTruthy();
    expect(
      within(agentRail).getByRole("tab", {
        name: /Claude Code · Ubuntu 开发机/,
      }),
    ).toBeTruthy();
    expect(
      within(agentRail).getByRole("tab", { name: /OpenCode · Ubuntu 开发机/ }),
    ).toBeTruthy();
    expect(
      within(agentRail).getByRole("tab", { name: /Pi · Ubuntu 开发机/ }),
    ).toBeTruthy();

    selectAgentTab(/Claude Code · Ubuntu 开发机/);
    const remoteClaudeCard = await screen.findByLabelText(
      "Claude Code · Ubuntu 开发机 配置卡片",
    );
    expect(within(remoteClaudeCard).getByText("ssh:claude")).toBeTruthy();

    // Test Connection displays Claude Code version alongside other remote agents.
    fireEvent.click(within(hostBar).getByRole("button", { name: "测试连接" }));
    const connStatus = await within(hostBar).findByRole("status");
    expect(within(connStatus).getByText("Claude Code")).toBeTruthy();
    expect(within(connStatus).getByText("2.1.341 (Claude Code)")).toBeTruthy();

    // Editing the host configures claudeCommand and updates the remote login command.
    fireEvent.click(within(hostBar).getByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog");
    const claudeCmdInput =
      within(dialog).getByLabelText<HTMLInputElement>("远端 claude 命令");
    expect(claudeCmdInput.placeholder).toBe("claude");
    fireEvent.change(claudeCmdInput, {
      target: { value: "/home/ubuntu/.local/bin/claude" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存主机" }));

    await waitFor(() =>
      expect(
        useSshHostsStore
          .getState()
          .hosts.find(({ id }) => id === "ubuntu-claude-box")?.claudeCommand,
      ).toBe("/home/ubuntu/.local/bin/claude"),
    );

    const updatedClaudeCard = await screen.findByLabelText(
      "Claude Code · Ubuntu 开发机 配置卡片",
    );
    expect(
      within(updatedClaudeCard).getByText("/home/ubuntu/.local/bin/claude"),
    ).toBeTruthy();
    fireEvent.click(
      within(updatedClaudeCard).getByRole("button", {
        name: "复制 Claude Code · Ubuntu 开发机 远端登录命令",
      }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "ssh -t -p 2222 ubuntu@ubuntu-claude /home/ubuntu/.local/bin/claude auth login",
      ),
    );

    // Refreshing models on remote Claude Code fetches Claude models.
    const refreshModelsBtn = within(updatedClaudeCard).getByRole("button", {
      name: "更新 Claude Code · Ubuntu 开发机 模型列表",
    });
    fireEvent.click(refreshModelsBtn);
    await waitFor(() =>
      expect(modelsSpy).toHaveBeenCalledWith(
        "ssh:ubuntu-claude-box:claude",
        true,
      ),
    );
    expect(
      await within(updatedClaudeCard).findByText("Claude Sonnet 4.5"),
    ).toBeTruthy();

    // Independent enable switch disables only remote Claude Code without affecting others.
    const claudeToggle = within(updatedClaudeCard).getByRole<HTMLButtonElement>(
      "switch",
      { name: "启用 Claude Code · Ubuntu 开发机" },
    );
    await waitFor(() => expect(claudeToggle.disabled).toBe(false));
    fireEvent.click(claudeToggle);
    await waitFor(async () => {
      expect(claudeToggle.getAttribute("aria-checked")).toBe("false");
      expect(
        (await api.providerConfigGet("ssh:ubuntu-claude-box:claude")).enabled,
      ).toBe(false);
    });
    expect(updatedClaudeCard.getAttribute("data-status")).toBe("disabled");
    selectAgentTab(/Codex · Ubuntu 开发机/);
    expect(
      (
        await screen.findByLabelText("Codex · Ubuntu 开发机 配置卡片")
      ).getAttribute("data-status"),
    ).toBe("ready");
  } finally {
    dismissToasts();
    cleanup();
    await useSshHostsStore.getState().remove("ubuntu-claude-box");
  }
}, 15_000);
