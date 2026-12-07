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
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { bindAppearance, useSettingsStore } from "../../stores/settings";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useUiStore } from "../../stores/ui";
import { SettingsView, useProviderConfigsStore } from "./index";

let unbindAppearance: (() => void) | undefined;

beforeEach(async () => {
  localStorage.clear();
  useProviderConfigsStore.getState().resetAll();
  await useProvidersStore.getState().load();
  await useSettingsStore.getState().save({
    theme: "dark",
    density: "compact",
    fontSize: 13,
    enterToSend: true,
    defaultProvider: "agy",
    defaultApprovalPolicy: "ask",
    maxConcurrentTasks: 4,
    idleReclaimMinutes: 30,
    externalEditor: "code",
    rawLogRetentionDays: 14,
    locale: "zh-CN",
    onboarded: true,
  });
  useUiStore.setState({ view: "settings", selectedTaskId: null });
  unbindAppearance = bindAppearance();
});

afterEach(() => {
  unbindAppearance?.();
  unbindAppearance = undefined;
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

function renderSettings(
  initialCategory?: Parameters<typeof SettingsView>[0]["initialCategory"],
) {
  return render(
    <TooltipProvider>
      <SettingsView initialCategory={initialCategory} />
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
  const claudeCard = screen.getByLabelText("Claude Code 配置卡片");

  await waitFor(() => expect(agyCard.textContent).toContain("5 个模型"));
  expect(agyCard.getAttribute("data-status")).toBe("ready");
  expect(claudeCard.getAttribute("data-status")).toBe("notLoggedIn");
  expect(claudeCard.textContent).toContain("claude login");

  // Switch claude to notInstalled via mock status bar.
  fireEvent.click(within(claudeCard).getByRole("button", { name: "未安装" }));
  await waitFor(() =>
    expect(claudeCard.getAttribute("data-status")).toBe("notInstalled"),
  );
  expect(claudeCard.textContent).toContain("未安装");

  // Switch claude to ready and verify all three states render cleanly.
  fireEvent.click(within(claudeCard).getByRole("button", { name: "可用" }));
  await waitFor(() =>
    expect(claudeCard.getAttribute("data-status")).toBe("ready"),
  );

  // Copy login command and re-probe.
  fireEvent.click(
    within(agyCard).getByRole("button", {
      name: "复制 Antigravity (agy) 登录命令",
    }),
  );
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("agy"));

  fireEvent.click(
    within(agyCard).getByRole("button", { name: "重新检测 Antigravity (agy)" }),
  );
  await waitFor(() => expect(probeSpy).toHaveBeenCalledWith("agy"));

  // Expand provider config form and update processMode + executable + args + env.
  fireEvent.click(
    within(agyCard).getByRole("button", { name: "启动配置与进程模式" }),
  );
  fireEvent.click(within(agyCard).getByRole("radio", { name: /每任务独立/ }));
  expect(useProviderConfigsStore.getState().getConfig("agy").processMode).toBe(
    "perTask",
  );

  fireEvent.change(within(agyCard).getByLabelText("自定义可执行路径"), {
    target: { value: "D:\\工具 目录\\agy.exe" },
  });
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
});

test("provider switch persists the disabled state and probes only after re-enabling", async () => {
  const probe = vi.spyOn(api, "providerProbe");
  const save = vi.spyOn(api, "providerConfigSet");
  renderSettings("providers");

  const card = screen.getByLabelText("Codex 配置卡片");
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
  expect(detect.disabled).toBe(true);
  expect(login.disabled).toBe(true);
  expect(probe).not.toHaveBeenCalled();
  fireEvent.click(
    within(card).getByRole("button", { name: "启动配置与进程模式" }),
  );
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

test("navigates across all five settings categories and supports system theme", async () => {
  renderSettings();

  expect(screen.getByRole("heading", { name: "通用" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "外观" }));
  expect(screen.getByRole("heading", { name: "外观" })).toBeTruthy();
  fireEvent.click(screen.getByRole("radio", { name: /跟随系统/ }));
  await waitFor(() =>
    expect(useSettingsStore.getState().settings.theme).toBe("system"),
  );

  fireEvent.click(screen.getByRole("button", { name: "Providers" }));
  expect(screen.getByRole("heading", { name: "Providers" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "快捷键" }));
  expect(screen.getByRole("heading", { name: "快捷键" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "高级" }));
  expect(screen.getByRole("heading", { name: "高级" })).toBeTruthy();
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
  const card = await screen.findByRole("article", { name: "dev-gpu SSH 主机" });
  try {
    fireEvent.click(within(card).getByRole("button", { name: "编辑" }));
    const edit = screen.getByRole("dialog", { name: "编辑 SSH 主机" });
    fireEvent.change(within(edit).getByLabelText("展示名称"), {
      target: { value: "开发机" },
    });
    fireEvent.click(within(edit).getByRole("button", { name: "保存主机" }));
    const updated = await screen.findByRole("article", {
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
    fireEvent.click(within(updated).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "移除主机",
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("article", { name: "开发机 SSH 主机" }),
      ).toBeNull(),
    );
    expect(await api.sshHostList()).toEqual([]);
  } finally {
    for (const host of await api.sshHostList())
      await useSshHostsStore.getState().remove(host.id);
  }
});
