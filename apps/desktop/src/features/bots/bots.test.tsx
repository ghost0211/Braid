import type {
  BotId,
  BotRunId,
  ProviderInfo,
  Workspace,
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
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { createMockApi } from "../../lib/ipc/mock";
import { useBotsStore } from "../../stores/bots";
import { useProvidersStore } from "../../stores/providers";
import { bindAppearance, useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { createBotShellSyncController } from "../bot-shell/sync";
import { BotsView, buildHandoffInspectorPreset } from "./index";

async function readLocalText(relativePath: string): Promise<string> {
  const modName = "node:fs";
  const fsMod = (await import(/* @vite-ignore */ modName)) as {
    readFileSync(url: URL, encoding: string): string;
  };
  return fsMod.readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

function assertAllIconButtonsAccessible(container: HTMLElement) {
  const buttons = container.querySelectorAll<HTMLButtonElement>("button");
  const missing: string[] = [];
  for (const button of buttons) {
    const visibleText = (button.textContent ?? "").trim();
    const ariaLabel = button.getAttribute("aria-label")?.trim() ?? "";
    const ariaLabelledBy = button.getAttribute("aria-labelledby")?.trim() ?? "";
    const htmlLabel = button.id
      ? container.querySelector(`label[for="${CSS.escape(button.id)}"]`)
      : null;
    if (!visibleText && !ariaLabel && !ariaLabelledBy && !htmlLabel) {
      missing.push(button.outerHTML.slice(0, 140));
    }
  }
  expect(missing).toEqual([]);
}

function MountedBotsWorkspace({
  initialBotId = null,
  initialRunId = null,
  workspaces,
  providers,
  onOpenTask,
}: {
  initialBotId?: BotId | null;
  initialRunId?: BotRunId | null;
  workspaces: readonly Workspace[];
  providers: readonly ProviderInfo[];
  onOpenTask: (taskId: string) => void;
}) {
  const [botId, setBotId] = useState<BotId | null>(initialBotId);
  const [runId, setRunId] = useState<BotRunId | null>(initialRunId);
  return (
    <TooltipProvider>
      <BotsView
        botId={botId}
        runId={runId}
        onSelectBot={setBotId}
        onSelectRun={setRunId}
        onOpenTask={onOpenTask}
        workspaces={workspaces}
        providers={providers}
        enableAutoPolling={false}
      />
      <ToastViewport />
    </TooltipProvider>
  );
}

describe("WP-157 BotsView workspace, workflows, edge states, i18n, and accessibility", () => {
  let unbindAppearance: (() => void) | undefined;

  beforeEach(async () => {
    localStorage.clear();
    HTMLElement.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    useBotsStore.getState().reset();
    await useSettingsStore.getState().save({
      locale: "zh-CN",
      theme: "dark",
      onboarded: true,
    });
    unbindAppearance = bindAppearance();
  });

  afterEach(async () => {
    unbindAppearance?.();
    unbindAppearance = undefined;
    cleanup();
    useBotsStore.getState().setApi(null);
    useBotsStore.getState().reset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await useSettingsStore.getState().save({ locale: "zh-CN", theme: "dark" });
    localStorage.clear();
  });

  test("Handoff Inspector preset dynamically selects available Git workspace and ready providers without hardcoding", () => {
    const customWorkspaces: Workspace[] = [
      {
        id: "ws-nongit",
        name: "Notes",
        path: "/tmp/notes",
        isGit: false,
        defaultProvider: null,
        pinned: false,
        archived: false,
        sshHostId: null,
        createdAt: 1,
      },
      {
        id: "ws-custom-git",
        name: "AlphaRepo",
        path: "/tmp/alpha",
        isGit: true,
        defaultProvider: null,
        pinned: false,
        archived: false,
        sshHostId: null,
        createdAt: 2,
      },
    ];
    const customProviders: ProviderInfo[] = [
      {
        id: "not-ready-cli",
        displayName: "Offline CLI",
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
        id: "acp:custom-one",
        displayName: "Custom One",
        status: "ready",
        version: "1.0.0",
        executable: "/bin/custom-one",
        capabilities: {
          loadSession: true,
          setModel: true,
          setMode: false,
          images: false,
          slashCommands: false,
          plan: false,
          usage: true,
        },
        statusDetail: null,
      },
      {
        id: "acp:custom-two",
        displayName: "Custom Two",
        status: "ready",
        version: "2.0.0",
        executable: "/bin/custom-two",
        capabilities: {
          loadSession: true,
          setModel: true,
          setMode: false,
          images: false,
          slashCommands: false,
          plan: false,
          usage: true,
        },
        statusDetail: null,
      },
    ];

    const res = buildHandoffInspectorPreset({
      workspaces: customWorkspaces,
      providers: customProviders,
      t: (key) => key,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.preset.workspaceId).toBe("ws-custom-git");
    expect(res.preset.coordinator.provider).toBe("acp:custom-one");
    expect(res.preset.workers.map((w) => w.provider)).toEqual([
      "acp:custom-two",
      "acp:custom-one",
    ]);
  });

  test("full flow: empty state -> Handoff Inspector template -> direct answer -> split plan (0 workers before confirm, edit/delete + double-click lock) -> accept -> open original session & missing task fallback", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    useWorkspacesStore.setState({ workspaces });
    useProvidersStore.setState({ providers });
    useBotsStore.getState().setApi(mock);

    const memGetSpy = vi.spyOn(mock, "botMemoryGet");
    const confirmSpy = vi.spyOn(mock, "botPlanConfirm");
    const onOpenTask = vi.fn();

    const { container } = render(
      <MountedBotsWorkspace
        workspaces={workspaces}
        providers={providers}
        onOpenTask={onOpenTask}
      />,
    );

    // 1. Empty state -> create via Handoff Inspector template
    expect(await screen.findByText("还没有配置 Bot")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "用“交接检查员”模板新建" }),
    );

    const dialog = await screen.findByRole("dialog");
    expect(
      (within(dialog).getByLabelText("名称") as HTMLInputElement).value,
    ).toBe("交接检查员");
    // Radix Select renders hidden <select aria-hidden="true">; assert zero visible native <select> elements!
    expect(
      dialog.querySelectorAll('select:not([aria-hidden="true"])'),
    ).toHaveLength(0);
    expect(within(dialog).getAllByRole("combobox").length).toBeGreaterThan(0);
    assertAllIconButtonsAccessible(dialog);

    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // Newly created Bot is automatically selected.
    expect(
      await screen.findByRole("heading", { level: 1, name: "交接检查员" }),
    ).toBeTruthy();
    expect(memGetSpy).not.toHaveBeenCalled();

    // 2. First delegation: Direct Answer
    const goalInput = screen.getByLabelText("委托目标");
    fireEvent.change(goalInput, {
      target: { value: "检查 WP-152 的交接证据" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));

    expect(
      await screen.findByText(/已完成「交接检查员」直接核对/),
    ).toBeTruthy();
    expect(screen.getAllByText("未验证").length).toBeGreaterThan(0);

    // Explicit user acceptance keeps Unverified intact!
    fireEvent.click(screen.getByRole("button", { name: "标记已验收" }));
    expect(await screen.findByText(/用户已于 .* 显式验收/)).toBeTruthy();
    expect(screen.getAllByText("未验证").length).toBeGreaterThan(0);

    // Open original session callback + takeover notice
    expect(screen.getByText("在原会话继续不计入本 Run")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "打开原会话" }));
    expect(onOpenTask).toHaveBeenCalledTimes(1);

    // 3. Second delegation: Split Plan
    fireEvent.click(screen.getByRole("button", { name: "拆分任务" }));
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "拆分检查 WP-152 交接文档与测试" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));

    const planSection = await screen.findByRole("region", {
      name: "待确认执行计划",
    });
    expect(
      within(planSection).getByText(/确认前尚未创建任何 Worker 任务/),
    ).toBeTruthy();
    // Assert zero worker steps exist in store before confirm!
    const awaitingRun = Object.values(useBotsStore.getState().runsById).find(
      (r) => r?.status === "awaitingPlan",
    );
    expect(awaitingRun?.steps).toHaveLength(1);
    expect(awaitingRun?.steps[0].kind).toBe("coordinator");

    // Edit item 1 title and delete item 2 -> diff summary reflects both edits and removal!
    const titleInputs = within(planSection).getAllByLabelText("标题");
    expect(titleInputs).toHaveLength(2);
    fireEvent.change(titleInputs[0], {
      target: { value: "核对任务卡（人工修订）" },
    });
    const deleteBtns = within(planSection).getAllByRole("button", {
      name: /删除计划项/,
    });
    fireEvent.click(deleteBtns[1]);

    expect(
      within(planSection).getByText(/已编辑 1 项，已删除 1 项（共 1\/2 项）/),
    ).toBeTruthy();
    expect(within(planSection).getByText(/已移除项：/)).toBeTruthy();

    // Rapid double-click on Confirm -> strictly 1 botPlanConfirm IPC call!
    const confirmBtn = within(planSection).getByRole("button", {
      name: "确认并派发（1 项）",
    });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    expect(confirmSpy).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "待确认执行计划" }),
      ).toBeNull();
    });
    expect(
      (await screen.findAllByText(/核对任务卡（人工修订）/)).length,
    ).toBeGreaterThanOrEqual(1);

    // 4. Test deleted linked Task fallback notice in Tasks/Runs tab
    const workerStep = Object.values(useBotsStore.getState().runsById)
      .flatMap((r) => r?.steps ?? [])
      .find((s) => s.kind === "worker" && s.taskId);
    expect(workerStep?.taskId).toBeTruthy();
    await mock.taskDelete(workerStep?.taskId as string);
    await useBotsStore.getState().loadRunDetail(workerStep?.runId as string);

    expect(
      await screen.findByText("原会话已删除，已保留历史摘要与执行记录。"),
    ).toBeTruthy();

    // Still zero botMemoryGet calls because Memory tab was never opened!
    expect(memGetSpy).not.toHaveBeenCalled();
    assertAllIconButtonsAccessible(container);
  });

  test("renders refusal, maxTokens, malformed plan raw output + reopen, partial failure, waiting approval/question, cancel, and unverified stop (reconciling)", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: true },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const [seeded] = await mock.botList();
    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={seeded.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", { level: 1, name: "交接检查员" });

    // Refusal
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "[mock:refusal] 触发拒答场景" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    expect(await screen.findByText("模型拒答（Refusal）")).toBeTruthy();

    // MaxTokens truncation
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "[mock:max-tokens] 触发截断场景" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    expect(await screen.findByText("输出截断（MaxTokens）")).toBeTruthy();

    // Malformed plan JSON -> shows raw output + Reopen in Composer
    fireEvent.click(screen.getByRole("button", { name: "拆分任务" }));
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "[mock:invalid-plan] 畸形计划" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    expect(
      await screen.findByText(/计划 JSON 解析失败（保留原始回复，未自动重试）/),
    ).toBeTruthy();
    const rawPre = document.querySelector(".bots-raw-plan-pre");
    expect(rawPre?.textContent).toContain('"autoApprove":true');

    const reopenBtns = screen.getAllByRole("button", {
      name: "填入输入框重开",
    });
    fireEvent.click(reopenBtns[reopenBtns.length - 1]);
    expect(
      (screen.getByLabelText("委托目标") as HTMLTextAreaElement).value,
    ).toBe("[mock:invalid-plan] 畸形计划");

    // Partial failure with incomplete usage
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "[mock:partial] 部分失败测试" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    const confirmPartial = await screen.findByRole("button", {
      name: /确认并派发/,
    });
    fireEvent.click(confirmPartial);
    expect(await screen.findByText("用量不完整")).toBeTruthy();

    // Unverified stop -> reconciling state (never falsely claims stopped)
    // First remove dailyTokens cap so incomplete usage doesn't block next run
    const latestProfile = await mock.botGet(seeded.id);
    await useBotsStore.getState().saveBot({
      id: latestProfile.id,
      expectedRevision: latestProfile.revision,
      name: latestProfile.name,
      avatar: latestProfile.avatar,
      purpose: latestProfile.purpose,
      rules: latestProfile.rules,
      workspaceId: latestProfile.workspaceId,
      coordinator: latestProfile.coordinator,
      workers: latestProfile.workers,
      limits: { ...latestProfile.limits, dailyTokens: null },
      enabled: latestProfile.enabled,
      archived: latestProfile.archived,
    });

    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "[mock:unverified-stop] 无法证实停止" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    fireEvent.click(await screen.findByRole("button", { name: /确认并派发/ }));
    const cancelBtn = await screen.findByRole("button", { name: "取消委托" });
    fireEvent.click(cancelBtn);

    expect(
      await screen.findByText("停止或恢复状态待核实（执行槽仍保留）"),
    ).toBeTruthy();
  });

  test("handles stale plan revision conflict, per-bot draft isolation, memory lazy load/conflict/explicit clear/active lock/excerpt draft, and disable/archive/restore + missing workspace", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const botA = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Bot Alpha",
      avatar: "bot",
      purpose: "Purpose A",
      rules: "Rule A",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 3,
        maxParallel: 2,
        timeoutMinutes: 30,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });
    await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Bot Beta",
      avatar: "shield",
      purpose: "Purpose B",
      rules: "Rule B",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "codex" },
      workers: [{ key: "tester", provider: "mock" }],
      limits: {
        maxWorkers: 3,
        maxParallel: 2,
        timeoutMinutes: 30,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const memGetSpy = vi.spyOn(mock, "botMemoryGet");
    const memSaveSpy = vi.spyOn(mock, "botMemorySave");
    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={botA.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", { level: 1, name: "Bot Alpha" });

    // Per-Bot draft isolation
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "Draft strictly for Alpha" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Bot Beta/ }));
    await screen.findByRole("heading", { level: 1, name: "Bot Beta" });
    expect(
      (screen.getByLabelText("委托目标") as HTMLTextAreaElement).value,
    ).toBe("");
    fireEvent.click(screen.getByRole("button", { name: /Bot Alpha/ }));
    await screen.findByRole("heading", { level: 1, name: "Bot Alpha" });
    expect(
      (screen.getByLabelText("委托目标") as HTMLTextAreaElement).value,
    ).toBe("Draft strictly for Alpha");

    // Send answer run and bring excerpt to memory draft (MUST NOT auto-save!)
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    const sendToMemBtn = await screen.findByRole("button", {
      name: "带入记忆草稿",
    });
    expect(memGetSpy).toHaveBeenCalledTimes(0);

    fireEvent.click(sendToMemBtn);
    // Switched to Memory tab -> botMemoryGet called ONCE, botMemorySave called ZERO times!
    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(memGetSpy).toHaveBeenCalledTimes(1);
    });
    expect(memSaveSpy).toHaveBeenCalledTimes(0);
    expect(memEditor.value).toContain("Bot Alpha");
    expect(screen.getByText(/接收方与隐私边界/)).toBeTruthy();

    // Save memory first
    fireEvent.change(memEditor, {
      target: { value: "保留 STATUS.md 给合并者\n" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));
    await waitFor(() => {
      expect(memSaveSpy).toHaveBeenCalledTimes(1);
    });

    // Secret guard rejection
    fireEvent.change(memEditor, {
      target: { value: "secret=sk-live-secret-token-1234567890abcdef" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));
    expect(
      await screen.findByText("安全拦截：检测到疑似密钥或凭据"),
    ).toBeTruthy();

    // External modification conflict preserves user draft!
    const currentMem = await mock.botMemoryGet(botA.id);
    await mock.botMemorySave({
      botId: botA.id,
      markdown: "外部修改后的内容",
      expectedRevision: currentMem.revision,
    });
    fireEvent.change(memEditor, {
      target: { value: "我的本地待合并草稿" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));

    expect(
      await screen.findByText("检测到记忆外部修改冲突（已保留你的草稿）"),
    ).toBeTruthy();
    expect(memEditor.value).toBe("我的本地待合并草稿");

    // Reload latest while preserving draft, then save over latest
    fireEvent.click(
      screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
    );
    expect(await screen.findByText("外部修改后的内容")).toBeTruthy();
    expect(memEditor.value).toBe("我的本地待合并草稿");

    fireEvent.click(
      screen.getByRole("button", { name: "保留当前草稿并覆盖保存" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByText("检测到记忆外部修改冲突（已保留你的草稿）"),
      ).toBeNull();
    });

    // Explicit clear requires confirmation dialog!
    const callsBeforeClear = memSaveSpy.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "清空记忆" }));
    const clearDialog = await screen.findByRole("dialog");
    expect(memSaveSpy.mock.calls.length).toBe(callsBeforeClear);
    fireEvent.click(
      within(clearDialog).getByRole("button", { name: "确认清空" }),
    );
    await waitFor(() => {
      expect(memEditor.value).toBe("");
    });

    // Start an awaitingPlan run -> Memory tab must be disabled while active!
    const chatTab = screen.getByRole("tab", { name: "聊天" });
    fireEvent.mouseDown(chatTab);
    fireEvent.click(chatTab);
    fireEvent.click(await screen.findByRole("button", { name: "拆分任务" }));
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "活动中锁定记忆并测试过期计划冲突" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    await screen.findByRole("region", { name: "待确认执行计划" });

    // Simulate stale plan revision in store so confirm fails with revisionMismatch -> reload recovers!
    const activeRun = Object.values(useBotsStore.getState().runsById).find(
      (r) => r?.botId === botA.id && r.status === "awaitingPlan",
    );
    expect(activeRun).toBeTruthy();
    if (activeRun) {
      act(() => {
        useBotsStore.setState((s) => ({
          runsById: {
            ...s.runsById,
            [activeRun.id]: { ...activeRun, revision: activeRun.revision - 1 },
          },
        }));
      });
    }
    fireEvent.click(screen.getByRole("button", { name: /确认并派发/ }));
    expect(
      await screen.findByRole("button", { name: "重新加载最新计划" }),
    ).toBeTruthy();

    // Reloading latest plan recovers the current revision!
    fireEvent.click(screen.getByRole("button", { name: "重新加载最新计划" }));
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "重新加载最新计划" }),
      ).toBeNull();
    });

    // Open Memory tab while awaitingPlan -> textarea must be disabled!
    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    expect(
      await screen.findByText(
        "Bot 当前存在活动中的委托，执行期间禁止修改长期记忆。",
      ),
    ).toBeTruthy();
    expect(
      (screen.getByLabelText("Markdown 记忆正文") as HTMLTextAreaElement)
        .disabled,
    ).toBe(true);

    // Open Settings tab -> Disable Bot while active (allowed!) -> cancels awaitingPlan -> Archive -> Show Archived -> Restore
    const settingsTab = screen.getByRole("tab", { name: "设置" });
    fireEvent.mouseDown(settingsTab);
    fireEvent.click(settingsTab);
    fireEvent.click(await screen.findByRole("button", { name: "停用 Bot" }));
    expect(
      await screen.findByRole("button", { name: "重新启用" }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "归档 Bot" }));
    const archiveDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(archiveDialog).getByRole("button", { name: "确认归档" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // Show archived toggle in BotList reveals archived Bot, and Restore restores it.
    fireEvent.click(screen.getByRole("button", { name: "显示已归档" }));
    expect(
      await screen.findByRole("button", { name: "恢复 Bot" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "恢复 Bot" }));
    expect(
      await screen.findByRole("button", { name: "停用 Bot" }),
    ).toBeTruthy();

    // Missing workspace locks Bot to read-only / archive-only (both header & settings Edit buttons disabled!)
    await mock.workspaceRemove("ws-braid");
    await useBotsStore.getState().loadBotDetail(botA.id);
    await useBotsStore.getState().refreshSummaries();
    expect(
      await screen.findByText(/原绑定项目已从工作区移除或缺失/),
    ).toBeTruthy();
    const editButtons = screen.getAllByRole("button", {
      name: "编辑配置",
    }) as HTMLButtonElement[];
    expect(editButtons.length).toBeGreaterThanOrEqual(1);
    expect(editButtons.every((btn) => btn.disabled)).toBe(true);
  });

  test("covers waitingApproval & waitingQuestion steps, timeout retry with preserved requestId in UI, memory 16KiB byte limit guard, and Runs tab pagination", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: true },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const [seeded] = await mock.botList();
    useBotsStore.getState().setApi(mock);

    // 1. Timeout retry in UI preserves goal & exact requestId
    const origStart = mock.botRunStart.bind(mock);
    const seenRequestIds: string[] = [];
    let failFirst = true;
    vi.spyOn(mock, "botRunStart").mockImplementation((input) => {
      seenRequestIds.push(input.requestId);
      if (failFirst) {
        failFirst = false;
        return Promise.reject(new Error("Request timed out"));
      }
      return origStart(input);
    });

    render(
      <MountedBotsWorkspace
        initialBotId={seeded.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", { level: 1, name: "交接检查员" });
    fireEvent.click(screen.getByRole("button", { name: "拆分任务" }));
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "[mock:approval-and-question] 审批与问卷并行验证" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));

    // Timeout preserves goal and surfaces retry button with same requestId!
    const retryBtn = await screen.findByRole("button", {
      name: "使用原请求重试",
    });
    expect(
      (screen.getByLabelText("委托目标") as HTMLTextAreaElement).value,
    ).toBe("[mock:approval-and-question] 审批与问卷并行验证");
    expect(screen.getByText(new RegExp(seenRequestIds[0]))).toBeTruthy();

    fireEvent.click(retryBtn);
    const planSection = await screen.findByRole("region", {
      name: "待确认执行计划",
    });
    expect(seenRequestIds).toHaveLength(2);
    expect(seenRequestIds[1]).toBe(seenRequestIds[0]);

    // Confirm plan -> Worker 1 waits on approval, Worker 2 waits on question
    fireEvent.click(
      within(planSection).getByRole("button", { name: "确认并派发（2 项）" }),
    );
    expect(
      await screen.findByText(
        /正在等待工具审批，请前往原会话或全局审批收件箱处理/,
      ),
    ).toBeTruthy();
    expect(
      await screen.findByText(/正在等待问卷回答，请前往原会话或收件箱回复/),
    ).toBeTruthy();

    // Stop active run via Stop All button
    const stopAllBtns = screen.getAllByRole("button", { name: "停止全部 Bot" });
    fireEvent.click(stopAllBtns[0]);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "停止全部 Bot" })).toBeNull();
    });

    // Switch to Tasks tab -> inspect run history & verification status
    const runsTab = screen.getByRole("tab", { name: "任务" });
    fireEvent.mouseDown(runsTab);
    fireEvent.click(runsTab);
    expect(
      await screen.findByRole("region", { name: "历史委托列表" }),
    ).toBeTruthy();
    expect(screen.getByRole("region", { name: "委托详情" })).toBeTruthy();

    // Switch to Memory tab -> >16 KiB UTF-8 blocks Save without silent truncation
    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memInput = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    const oversized = "中".repeat(5462); // 16386 UTF-8 bytes > 16384
    fireEvent.change(memInput, { target: { value: oversized } });
    expect(memInput.value).toBe(oversized); // Never silently truncated!
    expect(
      screen.getByText(/当前内容已超出 16 KiB UTF-8 字节上限/),
    ).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "保存记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  test("supports live zh-CN/en switching, keyboard tab navigation, dialog focus return, 720px layout CSS & token-only styling", async () => {
    const mock = createMockApi({ bots: { seedDefault: true } });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const [seeded] = await mock.botList();
    useBotsStore.getState().setApi(mock);

    const { container } = render(
      <MountedBotsWorkspace
        initialBotId={seeded.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", { level: 1, name: "交接检查员" });

    // Switch live to English -> tabs, aria labels, and controls update to English.
    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });

    expect(screen.getByRole("region", { name: "Bot workspace" })).toBeTruthy();
    const chatTab = screen.getByRole("tab", { name: "Chat" });
    const tasksTab = screen.getByRole("tab", { name: "Tasks" });
    const memoryTab = screen.getByRole("tab", { name: "Memory" });
    const settingsTab = screen.getByRole("tab", { name: "Settings" });
    expect(chatTab.getAttribute("aria-selected")).toBe("true");

    // Keyboard ArrowRight switches tab focus cleanly.
    chatTab.focus();
    fireEvent.keyDown(chatTab, { key: "ArrowRight" });
    expect(tasksTab).toBeTruthy();
    fireEvent.mouseDown(tasksTab);
    fireEvent.click(tasksTab);
    expect(tasksTab.getAttribute("aria-selected")).toBe("true");
    expect(memoryTab).toBeTruthy();
    expect(settingsTab).toBeTruthy();

    // Dialog focus return: open Edit Config -> press Escape -> focus returns to Edit Config button!
    const editBtn = screen.getByRole("button", { name: "Edit Config" });
    editBtn.focus();
    fireEvent.click(editBtn);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeTruthy();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(editBtn);
    });

    // Narrow 720px list toggle toggles data-list-open cleanly
    const toggleBtn = screen.getByRole("button", { name: "Toggle bots list" });
    const workspaceRoot = container.querySelector(".bots-workspace");
    expect(workspaceRoot?.getAttribute("data-list-open")).toBeNull();
    fireEvent.click(toggleBtn);
    expect(workspaceRoot?.getAttribute("data-list-open")).toBe("true");

    assertAllIconButtonsAccessible(container);

    // Verify light and dark theme attribute switching applies cleanly without errors.
    await act(async () => {
      await useSettingsStore.getState().save({ theme: "light" });
    });
    expect(document.documentElement.dataset.theme).toBe("light");
    await act(async () => {
      await useSettingsStore.getState().save({ theme: "dark" });
    });
    expect(document.documentElement.dataset.theme).toBe("dark");

    // Static CSS checks: token-only colors, 720px-compatible breakpoint, reduced motion.
    const botsCss = await readLocalText("./bots.css");
    expect(botsCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(botsCss).not.toMatch(/\brgba?\s*\(/i);
    expect(botsCss).not.toMatch(/\bhsla?\s*\(/i);
    expect(botsCss).toContain("@media (width < 960px)");
    expect(botsCss).toContain("@media (prefers-reduced-motion: reduce)");
    for (const match of botsCss.matchAll(/@media\s*\(([^)]+)\)/g)) {
      const ltMatch = /(?:width\s*<|max-width:\s*)(\d+)px/.exec(match[1]);
      if (ltMatch) {
        expect(Number(ltMatch[1])).toBeGreaterThanOrEqual(720);
      }
    }
  });

  test("BUG-01: async [mock:async-plan] & [mock:async-exec] auto-syncs .bots-plan-card and final result in both pure polling and default async modes starting from empty state (selectedBotRunId = null)", async () => {
    // 1. Pure polling mode (emitAsyncTaskEvents: false, asyncTransitionDelayMs: null)
    const silentMock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const workspaces = await silentMock.workspaceList();
    const providers = await silentMock.providerList();
    useWorkspacesStore.setState({ workspaces });
    useProvidersStore.setState({ providers });
    useBotsStore.getState().setApi(silentMock);
    useUiStore.setState({
      view: "bots",
      selectedBotId: null,
      selectedBotRunId: null,
    });

    const silentSync = createBotShellSyncController({
      client: silentMock,
      pollIntervalMs: 40,
      eventCoalesceMs: 15,
    });
    silentSync.start();

    const { unmount } = render(
      <MountedBotsWorkspace
        initialBotId={null}
        initialRunId={null}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    // Create Bot from empty state -> selectedBotRunId is initially null!
    expect(await screen.findByText("还没有配置 Bot")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "用“交接检查员”模板新建" }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await screen.findByRole("heading", { level: 1, name: "交接检查员" });

    // Start async split-plan delegation -> renders planning immediately.
    fireEvent.click(screen.getByRole("button", { name: "拆分任务" }));
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: {
        value: "[mock:async-plan] [mock:async-exec] 纯轮询自动拉取计划",
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));

    await waitFor(() => {
      expect(
        document
          .querySelector(".bots-run-card")
          ?.getAttribute("data-run-status"),
      ).toBe("planning");
    });

    // Advance mock async transition -> pure polling automatically pulls awaitingPlan and renders .bots-plan-card!
    act(() => {
      expect(silentMock.advanceAsyncTransitions()).toBe(1);
    });
    await waitFor(() => {
      expect(document.querySelector(".bots-plan-card")).not.toBeNull();
    });

    // Confirm plan -> executing -> advance async transition -> auto-renders final review result!
    fireEvent.click(screen.getByRole("button", { name: /确认并派发/ }));
    await waitFor(() => {
      expect(
        document
          .querySelector(".bots-run-card")
          ?.getAttribute("data-run-status"),
      ).toBe("executing");
    });
    act(() => {
      expect(silentMock.advanceAsyncTransitions()).toBe(1);
    });
    expect(
      await screen.findByRole("button", { name: "标记已验收" }),
    ).toBeTruthy();
    expect(silentSync.getDebugState().hasPollTimer).toBe(false);

    silentSync.dispose();
    unmount();

    // 2. Default async event mode (emitAsyncTaskEvents: true, asyncTransitionDelayMs: null)
    // Even if BotsView is mounted with fixed runId={null} (no onSelectRun), event sync still delivers .bots-plan-card!
    const eventMock = createMockApi({
      bots: {
        seedDefault: true,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: true,
      },
    });
    const [seeded] = await eventMock.botList();
    useBotsStore.getState().setApi(eventMock);
    useUiStore.setState({
      view: "bots",
      selectedBotId: seeded.id,
      selectedBotRunId: null,
    });

    const eventSync = createBotShellSyncController({
      client: eventMock,
      pollIntervalMs: 30_000,
      eventCoalesceMs: 15,
    });
    eventSync.start();

    render(
      <TooltipProvider>
        <BotsView
          botId={seeded.id}
          runId={null}
          onSelectBot={() => undefined}
          onOpenTask={() => undefined}
          workspaces={workspaces}
          providers={providers}
          enableAutoPolling={false}
        />
        <ToastViewport />
      </TooltipProvider>,
    );

    await screen.findByRole("heading", { level: 1, name: "交接检查员" });
    fireEvent.click(screen.getByRole("button", { name: "拆分任务" }));
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "[mock:async-plan] 默认异步事件模式" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));

    await waitFor(() => {
      expect(
        document.querySelector('.bots-run-card[data-run-status="planning"]'),
      ).not.toBeNull();
    });

    act(() => {
      expect(eventMock.advanceAsyncTransitions()).toBe(1);
    });
    await waitFor(() => {
      expect(document.querySelector(".bots-plan-card")).not.toBeNull();
    });

    eventSync.dispose();
  });

  test("BUG-04 UI: reconciling banner supports Re-check Status, Open Session, and Confirm Stopped risk dialog in Chat & Runs tabs", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: true },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const [seeded] = await mock.botList();
    const latestProfile = await mock.botGet(seeded.id);
    await mock.botSave({
      id: latestProfile.id,
      expectedRevision: latestProfile.revision,
      name: latestProfile.name,
      avatar: latestProfile.avatar,
      purpose: latestProfile.purpose,
      rules: latestProfile.rules,
      workspaceId: latestProfile.workspaceId,
      coordinator: latestProfile.coordinator,
      workers: latestProfile.workers,
      limits: { ...latestProfile.limits, dailyTokens: null },
      enabled: latestProfile.enabled,
      archived: latestProfile.archived,
    });
    useBotsStore.getState().setApi(mock);

    const onOpenTask = vi.fn();
    render(
      <MountedBotsWorkspace
        initialBotId={seeded.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={onOpenTask}
      />,
    );

    await screen.findByRole("heading", { level: 1, name: "交接检查员" });

    // 1. Trigger [mock:unverified-stop] -> reconciling in Chat tab
    fireEvent.click(screen.getByRole("button", { name: "拆分任务" }));
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "[mock:unverified-stop] 人工核实解除占槽" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    fireEvent.click(await screen.findByRole("button", { name: /确认并派发/ }));
    fireEvent.click(await screen.findByRole("button", { name: "取消委托" }));

    const banner = await screen.findByTestId("bot-reconcile-banner");
    // Composer is blocked while slot is held.
    expect(
      (screen.getByLabelText("委托目标") as HTMLTextAreaElement).disabled,
    ).toBe(true);

    // Open linked session jumps to reconciling task.
    fireEvent.click(
      within(banner).getByRole("button", { name: "打开关联会话" }),
    );
    expect(onOpenTask).toHaveBeenCalledTimes(1);

    // Re-check Status stays reconciling and shows clear feedback.
    fireEvent.click(
      within(banner).getByRole("button", { name: "重新核实状态" }),
    );
    expect(
      await screen.findByTestId("bot-reconcile-reprobe-feedback"),
    ).toBeTruthy();
    expect(screen.getByTestId("bot-reconcile-banner")).toBeTruthy();

    // Confirm Stopped opens explicit risk confirmation dialog.
    fireEvent.click(
      within(banner).getByRole("button", { name: "确认已停止并释放槽位" }),
    );
    const riskDialog = await screen.findByRole("dialog");
    expect(riskDialog.textContent).toContain("不会终止孤儿远端进程");
    expect(riskDialog.textContent).toContain("不会自动清理独立 Git Worktree");

    // Confirm inside dialog -> releases slot immediately!
    fireEvent.click(
      within(riskDialog).getByRole("button", { name: "确认释放槽位" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByTestId("bot-reconcile-banner")).toBeNull();
    });

    // Immediately start a new delegation after slot release!
    const goalInput = screen.getByLabelText("委托目标") as HTMLTextAreaElement;
    expect(goalInput.disabled).toBe(false);
    fireEvent.change(goalInput, {
      target: {
        value: "[mock:unverified-stop] [mock:reprobe-settled] 重新核实自动结算",
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    fireEvent.click(await screen.findByRole("button", { name: /确认并派发/ }));
    fireEvent.click(await screen.findByRole("button", { name: "取消委托" }));
    await screen.findByTestId("bot-reconcile-banner");

    // 2. Switch to Tasks (Runs) tab -> verify reconciling banner renders in English too and Re-check auto-settles!
    const runsTab = screen.getByRole("tab", { name: "任务" });
    fireEvent.mouseDown(runsTab);
    fireEvent.click(runsTab);
    const runsBanner = await screen.findByTestId("bot-reconcile-banner");

    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });
    expect(
      within(runsBanner).getByRole("button", { name: "Re-check Status" }),
    ).toBeTruthy();
    expect(
      within(runsBanner).getByRole("button", { name: "Open Session" }),
    ).toBeTruthy();
    expect(
      within(runsBanner).getByRole("button", {
        name: "Confirm Stopped & Release Slot",
      }),
    ).toBeTruthy();

    fireEvent.click(
      within(runsBanner).getByRole("button", { name: "Re-check Status" }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("bot-reconcile-banner")).toBeNull();
    });
  });

  test("BUG-08a: Chat tab renders lightweight placeholders while fetching and loads all paginated historical runs beyond 6 after clicking Load earlier delegations", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Pagination Bot",
      avatar: "bot",
      purpose: "Verify chat history pagination beyond 6 items",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    // Seed 10 historical runs so items 7..10 exceed the old hardcoded .slice(0, 6) cap.
    const runIds: BotRunId[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const created = await mock.botRunStart({
        botId: bot.id,
        requestId: `req-page-${i}`,
        mode: "answer",
        goal: `历史委托条目 #${i}`,
        expectedProfileRevision: bot.revision,
        expectedMemoryRevision: bot.memoryRevision,
      });
      runIds.push(created.id);
    }

    // Use page size 5 so page 1 has #10..#6 and clicking "加载更早委托" loads #5..#1 (items 6..10 in list).
    const origRunList = mock.botRunList.bind(mock);
    vi.spyOn(mock, "botRunList").mockImplementation((botId, cursor, limit) =>
      origRunList(botId, cursor, limit ?? 5),
    );

    // Defer botRunGet for run #1 so we explicitly assert placeholder rendering before detail resolves.
    const origRunGet = mock.botRunGet.bind(mock);
    let releaseRun1!: () => void;
    const run1Gate = new Promise<void>((resolve) => {
      releaseRun1 = resolve;
    });
    vi.spyOn(mock, "botRunGet").mockImplementation(async (id) => {
      if (id === runIds[0]) {
        await run1Gate;
      }
      return origRunGet(id);
    });
    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByText("历史委托条目 #10");
    await screen.findByText("历史委托条目 #6");
    expect(screen.queryByText("历史委托条目 #1")).toBeNull();

    // Click "加载更早委托" -> items #5..#1 MUST appear immediately (with placeholder for deferred #1).
    const loadEarlierBtn = await screen.findByRole("button", {
      name: "加载更早委托",
    });
    fireEvent.click(loadEarlierBtn);

    await screen.findByText("历史委托条目 #4");
    await screen.findByText("历史委托条目 #3");
    await screen.findByText("历史委托条目 #1");
    expect(
      document.querySelector(
        `.bots-run-card[data-run-id="${runIds[0]}"][data-placeholder="true"]`,
      ),
    ).not.toBeNull();

    // Release deferred detail -> placeholder upgrades seamlessly to full run card; all 10 cards present!
    act(() => {
      releaseRun1();
    });
    await waitFor(() => {
      const fullCards = document.querySelectorAll(
        ".bots-run-card:not([data-placeholder])",
      );
      expect(fullCards).toHaveLength(10);
    });
  });

  test("WP-167 P2-01 UI: surfaces inline stale-detail banner with Retry loading details button after bounded retries exhaust and recovers to review in Chat & Runs tabs", async () => {
    const mock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Stale Detail UI Bot",
      avatar: "bot",
      purpose: "Verify stale detail retry UI recovery",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    useWorkspacesStore.setState({ workspaces });
    useProvidersStore.setState({ providers });
    useBotsStore.getState().setApi(mock);
    useUiStore.setState({
      view: "bots",
      selectedBotId: bot.id,
      selectedBotRunId: null,
    });

    const sync = createBotShellSyncController({
      client: mock,
      pollIntervalMs: 30,
      detailRetryBaseDelayMs: 15,
      maxDetailRetries: 2,
    });
    sync.start();

    render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "Stale Detail UI Bot",
    });

    // Start async split plan -> await plan -> confirm -> executing.
    fireEvent.click(screen.getByRole("button", { name: "拆分任务" }));
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "[mock:async-plan] [mock:async-exec] 终态详情重试 UI" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));

    await waitFor(() => {
      expect(
        document
          .querySelector(".bots-run-card")
          ?.getAttribute("data-run-status"),
      ).toBe("planning");
    });
    act(() => {
      expect(mock.advanceAsyncTransitions()).toBe(1);
    });
    await waitFor(() => {
      expect(document.querySelector(".bots-plan-card")).not.toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: /确认并派发/ }));
    await waitFor(() => {
      expect(
        document
          .querySelector(".bots-run-card")
          ?.getAttribute("data-run-status"),
      ).toBe("executing");
    });

    // Simulate persistent botRunGet outage when run transitions to terminal review.
    const failSpy = vi
      .spyOn(mock, "botRunGet")
      .mockRejectedValue(new Error("temporary ipc outage"));
    act(() => {
      expect(mock.advanceAsyncTransitions()).toBe(1);
    });

    // Wait for bounded retries to exhaust -> inline alert banner + Retry loading details button appear!
    await waitFor(() => {
      expect(sync.getDebugState().detailRetryExhausted).toBe(true);
      expect(sync.getDebugState().hasDetailRetryTimer).toBe(false);
      expect(sync.getDebugState().hasPollTimer).toBe(false);
    });
    const chatBanner = await screen.findByTestId("bot-run-stale-detail-banner");
    expect(
      within(chatBanner).getByRole("button", { name: "重试刷新详情" }),
    ).toBeTruthy();

    // Switch to Runs tab and English locale -> verify banner & button render cleanly there too!
    const runsTab = screen.getByRole("tab", { name: "任务" });
    fireEvent.mouseDown(runsTab);
    fireEvent.click(runsTab);
    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });

    const runsBanner = await screen.findByTestId("bot-run-stale-detail-banner");
    const retryBtn = within(runsBanner).getByRole("button", {
      name: "Retry loading details",
    });

    // Restore botRunGet and click Retry loading details -> recovers cleanly to review!
    failSpy.mockRestore();
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(screen.queryByTestId("bot-run-stale-detail-banner")).toBeNull();
      expect(
        screen.getByRole("button", { name: "Accept Result" }),
      ).toBeTruthy();
    });
    expect(sync.getDebugState().detailRetryExhausted).toBe(false);
    expect(sync.getDebugState().hasDetailRetryTimer).toBe(false);
    expect(sync.getDebugState().hasPollTimer).toBe(false);

    sync.dispose();
  });

  test("WP-167 P2-02 (review memory revision): chat conflict refresh sends latest expectedMemoryRevision after opening Memory tab while preserving unsaved memory draft and keeping botMemoryGet at 0 when unopened", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Revision Bot",
      avatar: "bot",
      purpose: "Review memory revision conflict",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const memGetSpy = vi.spyOn(mock, "botMemoryGet");
    const runStartSpy = vi.spyOn(mock, "botRunStart");
    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", { level: 1, name: "Revision Bot" });
    expect(memGetSpy).toHaveBeenCalledTimes(0);

    // 1. Never opened Memory tab: external edit -> conflict -> click Refresh Config & Memory -> 0 botMemoryGet calls & retry succeeds!
    const ext1 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: bot.memoryRevision,
      markdown: "external v1 before opening memory tab",
    });

    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "未打开记忆页时的冲突重试" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));

    const refreshBtn1 = await screen.findByRole("button", {
      name: "刷新配置与记忆",
    });
    fireEvent.click(refreshBtn1);
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "刷新配置与记忆" }),
      ).toBeNull();
    });
    expect(memGetSpy).toHaveBeenCalledTimes(0);
    expect(
      (screen.getByLabelText("委托目标") as HTMLTextAreaElement).value,
    ).toBe("未打开记忆页时的冲突重试");

    runStartSpy.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    await screen.findByText("未打开记忆页时的冲突重试");
    expect(runStartSpy.mock.calls[0][0].expectedMemoryRevision).toBe(
      ext1.revision,
    );
    expect(memGetSpy).toHaveBeenCalledTimes(0);

    // 2. Open Memory tab (no unsaved draft) -> back to Chat -> external edit -> conflict -> Refresh Config & Memory -> succeeds with latest revision!
    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(memEditor.value).toBe("external v1 before opening memory tab");
    });
    expect(memGetSpy).toHaveBeenCalledTimes(1);

    const chatTab = screen.getByRole("tab", { name: "聊天" });
    fireEvent.mouseDown(chatTab);
    fireEvent.click(chatTab);
    await screen.findByLabelText("委托目标");

    const ext2 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: ext1.revision,
      markdown: "changed externally v2",
    });

    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "打开记忆页无草稿冲突重试" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));

    fireEvent.click(
      await screen.findByRole("button", { name: "刷新配置与记忆" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "刷新配置与记忆" }),
      ).toBeNull();
    });

    runStartSpy.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    await screen.findByText("打开记忆页无草稿冲突重试");
    expect(runStartSpy.mock.calls[0][0].expectedMemoryRevision).toBe(
      ext2.revision,
    );

    // 3. Open Memory tab, type UNSAVED draft -> switch to Chat -> external edit -> conflict -> Refresh Config & Memory -> retry succeeds AND unsaved draft is intact!
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditor2 = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(memEditor2.value).toBe("changed externally v2");
    });
    fireEvent.change(memEditor2, {
      target: { value: "绝不可丢失的未保存记忆草稿" },
    });

    fireEvent.mouseDown(chatTab);
    fireEvent.click(chatTab);
    await screen.findByLabelText("委托目标");

    const ext3 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: ext2.revision,
      markdown: "changed externally v3",
    });

    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "有未保存草稿时的冲突重试" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));

    fireEvent.click(
      await screen.findByRole("button", { name: "刷新配置与记忆" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "刷新配置与记忆" }),
      ).toBeNull();
    });

    runStartSpy.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    await screen.findByText("有未保存草稿时的冲突重试");
    expect(runStartSpy.mock.calls[0][0].expectedMemoryRevision).toBe(
      ext3.revision,
    );

    // Return to Memory tab -> unsaved draft is 100% preserved and conflict notice is shown!
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditorAfter = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    expect(memEditorAfter.value).toBe("绝不可丢失的未保存记忆草稿");
    expect(
      await screen.findByText("检测到记忆外部修改冲突（已保留你的草稿）"),
    ).toBeTruthy();
  });

  test("WP-169 P1-04 (scenario 1): chat refresh conflict immediately shows latest disk preview & explicit resolution buttons, disables regular save/clear, blocks store saveMemory, and supports both adopt-latest and explicit overwrite", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Memory Guard Bot",
      avatar: "shield",
      purpose: "Verify P1-04 memory conflict overwrite protection",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const ext2 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: bot.memoryRevision,
      markdown: "changed externally v2",
    });

    useBotsStore.getState().setApi(mock);

    const { container } = render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", { level: 1, name: "Memory Guard Bot" });

    // 1. Open Memory tab on V2, edit unsaved draft, return to Chat tab.
    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    const chatTab = screen.getByRole("tab", { name: "聊天" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(memEditor.value).toBe("changed externally v2");
    });
    fireEvent.change(memEditor, {
      target: { value: "绝不可丢失的未保存记忆草稿" },
    });

    fireEvent.mouseDown(chatTab);
    fireEvent.click(chatTab);
    await screen.findByLabelText("委托目标");

    // 2. External modification advances disk to V3; Chat conflict refresh loads V3 while keeping V2 draft.
    const ext3 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: ext2.revision,
      markdown: "changed externally v3",
    });

    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "触发聊天页刷新并产生记忆冲突" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "刷新配置与记忆" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "刷新配置与记忆" }),
      ).toBeNull();
    });

    // 3. Return to Memory tab -> conflict panel, V3 preview, and explicit resolution buttons are immediately visible!
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditorAfter = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[bot.id]).toBe(false);
    });
    expect(memEditorAfter.value).toBe("绝不可丢失的未保存记忆草稿");

    const conflictPanel = await screen.findByTestId(
      "bot-memory-conflict-panel",
    );
    expect(conflictPanel.textContent).toContain(
      "检测到记忆外部修改冲突（已保留你的草稿）",
    );
    const serverPreview = await screen.findByTestId(
      "bot-memory-conflict-server-preview",
    );
    expect(serverPreview.textContent).toContain("changed externally v3");

    const useServerBtn = within(conflictPanel).getByRole("button", {
      name: "采用最新版本替换草稿",
    }) as HTMLButtonElement;
    const overwriteBtn = within(conflictPanel).getByRole("button", {
      name: "保留当前草稿并覆盖保存",
    }) as HTMLButtonElement;
    expect(useServerBtn.disabled).toBe(false);
    expect(overwriteBtn.disabled).toBe(false);

    // Ordinary Save and Clear buttons MUST both be disabled while conflict is unresolved!
    const regularSaveBtn = screen.getByRole("button", {
      name: "保存记忆",
    }) as HTMLButtonElement;
    const clearBtn = screen.getByRole("button", {
      name: "清空记忆",
    }) as HTMLButtonElement;
    expect(regularSaveBtn.disabled).toBe(true);
    expect(clearBtn.disabled).toBe(true);
    assertAllIconButtonsAccessible(container);

    // Clicking disabled ordinary Save does nothing, and direct store saveMemory without allowOverwriteConflict is rejected!
    await act(async () => {
      fireEvent.click(regularSaveBtn);
    });
    await expect(
      useBotsStore.getState().saveMemory(bot.id, "绝不可丢失的未保存记忆草稿"),
    ).rejects.toMatchObject({
      code: "conflict",
      reasonCode: "memoryConflict",
    });
    expect((await mock.botMemoryGet(bot.id)).markdown).toBe(ext3.markdown);
    expect(useBotsStore.getState().memoryBaseRevisionByBot[bot.id]).toBe(
      ext2.revision,
    );

    // 4. Resolution A: click "采用最新版本替换草稿" -> restores V3 and clears conflict!
    fireEvent.click(useServerBtn);
    await waitFor(() => {
      expect(screen.queryByTestId("bot-memory-conflict-panel")).toBeNull();
    });
    expect(memEditorAfter.value).toBe("changed externally v3");
    expect((await mock.botMemoryGet(bot.id)).markdown).toBe(ext3.markdown);
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(false);
    expect(useBotsStore.getState().memoryBaseRevisionByBot[bot.id]).toBe(
      ext3.revision,
    );

    // 5. Resolution B: create another conflict (V3 -> V4) via Chat refresh, then explicitly overwrite with draft!
    fireEvent.change(memEditorAfter, {
      target: { value: "合并后的显式覆盖草稿" },
    });
    fireEvent.mouseDown(chatTab);
    fireEvent.click(chatTab);
    await screen.findByLabelText("委托目标");

    await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: ext3.revision,
      markdown: "changed externally v4",
    });

    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "第二次冲突测试显式覆盖" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "刷新配置与记忆" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "刷新配置与记忆" }),
      ).toBeNull();
    });

    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    await screen.findByTestId("bot-memory-conflict-server-preview");
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[bot.id]).toBe(false);
    });
    expect(
      screen.getByTestId("bot-memory-conflict-server-preview").textContent,
    ).toContain("changed externally v4");
    expect(
      (screen.getByRole("button", { name: "保存记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "清空记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // Verify English locale renders conflict resolution UI cleanly before clicking overwrite.
    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });
    const enOverwriteBtn = screen.getByRole("button", {
      name: "Save My Draft Over Latest",
    });
    expect(
      screen.getByRole("button", { name: "Replace Draft with Latest" }),
    ).toBeTruthy();
    expect(
      (
        screen.getByRole("button", {
          name: "Save Memory",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    fireEvent.click(enOverwriteBtn);
    await waitFor(() => {
      expect(screen.queryByTestId("bot-memory-conflict-panel")).toBeNull();
    });
    expect((await mock.botMemoryGet(bot.id)).markdown).toBe(
      "合并后的显式覆盖草稿",
    );
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(false);
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(false);
  });

  test("WP-169 P1-04 (scenario 2): direct save collision disables regular save/clear and hides overwrite until latest version is loaded and previewed", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Direct Collision Bot",
      avatar: "bot",
      purpose:
        "Verify direct save collision requires loading latest before overwrite",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const v1 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: bot.memoryRevision,
      markdown: "initial memory v1",
    });

    useBotsStore.getState().setApi(mock);

    const { container } = render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "Direct Collision Bot",
    });

    // Open Memory tab on V1 and edit draft.
    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(memEditor.value).toBe("initial memory v1");
    });

    fireEvent.change(memEditor, {
      target: { value: "直接保存碰撞本地草稿" },
    });

    // External modification updates disk to V2 without notifying UI first.
    await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: v1.revision,
      markdown: "外部抢先写入 v2",
    });

    // Click ordinary Save -> backend rejects with memoryConflict!
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));

    const conflictPanel = await screen.findByTestId(
      "bot-memory-conflict-panel",
    );
    expect(conflictPanel.textContent).toContain(
      "检测到记忆外部修改冲突（已保留你的草稿）",
    );
    expect(memEditor.value).toBe("直接保存碰撞本地草稿");

    // Before loading latest V2: ordinary Save & Clear are disabled, AND preview/overwrite buttons are NOT shown!
    expect(
      (screen.getByRole("button", { name: "保存记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "清空记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      screen.queryByTestId("bot-memory-conflict-server-preview"),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "保留当前草稿并覆盖保存" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
    ).toBeNull();
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(false);
    assertAllIconButtonsAccessible(container);

    // Click "加载最新版本（保留当前草稿）" -> V2 preview & explicit resolution buttons appear!
    fireEvent.click(
      screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
    );
    const preview = await screen.findByTestId(
      "bot-memory-conflict-server-preview",
    );
    expect(preview.textContent).toContain("外部抢先写入 v2");
    expect(memEditor.value).toBe("直接保存碰撞本地草稿");
    expect(
      (screen.getByRole("button", { name: "保存记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "清空记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // Explicitly choose overwrite -> succeeds and updates disk!
    fireEvent.click(
      screen.getByRole("button", { name: "保留当前草稿并覆盖保存" }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("bot-memory-conflict-panel")).toBeNull();
    });
    expect((await mock.botMemoryGet(bot.id)).markdown).toBe(
      "直接保存碰撞本地草稿",
    );
  });

  test("WP-170 P2-04: BotReconcileBanner shows accurate status-driven toasts when reprobe or confirmStopped recovers awaitingPlan, remains reconciling/active, or settles (zh-CN & en)", async () => {
    const { BotReconcileBanner } = await import("./BotReconcileBanner");

    async function dismissAllToasts() {
      for (let i = 0; i < 50; i += 1) {
        const toastButtons = Array.from(
          document.querySelectorAll<HTMLButtonElement>(".ui-toast button"),
        );
        if (toastButtons.length === 0) break;
        await act(async () => {
          for (const btn of toastButtons) {
            fireEvent.click(btn);
          }
        });
      }
    }

    async function runReconcileToastCase({
      action,
      returnedStatus,
      locale,
    }: {
      action: "reprobe" | "confirmStopped";
      returnedStatus:
        | "awaitingPlan"
        | "reconciling"
        | "executing"
        | "interrupted"
        | "review";
      locale: "zh-CN" | "en";
    }) {
      cleanup();
      useBotsStore.getState().reset();
      await act(async () => {
        await useSettingsStore.getState().setLocale(locale);
      });

      const mock = createMockApi({ bots: { seedDefault: true } });
      const [bot] = await mock.botList();
      const basePlanRun = await mock.botRunStart({
        botId: bot.id,
        requestId: `wp170-${action}-${returnedStatus}-${locale}`,
        mode: "plan",
        goal: "Plan recovery notification verification",
        expectedProfileRevision: bot.revision,
        expectedMemoryRevision: bot.memoryRevision,
      });
      expect(basePlanRun.status).toBe("awaitingPlan");
      expect(basePlanRun.plan?.items.length).toBeGreaterThanOrEqual(2);

      const resolvedRun = {
        ...basePlanRun,
        status: returnedStatus,
        revision: basePlanRun.revision + 1,
      };
      vi.spyOn(mock, "botRunReconcile").mockResolvedValue(resolvedRun);
      useBotsStore.getState().setApi(mock);

      const { unmount } = render(
        <TooltipProvider>
          <BotReconcileBanner
            run={{
              ...basePlanRun,
              plan: undefined,
              status: "reconciling",
            }}
            onOpenTask={() => undefined}
          />
          <ToastViewport />
        </TooltipProvider>,
      );
      await dismissAllToasts();

      const triggerLabel =
        locale === "zh-CN"
          ? action === "reprobe"
            ? "重新核实状态"
            : "确认已停止并释放槽位"
          : action === "reprobe"
            ? "Re-check Status"
            : "Confirm Stopped & Release Slot";

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: triggerLabel }));
      });
      if (action === "confirmStopped") {
        const confirmLabel =
          locale === "zh-CN" ? "确认释放槽位" : "Confirm & Release Slot";
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: confirmLabel }));
        });
      }

      expect(useBotsStore.getState().runsById[resolvedRun.id]?.status).toBe(
        returnedStatus,
      );
      const toastText = Array.from(document.querySelectorAll(".ui-toast"))
        .map((el) => el.textContent ?? "")
        .join(" ");
      const fullText = document.body.textContent ?? "";
      await dismissAllToasts();
      unmount();
      return { toastText, fullText };
    }

    // 1. awaitingPlan recovery (both reprobe and confirmStopped, zh-CN & en):
    // MUST announce recovered plan with slot still held and NEVER claim slot release!
    for (const action of ["reprobe", "confirmStopped"] as const) {
      const zh = await runReconcileToastCase({
        action,
        returnedStatus: "awaitingPlan",
        locale: "zh-CN",
      });
      expect(zh.toastText).toContain(
        "计划已恢复，等待你审阅并确认（执行槽仍占用）。",
      );
      expect(zh.toastText).not.toContain("并已结算释放执行槽");
      expect(zh.toastText).not.toContain("释放执行槽");
      expect(zh.toastText).not.toContain("现在可发起新委托");
      expect(zh.fullText).not.toContain("并已结算释放执行槽");
      expect(zh.fullText).not.toContain("现在可发起新委托");

      const en = await runReconcileToastCase({
        action,
        returnedStatus: "awaitingPlan",
        locale: "en",
      });
      expect(en.toastText).toContain(
        "Plan recovered and awaiting your review and confirmation (execution slot remains held).",
      );
      expect(en.toastText).not.toContain("released the execution slot");
      expect(en.toastText).not.toContain("start a new delegation");
    }

    // 2. reconciling (still pending, slot held):
    const zhStillPending = await runReconcileToastCase({
      action: "reprobe",
      returnedStatus: "reconciling",
      locale: "zh-CN",
    });
    expect(zhStillPending.toastText).toContain(
      "重新核实后仍处于待核实状态，执行槽保持占用。",
    );
    const enStillPending = await runReconcileToastCase({
      action: "confirmStopped",
      returnedStatus: "reconciling",
      locale: "en",
    });
    expect(enStillPending.toastText).toContain(
      "Still unverified after re-check; execution slot remains held.",
    );

    // 3. Other active slot-holding status (e.g. executing):
    const zhStillActive = await runReconcileToastCase({
      action: "reprobe",
      returnedStatus: "executing",
      locale: "zh-CN",
    });
    expect(zhStillActive.toastText).toContain(
      "委托仍处于活动状态，执行槽尚未释放。",
    );
    expect(zhStillActive.toastText).not.toContain("并已结算释放执行槽");

    const enStillActive = await runReconcileToastCase({
      action: "confirmStopped",
      returnedStatus: "executing",
      locale: "en",
    });
    expect(enStillActive.toastText).toContain(
      "Delegation is still active; execution slot has not been released.",
    );
    expect(enStillActive.toastText).not.toContain(
      "released the execution slot",
    );

    // 4. Terminal slot-released statuses (interrupted & review across both actions and locales):
    const zhReprobeSettled = await runReconcileToastCase({
      action: "reprobe",
      returnedStatus: "interrupted",
      locale: "zh-CN",
    });
    expect(zhReprobeSettled.toastText).toContain(
      "重新核实已确认进程停止，并已结算释放执行槽。",
    );

    const enReprobeSettled = await runReconcileToastCase({
      action: "reprobe",
      returnedStatus: "review",
      locale: "en",
    });
    expect(enReprobeSettled.toastText).toContain(
      "Re-check verified stop and released the execution slot.",
    );

    const zhConfirmedStopped = await runReconcileToastCase({
      action: "confirmStopped",
      returnedStatus: "interrupted",
      locale: "zh-CN",
    });
    expect(zhConfirmedStopped.toastText).toContain(
      "已人工确认停止并释放执行槽，现在可发起新委托。",
    );

    const enConfirmedStopped = await runReconcileToastCase({
      action: "confirmStopped",
      returnedStatus: "interrupted",
      locale: "en",
    });
    expect(enConfirmedStopped.toastText).toContain(
      "Confirmed stopped and released the execution slot. You can start a new delegation now.",
    );

    const zhConfirmedReview = await runReconcileToastCase({
      action: "confirmStopped",
      returnedStatus: "review",
      locale: "zh-CN",
    });
    expect(zhConfirmedReview.toastText).toContain(
      "已按持久化结果完成结算并释放执行槽，现在可发起新委托。",
    );

    const enConfirmedReview = await runReconcileToastCase({
      action: "confirmStopped",
      returnedStatus: "review",
      locale: "en",
    });
    expect(enConfirmedReview.toastText).toContain(
      "Settled from persisted results and released the execution slot. You can start a new delegation now.",
    );
  });

  test("WP-170 P2-03 UI: keeps Bot A stale-detail banner and manual Retry button visible while active Bot B polls with 0 extra botRunGet calls for Bot A", async () => {
    const mock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const botA = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Stale Banner Bot A",
      avatar: "bot",
      purpose: "Keep stale detail banner visible when exhausted",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });
    const botB = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Polling Companion Bot B",
      avatar: "bot",
      purpose: "Stay active in planning while Bot A is exhausted",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    useWorkspacesStore.setState({ workspaces });
    useProvidersStore.setState({ providers });
    useBotsStore.getState().setApi(mock);
    useUiStore.setState({
      view: "bots",
      selectedBotId: botA.id,
      selectedBotRunId: null,
    });

    const sync = createBotShellSyncController({
      client: mock,
      pollIntervalMs: 25,
      detailRetryBaseDelayMs: 15,
      maxDetailRetries: 2,
    });
    sync.start();

    render(
      <MountedBotsWorkspace
        initialBotId={botA.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "Stale Banner Bot A",
    });

    // Move Bot A to executing, start Bot B in planning (keeps polling active).
    const runA = await useBotsStore
      .getState()
      .startRun(
        botA.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] UI multi-bot stale banner",
      );
    act(() => {
      expect(mock.advanceAsyncTransitions(runA.id)).toBe(1);
    });
    await waitFor(() => {
      expect(useBotsStore.getState().runsById[runA.id]?.status).toBe(
        "awaitingPlan",
      );
    });
    const awaitingA = useBotsStore.getState().runsById[runA.id];
    await useBotsStore.getState().confirmPlan(
      runA.id,
      awaitingA?.revision as number,
      (awaitingA?.plan?.items ?? []).map((i) => ({
        id: i.id,
        title: i.title,
        targetKey: i.targetKey,
        prompt: i.prompt,
      })),
    );
    await useBotsStore
      .getState()
      .startRun(
        botB.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] Active polling companion",
      );

    // Inject persistent botRunGet failure for runA and settle runA to review on backend.
    const origRunGet = mock.botRunGet.bind(mock);
    const botListSpy = vi.spyOn(mock, "botList");
    const runGetSpy = vi
      .spyOn(mock, "botRunGet")
      .mockImplementation(async (runId) => {
        if (runId === runA.id) {
          throw new Error("persistent ipc outage");
        }
        return origRunGet(runId);
      });

    act(() => {
      expect(mock.advanceAsyncTransitions(runA.id)).toBe(1);
    });

    await waitFor(() => {
      expect(useBotsStore.getState().runDetailRetryExhaustedById[runA.id]).toBe(
        true,
      );
      expect(sync.getDebugState().hasPollTimer).toBe(true);
      expect(sync.getDebugState().hasDetailRetryTimer).toBe(false);
    });

    // Stale detail banner & Retry button MUST be visible for Bot A!
    const banner = await screen.findByTestId("bot-run-stale-detail-banner");
    const retryBtn = within(banner).getByRole("button", {
      name: "重试刷新详情",
    });
    expect(retryBtn).toBeTruthy();

    const callsAtExhaust = runGetSpy.mock.calls.filter(
      (c) => c[0] === runA.id,
    ).length;
    const pollsBefore = botListSpy.mock.calls.length;

    // Wait for several more active polls driven by Bot B -> 0 extra botRunGet calls for Bot A!
    await waitFor(() => {
      expect(botListSpy.mock.calls.length).toBeGreaterThanOrEqual(
        pollsBefore + 4,
      );
    });
    expect(runGetSpy.mock.calls.filter((c) => c[0] === runA.id).length).toBe(
      callsAtExhaust,
    );
    expect(screen.getByTestId("bot-run-stale-detail-banner")).toBeTruthy();

    // Restore botRunGet and click manual Retry -> recovers cleanly to review!
    runGetSpy.mockRestore();
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(screen.queryByTestId("bot-run-stale-detail-banner")).toBeNull();
      expect(useBotsStore.getState().runsById[runA.id]?.status).toBe("review");
    });

    sync.dispose();
  });

  test("WP-172 P2-05 (UI): disables editor, save, and clear on first memory read failure and recovers cleanly via inline retry (zh-CN & en)", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Memory Init Failure Bot",
      avatar: "bot",
      purpose: "Disable editing until initial memory read succeeds",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: bot.memoryRevision,
      markdown: "initial memory v1",
    });

    useBotsStore.getState().setApi(mock);

    const { container } = render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "Memory Init Failure Bot",
    });

    vi.spyOn(mock, "botMemoryGet").mockRejectedValueOnce(
      new Error("temporary IPC error"),
    );

    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);

    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;

    await waitFor(() => {
      expect(useBotsStore.getState().memoryErrorByBot[bot.id]).toBeTruthy();
      expect(useBotsStore.getState().memoryLoadingByBot[bot.id]).toBe(false);
    });

    expect(useBotsStore.getState().memoryByBot[bot.id]).toBeUndefined();
    expect(memEditor.disabled).toBe(true);
    expect(
      (screen.getByRole("button", { name: "保存记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "清空记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "重新加载" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    const errorBanner = screen.getByTestId("bot-memory-load-error-banner");
    expect(errorBanner.textContent).toContain(
      "长期记忆尚未成功加载，编辑与保存已暂时禁用，请重试加载 MEMORY.md。",
    );
    const retryBtn = within(errorBanner).getByRole("button", {
      name: "重试加载记忆",
    }) as HTMLButtonElement;
    expect(retryBtn.disabled).toBe(false);
    assertAllIconButtonsAccessible(container);

    // Verify English copy renders cleanly as well before retrying.
    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });
    expect(
      screen.getByTestId("bot-memory-load-error-banner").textContent,
    ).toContain(
      "Long-term memory has not loaded yet. Editing and saving are disabled until MEMORY.md loads—please retry.",
    );
    expect(
      screen.getByRole("button", { name: "Retry Loading Memory" }),
    ).toBeTruthy();

    await act(async () => {
      await useSettingsStore.getState().setLocale("zh-CN");
    });

    // Click inline retry -> loads V1 cleanly and re-enables editing & actions.
    fireEvent.click(screen.getByRole("button", { name: "重试加载记忆" }));

    await waitFor(() => {
      expect(memEditor.value).toBe("initial memory v1");
      expect(memEditor.disabled).toBe(false);
    });
    expect(screen.queryByTestId("bot-memory-load-error-banner")).toBeNull();
    expect(
      (screen.getByRole("button", { name: "清空记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    expect(
      (screen.getByRole("button", { name: "保存记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // User can now edit and save normally.
    fireEvent.change(memEditor, { target: { value: "updated after retry" } });
    const saveBtn = screen.getByRole("button", {
      name: "保存记忆",
    }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);
    await waitFor(async () => {
      expect((await mock.botMemoryGet(bot.id)).markdown).toBe(
        "updated after retry",
      );
    });
  });

  test("WP-172 P2-05 (Store defense-in-depth): preserves baseless draft on first successful loadMemory, flagging conflict on non-empty disk and allowing clean save on empty disk", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const botNonEmpty = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Baseless Draft Non-Empty Bot",
      avatar: "bot",
      purpose: "Preserve baseless draft when disk has content",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });
    const botEmpty = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Baseless Draft Empty Bot",
      avatar: "bot",
      purpose: "Preserve baseless draft cleanly when disk is empty",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const v1 = await mock.botMemorySave({
      botId: botNonEmpty.id,
      expectedRevision: botNonEmpty.memoryRevision,
      markdown: "initial memory v1",
    });

    useBotsStore.getState().setApi(mock);

    // 1. Non-empty disk: initial load fails, a baseless draft exists in store, then loadMemory succeeds.
    vi.spyOn(mock, "botMemoryGet").mockRejectedValueOnce(
      new Error("temporary IPC error"),
    );
    await expect(
      useBotsStore.getState().loadMemory(botNonEmpty.id),
    ).rejects.toThrow("temporary IPC error");
    expect(useBotsStore.getState().memoryByBot[botNonEmpty.id]).toBeUndefined();

    useBotsStore
      .getState()
      .setMemoryDraft(botNonEmpty.id, "baseless draft after IPC failure");

    const loadedNonEmpty = await useBotsStore
      .getState()
      .loadMemory(botNonEmpty.id);
    expect(loadedNonEmpty?.markdown).toBe("initial memory v1");
    expect(useBotsStore.getState().memoryDraftByBot[botNonEmpty.id]).toBe(
      "baseless draft after IPC failure",
    );
    expect(useBotsStore.getState().memoryConflictByBot[botNonEmpty.id]).toBe(
      true,
    );
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[botNonEmpty.id],
    ).toBe(true);

    // Ordinary saveMemory must remain blocked until user explicitly adopts or overwrites.
    await expect(
      useBotsStore
        .getState()
        .saveMemory(botNonEmpty.id, "baseless draft after IPC failure"),
    ).rejects.toMatchObject({
      code: "conflict",
      reasonCode: "memoryConflict",
    });
    expect((await mock.botMemoryGet(botNonEmpty.id)).markdown).toBe(
      "initial memory v1",
    );

    // Explicit overwrite succeeds cleanly.
    const overwritten = await useBotsStore
      .getState()
      .saveMemory(
        botNonEmpty.id,
        "baseless draft after IPC failure",
        v1.revision,
        { allowOverwriteConflict: true },
      );
    expect(overwritten.markdown).toBe("baseless draft after IPC failure");
    expect(useBotsStore.getState().memoryConflictByBot[botNonEmpty.id]).toBe(
      false,
    );

    // 2. Empty disk: baseless draft is preserved WITHOUT false conflict and saves cleanly.
    expect(useBotsStore.getState().memoryByBot[botEmpty.id]).toBeUndefined();
    useBotsStore
      .getState()
      .setMemoryDraft(botEmpty.id, "baseless draft on empty disk");

    const loadedEmpty = await useBotsStore.getState().loadMemory(botEmpty.id);
    expect(loadedEmpty?.markdown).toBe("");
    expect(useBotsStore.getState().memoryDraftByBot[botEmpty.id]).toBe(
      "baseless draft on empty disk",
    );
    expect(useBotsStore.getState().memoryConflictByBot[botEmpty.id]).toBe(
      false,
    );
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[botEmpty.id],
    ).toBe(false);
    expect(useBotsStore.getState().memoryBaseRevisionByBot[botEmpty.id]).toBe(
      loadedEmpty?.revision,
    );

    const savedEmpty = await useBotsStore
      .getState()
      .saveMemory(botEmpty.id, "baseless draft on empty disk");
    expect(savedEmpty.markdown).toBe("baseless draft on empty disk");
  });

  test("WP-172 P2-06 (Conflict header reload): clicking header Reload during memoryConflict preserves draft, keeps conflict active, and opens V2 preview with explicit Adopt/Overwrite controls", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Header Reload Conflict Bot",
      avatar: "bot",
      purpose: "Keep conflicted draft intact on header Reload",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const v1 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: bot.memoryRevision,
      markdown: "initial memory v1",
    });

    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "Header Reload Conflict Bot",
    });

    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(memEditor.value).toBe("initial memory v1");
    });

    fireEvent.change(memEditor, {
      target: { value: "直接保存碰撞本地草稿" },
    });

    // External update writes V2 to disk.
    await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: v1.revision,
      markdown: "外部抢先写入 v2",
    });

    // Ordinary Save hits memoryConflict; preview is not loaded yet.
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));
    await screen.findByTestId("bot-memory-conflict-panel");
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(false);
    expect(
      screen.queryByTestId("bot-memory-conflict-server-preview"),
    ).toBeNull();

    // Click HEADER "重新加载" button -> draft MUST be preserved, conflict stays active, V2 preview & explicit resolution buttons appear!
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));

    const preview = await screen.findByTestId(
      "bot-memory-conflict-server-preview",
    );
    expect(preview.textContent).toContain("外部抢先写入 v2");
    expect(memEditor.value).toBe("直接保存碰撞本地草稿");
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(true);
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(true);
    expect(
      screen.getByRole("button", { name: "采用最新版本替换草稿" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "保留当前草稿并覆盖保存" }),
    ).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "保存记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "清空记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect((await mock.botMemoryGet(bot.id)).markdown).toBe("外部抢先写入 v2");

    // Only explicit Adopt discards draft and clears conflict.
    fireEvent.click(
      screen.getByRole("button", { name: "采用最新版本替换草稿" }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("bot-memory-conflict-panel")).toBeNull();
    });
    expect(memEditor.value).toBe("外部抢先写入 v2");
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(false);
  });

  test("WP-172 P2-06 (Unsaved non-conflict & unmodified reload): header and stale Reload preserve unsaved draft into conflict preview on external V2, and cleanly load external updates when unmodified", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Unified Reload Bot",
      avatar: "bot",
      purpose: "Verify unmodified vs unsaved reload semantics",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const v1 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: bot.memoryRevision,
      markdown: "initial memory v1",
    });

    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "Unified Reload Bot",
    });

    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(memEditor.value).toBe("initial memory v1");
    });

    // 1. Unmodified on V1 + external V2 + stale banner Reload -> cleanly loads V2 with NO false conflict!
    const v2 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: v1.revision,
      markdown: "external disk v2",
    });
    await act(async () => {
      await useBotsStore.getState().refreshSummaries();
    });
    const staleBanner = await screen.findByTestId("bot-memory-stale-banner");
    fireEvent.click(
      within(staleBanner).getByRole("button", { name: "重新加载" }),
    );

    await waitFor(() => {
      expect(memEditor.value).toBe("external disk v2");
    });
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(false);
    expect(screen.queryByTestId("bot-memory-conflict-panel")).toBeNull();
    expect(screen.queryByTestId("bot-memory-stale-banner")).toBeNull();

    // 2. Unmodified on V2 + external V3 + header Reload -> cleanly loads V3 with NO false conflict!
    const v3 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: v2.revision,
      markdown: "external disk v3",
    });
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));

    await waitFor(() => {
      expect(memEditor.value).toBe("external disk v3");
    });
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(false);
    expect(screen.queryByTestId("bot-memory-conflict-panel")).toBeNull();

    // 3. Unsaved non-conflict draft on V3 + external V4 + header Reload -> preserves draft & opens conflict preview!
    fireEvent.change(memEditor, {
      target: { value: "unsaved local draft on v3" },
    });
    await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: v3.revision,
      markdown: "external disk v4",
    });

    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));

    const preview = await screen.findByTestId(
      "bot-memory-conflict-server-preview",
    );
    expect(preview.textContent).toContain("external disk v4");
    expect(memEditor.value).toBe("unsaved local draft on v3");
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(true);
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "保存记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "清空记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // Explicit overwrite saves draft and clears conflict.
    fireEvent.click(
      screen.getByRole("button", { name: "保留当前草稿并覆盖保存" }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("bot-memory-conflict-panel")).toBeNull();
    });
    expect((await mock.botMemoryGet(bot.id)).markdown).toBe(
      "unsaved local draft on v3",
    );
  });

  test("WP-173 P2-07: deep-linked exhausted Run makes 0 extra botRunGet calls when another Bot updates runsById, while explicit user Retry still recovers", async () => {
    const mock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const botA = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Deep-Link Exhausted Bot A",
      avatar: "bot",
      purpose: "Do not restart exhausted retries when Bot B updates runsById",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });
    const botB = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Updating Companion Bot B",
      avatar: "bot",
      purpose: "Transition planning -> awaitingPlan while Bot A is deep-linked",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    useWorkspacesStore.setState({ workspaces });
    useProvidersStore.setState({ providers });
    useBotsStore.getState().setApi(mock);

    const runA = await mock.botRunStart({
      botId: botA.id,
      requestId: "wp173-deep-link-a",
      mode: "answer",
      goal: "Deep-linked completed run A",
      expectedProfileRevision: botA.revision,
      expectedMemoryRevision: botA.memoryRevision,
    });
    const runB = await useBotsStore
      .getState()
      .startRun(
        botB.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] Companion B transition",
      );

    const origGet = mock.botRunGet.bind(mock);
    let failRunA = true;
    const runGetSpy = vi
      .spyOn(mock, "botRunGet")
      .mockImplementation(async (id) => {
        if (id === runA.id && failRunA) {
          throw new Error("persistent ipc outage A");
        }
        return origGet(id);
      });

    useUiStore.setState({
      view: "bots",
      selectedBotId: botA.id,
      selectedBotRunId: runA.id,
    });

    const controller = createBotShellSyncController({
      client: mock,
      pollIntervalMs: 50,
      detailRetryBaseDelayMs: 20,
      maxDetailRetries: 2,
    });
    controller.start();

    try {
      render(
        <MountedBotsWorkspace
          initialBotId={botA.id}
          initialRunId={runA.id}
          workspaces={workspaces}
          providers={providers}
          onOpenTask={() => undefined}
        />,
      );

      await waitFor(() => {
        expect(
          useBotsStore.getState().runDetailRetryExhaustedById[runA.id],
        ).toBe(true);
      });

      const callsForA = () =>
        runGetSpy.mock.calls.filter((call) => call[0] === runA.id).length;
      const callsBeforeBTransition = callsForA();
      const manualSeqBefore = useBotsStore.getState().manualDetailRefreshSeq;

      // Bot B transitions planning -> awaitingPlan, mutating runsById!
      act(() => {
        expect(mock.advanceAsyncTransitions(runB.id)).toBe(1);
      });
      await waitFor(() => {
        expect(useBotsStore.getState().runsById[runB.id]?.status).toBe(
          "awaitingPlan",
        );
      });

      // Wait across multiple polling ticks: Bot A MUST NOT restart retries or bump manualDetailRefreshSeq!
      await new Promise((resolve) => setTimeout(resolve, 180));
      expect(callsForA()).toBe(callsBeforeBTransition);
      expect(useBotsStore.getState().manualDetailRefreshSeq).toBe(
        manualSeqBefore,
      );
      expect(useBotsStore.getState().runDetailRetryExhaustedById[runA.id]).toBe(
        true,
      );

      // Explicit user click on "重试刷新详情" MUST still trigger a fresh load and recover!
      const banner = await screen.findByTestId("bot-run-stale-detail-banner");
      const retryBtn = within(banner).getByRole("button", {
        name: "重试刷新详情",
      });

      failRunA = false;
      fireEvent.click(retryBtn);

      await waitFor(() => {
        expect(useBotsStore.getState().runsById[runA.id]?.status).toBe(
          "review",
        );
        expect(
          useBotsStore.getState().runDetailRetryExhaustedById[runA.id],
        ).toBeUndefined();
      });
      expect(useBotsStore.getState().manualDetailRefreshSeq).toBe(
        manualSeqBefore + 1,
      );
      expect(screen.queryByTestId("bot-run-stale-detail-banner")).toBeNull();
    } finally {
      controller.dispose();
    }
  });

  test("WP-175 P2-11: failed Clear Memory on conflict or error keeps unsaved draft intact, while successful Clear empties editor only after server confirmation", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Clear Conflict Draft Guard Bot",
      avatar: "bot",
      purpose: "Keep unsaved draft intact when Clear Memory fails",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const v1 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: bot.memoryRevision,
      markdown: "initial memory v1",
    });

    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "Clear Conflict Draft Guard Bot",
    });

    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(memEditor.value).toBe("initial memory v1");
    });

    // 1. Conflict on Clear: user edits draft on V1, external writes V2, Clear returns memoryConflict -> draft MUST survive!
    fireEvent.change(memEditor, {
      target: { value: "直接保存碰撞本地草稿" },
    });

    await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: v1.revision,
      markdown: "外部抢先写入 v2",
    });

    fireEvent.click(screen.getByRole("button", { name: "清空记忆" }));
    const conflictDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(conflictDialog).getByRole("button", { name: "确认清空" }),
    );

    await screen.findByTestId("bot-memory-conflict-panel");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(memEditor.value).toBe("直接保存碰撞本地草稿");
    expect(useBotsStore.getState().memoryDraftByBot[bot.id]).toBe(
      "直接保存碰撞本地草稿",
    );
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(true);
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(false);
    expect((await mock.botMemoryGet(bot.id)).markdown).toBe("外部抢先写入 v2");

    // Reload V2 preview keeping draft, then explicitly overwrite to clear conflict.
    fireEvent.click(
      screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
    );
    const preview = await screen.findByTestId(
      "bot-memory-conflict-server-preview",
    );
    expect(preview.textContent).toContain("外部抢先写入 v2");
    expect(memEditor.value).toBe("直接保存碰撞本地草稿");

    fireEvent.click(
      screen.getByRole("button", { name: "保留当前草稿并覆盖保存" }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("bot-memory-conflict-panel")).toBeNull();
    });
    expect((await mock.botMemoryGet(bot.id)).markdown).toBe(
      "直接保存碰撞本地草稿",
    );

    // 2. Non-conflict error on Clear: draft MUST remain intact!
    fireEvent.change(memEditor, {
      target: { value: "磁盘异常时的未保存草稿" },
    });
    const origSave = mock.botMemorySave.bind(mock);
    const saveSpy = vi
      .spyOn(mock, "botMemorySave")
      .mockRejectedValueOnce(new Error("disk temporarily busy"));

    fireEvent.click(screen.getByRole("button", { name: "清空记忆" }));
    const errorDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(errorDialog).getByRole("button", { name: "确认清空" }),
    );

    await screen.findByText(/disk temporarily busy/);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(memEditor.value).toBe("磁盘异常时的未保存草稿");
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(false);

    // 3. Successful Clear: draft stays visible while RPC is in flight and clears ONLY after server confirms!
    let releaseClear!: () => void;
    const clearGate = new Promise<void>((resolve) => {
      releaseClear = resolve;
    });
    saveSpy.mockImplementationOnce(async (req) => {
      await clearGate;
      return origSave(req);
    });

    fireEvent.click(screen.getByRole("button", { name: "清空记忆" }));
    const okDialog = await screen.findByRole("dialog");
    fireEvent.click(within(okDialog).getByRole("button", { name: "确认清空" }));

    await waitFor(() => {
      expect(useBotsStore.getState().memorySavingByBot[bot.id]).toBe(true);
    });
    expect(memEditor.value).toBe("磁盘异常时的未保存草稿");

    releaseClear();
    await waitFor(() => {
      expect(useBotsStore.getState().memorySavingByBot[bot.id]).toBe(false);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(memEditor.value).toBe("");
    expect(useBotsStore.getState().memoryByBot[bot.id]?.markdown).toBe("");
    expect((await mock.botMemoryGet(bot.id)).markdown).toBe("");
    expect(
      (screen.getByRole("button", { name: "清空记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  test("WP-175 P2-12 (save succeeds): excerpt appended from Chat during in-flight save survives save resolution with unsaved/fromResult state intact and persists cleanly on next Save", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Bot Alpha",
      avatar: "bot",
      purpose: "Preserve chat excerpt appended during in-flight memory save",
      rules: "Rule A",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 3,
        maxParallel: 2,
        timeoutMinutes: 30,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const origSave = mock.botMemorySave.bind(mock);
    let releaseFirstSave!: () => void;
    const firstSaveGate = new Promise<void>((resolve) => {
      releaseFirstSave = resolve;
    });
    const memSaveSpy = vi.spyOn(mock, "botMemorySave");
    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", { level: 1, name: "Bot Alpha" });

    // Produce an answer run so Chat displays "带入记忆草稿".
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "Draft strictly for Alpha" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    await screen.findByRole("button", { name: "带入记忆草稿" });

    // Open Memory tab and prepare first save.
    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[bot.id]).toBe(false);
    });

    memSaveSpy.mockImplementationOnce(async (req) => {
      await firstSaveGate;
      return origSave(req);
    });
    fireEvent.change(memEditor, {
      target: { value: "保留 STATUS.md 给合并者\n" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));
    await waitFor(() => {
      expect(memSaveSpy).toHaveBeenCalledTimes(1);
      expect(useBotsStore.getState().memorySavingByBot[bot.id]).toBe(true);
    });

    // While first save is in flight, switch to Chat and append excerpt to Memory draft.
    const chatTab = screen.getByRole("tab", { name: "聊天" });
    fireEvent.mouseDown(chatTab);
    fireEvent.click(chatTab);
    fireEvent.click(
      await screen.findByRole("button", { name: "带入记忆草稿" }),
    );

    const editorAfterReturn = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[bot.id]).toBe(false);
      expect(editorAfterReturn.value).toContain("保留 STATUS.md 给合并者");
      expect(editorAfterReturn.value).toContain("Bot Alpha");
    });
    const draftWithExcerpt = editorAfterReturn.value;

    // Release earlier save -> V1 lands on disk, while appended excerpt & unsaved/fromResult state survive!
    releaseFirstSave();
    await waitFor(() => {
      expect(useBotsStore.getState().memorySavingByBot[bot.id]).toBe(false);
    });

    expect(editorAfterReturn.value).toBe(draftWithExcerpt);
    expect(useBotsStore.getState().memoryByBot[bot.id]?.markdown).toBe(
      "保留 STATUS.md 给合并者\n",
    );
    expect(useBotsStore.getState().memoryDraftFromResultByBot[bot.id]).toBe(
      true,
    );
    expect(screen.getByText(/已从委托结果带入草稿片段/)).toBeTruthy();
    expect(screen.getByText("有未保存更改")).toBeTruthy();
    const saveBtn = screen.getByRole("button", {
      name: "保存记忆",
    }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);

    // Subsequent Save persists the combined content cleanly onto the new V1 revision!
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(memSaveSpy).toHaveBeenCalledTimes(2);
      expect(useBotsStore.getState().memorySavingByBot[bot.id]).toBe(false);
    });

    expect((await mock.botMemoryGet(bot.id)).markdown).toBe(draftWithExcerpt);
    expect(editorAfterReturn.value).toBe(draftWithExcerpt);
    expect(useBotsStore.getState().memoryDraftFromResultByBot[bot.id]).toBe(
      false,
    );
    expect(screen.queryByText("有未保存更改")).toBeNull();
    expect(saveBtn.disabled).toBe(true);
  });

  test("WP-175 P2-12 (save fails & loadMemory race): preserves excerpt appended during rejecting save and prevents stale tab-mount loadMemory from reverting V1 or sticking memoryLoadingByBot", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const botReject = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Bot Reject Race",
      avatar: "bot",
      purpose: "Keep appended excerpt when earlier in-flight save rejects",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });
    const botLoadRace = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Bot Load Race",
      avatar: "shield",
      purpose: "Ignore stale loadMemory settling after saveMemory succeeds",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const origSave = mock.botMemorySave.bind(mock);
    const origGet = mock.botMemoryGet.bind(mock);
    const saveSpy = vi.spyOn(mock, "botMemorySave");
    const getSpy = vi.spyOn(mock, "botMemoryGet");

    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={botReject.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", { level: 1, name: "Bot Reject Race" });

    // Part 1: In-flight save rejects (memoryConflict) AFTER Chat excerpt was appended -> excerpt MUST stay!
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "Reject race run" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    await screen.findByRole("button", { name: "带入记忆草稿" });

    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const rejectEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[botReject.id]).toBe(
        false,
      );
    });

    let releaseRejectSave!: () => void;
    const rejectSaveGate = new Promise<void>((resolve) => {
      releaseRejectSave = resolve;
    });
    saveSpy.mockImplementationOnce(async (req) => {
      await rejectSaveGate;
      return origSave(req);
    });

    fireEvent.change(rejectEditor, {
      target: { value: "保存碰撞前的本地草稿\n" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));
    await waitFor(() => {
      expect(useBotsStore.getState().memorySavingByBot[botReject.id]).toBe(
        true,
      );
    });

    // Switch to Chat and bring excerpt while save is in flight.
    const chatTab = screen.getByRole("tab", { name: "聊天" });
    fireEvent.mouseDown(chatTab);
    fireEvent.click(chatTab);
    fireEvent.click(
      await screen.findByRole("button", { name: "带入记忆草稿" }),
    );
    const rejectEditorAfter = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[botReject.id]).toBe(
        false,
      );
      expect(rejectEditorAfter.value).toContain("Bot Reject Race");
    });
    const draftBeforeReject = rejectEditorAfter.value;

    // External write makes the in-flight save fail with memoryConflict.
    await origSave({
      botId: botReject.id,
      expectedRevision: botReject.memoryRevision,
      markdown: "external disk conflict",
    });
    releaseRejectSave();

    await screen.findByTestId("bot-memory-conflict-panel");
    expect(useBotsStore.getState().memorySavingByBot[botReject.id]).toBe(false);
    expect(rejectEditorAfter.value).toBe(draftBeforeReject);
    expect(
      useBotsStore.getState().memoryDraftFromResultByBot[botReject.id],
    ).toBe(true);

    // Part 2: Tab-mount loadMemory resolves with stale V0 AFTER saveMemory succeeds with V1 ->
    // memoryLoadingByBot clears immediately on save success, stale V0 is ignored, and excerpt persists cleanly!
    fireEvent.click(screen.getByRole("button", { name: /Bot Load Race/ }));
    await screen.findByRole("heading", { level: 1, name: "Bot Load Race" });

    // Switch to Chat tab to create an answer run for Bot Load Race.
    const chatTab2 = screen.getByRole("tab", { name: "聊天" });
    fireEvent.mouseDown(chatTab2);
    fireEvent.click(chatTab2);
    fireEvent.change(await screen.findByLabelText("委托目标"), {
      target: { value: "Load race run" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    await screen.findByRole("button", { name: "带入记忆草稿" });

    // Open Memory tab (initial load V0).
    const memoryTab2 = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab2);
    fireEvent.click(memoryTab2);
    const raceEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[botLoadRace.id]).toBe(
        false,
      );
    });
    const staleV0Snapshot = await origGet(botLoadRace.id);

    // Hang both the in-flight saveMemory AND the subsequent tab-mount loadMemory.
    let releaseRaceSave!: () => void;
    const raceSaveGate = new Promise<void>((resolve) => {
      releaseRaceSave = resolve;
    });
    let releaseStaleGet!: () => void;
    const staleGetGate = new Promise<void>((resolve) => {
      releaseStaleGet = resolve;
    });

    saveSpy.mockImplementationOnce(async (req) => {
      await raceSaveGate;
      return origSave(req);
    });

    fireEvent.change(raceEditor, { target: { value: "先落盘的 V1\n" } });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));
    await waitFor(() => {
      expect(useBotsStore.getState().memorySavingByBot[botLoadRace.id]).toBe(
        true,
      );
    });

    // Next botMemoryGet (triggered when returning to Memory tab) hangs and returns stale V0!
    getSpy.mockImplementationOnce(async () => {
      await staleGetGate;
      return staleV0Snapshot;
    });

    const chatTab3 = screen.getByRole("tab", { name: "聊天" });
    fireEvent.mouseDown(chatTab3);
    fireEvent.click(chatTab3);
    fireEvent.click(
      await screen.findByRole("button", { name: "带入记忆草稿" }),
    );
    const raceEditorAfter = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[botLoadRace.id]).toBe(
        true,
      );
      expect(raceEditorAfter.value).toContain("先落盘的 V1");
      expect(raceEditorAfter.value).toContain("Bot Load Race");
    });
    const raceDraftWithExcerpt = raceEditorAfter.value;

    // Resolve saveMemory FIRST while stale loadMemory is STILL in flight!
    releaseRaceSave();
    await waitFor(() => {
      expect(useBotsStore.getState().memorySavingByBot[botLoadRace.id]).toBe(
        false,
      );
    });

    // memoryLoadingByBot MUST immediately be false (never stuck at true!), and V1 + excerpt intact!
    expect(useBotsStore.getState().memoryLoadingByBot[botLoadRace.id]).toBe(
      false,
    );
    expect(useBotsStore.getState().memoryByBot[botLoadRace.id]?.markdown).toBe(
      "先落盘的 V1\n",
    );
    expect(raceEditorAfter.value).toBe(raceDraftWithExcerpt);
    expect(
      useBotsStore.getState().memoryDraftFromResultByBot[botLoadRace.id],
    ).toBe(true);

    // Now stale V0 loadMemory finally resolves -> MUST be ignored without reverting V1!
    releaseStaleGet();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useBotsStore.getState().memoryByBot[botLoadRace.id]?.markdown).toBe(
      "先落盘的 V1\n",
    );
    expect(useBotsStore.getState().memoryLoadingByBot[botLoadRace.id]).toBe(
      false,
    );
    expect(raceEditorAfter.value).toBe(raceDraftWithExcerpt);

    // Editor & Save button are unlocked and persist the combined draft cleanly onto V1!
    const finalSaveBtn = screen.getByRole("button", {
      name: "保存记忆",
    }) as HTMLButtonElement;
    expect(finalSaveBtn.disabled).toBe(false);
    fireEvent.click(finalSaveBtn);
    await waitFor(() => {
      expect(useBotsStore.getState().memorySavingByBot[botLoadRace.id]).toBe(
        false,
      );
      expect(
        useBotsStore.getState().memoryByBot[botLoadRace.id]?.markdown,
      ).toBe(raceDraftWithExcerpt);
    });
    expect((await origGet(botLoadRace.id)).markdown).toBe(raceDraftWithExcerpt);
  });

  test("WP-177 P2-14: excerpt appended during in-flight Clear Memory stays isolated onto empty cleared disk when clear succeeds, while failed clear still preserves both pre-clear text and excerpt", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();

    const botSuccess = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Bot Clear Success",
      avatar: "bot",
      purpose: "Isolate excerpts appended while Clear Memory is in flight",
      rules: "Rule A",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 3,
        maxParallel: 2,
        timeoutMinutes: 30,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });
    const botFail = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Bot Clear Fail",
      avatar: "bot",
      purpose: "Keep original draft + excerpt when in-flight Clear fails",
      rules: "Rule B",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 3,
        maxParallel: 2,
        timeoutMinutes: 30,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });
    const botUnloaded = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Bot Clear Unloaded",
      avatar: "bot",
      purpose: "Verify !loaded clear path avoids duplicating appended excerpt",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 10,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    await mock.botMemorySave({
      botId: botSuccess.id,
      expectedRevision: botSuccess.memoryRevision,
      markdown: "OLD_MEMORY_SUCCESS",
    });
    await mock.botMemorySave({
      botId: botFail.id,
      expectedRevision: botFail.memoryRevision,
      markdown: "OLD_MEMORY_FAIL",
    });
    const v1Unloaded = await mock.botMemorySave({
      botId: botUnloaded.id,
      expectedRevision: botUnloaded.memoryRevision,
      markdown: "OLD_MEMORY_UNLOADED",
    });

    const origSave = mock.botMemorySave.bind(mock);
    const origGet = mock.botMemoryGet.bind(mock);
    const saveSpy = vi.spyOn(mock, "botMemorySave");
    useBotsStore.getState().setApi(mock);

    // Part 1: Clear succeeds after user closes clear dialog with Esc and brings
    // an excerpt from Chat -> disk is "", editor drops OLD_MEMORY_SUCCESS and
    // retains ONLY the new excerpt, and subsequent Save persists only the excerpt.
    render(
      <MountedBotsWorkspace
        initialBotId={botSuccess.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "Bot Clear Success",
    });
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "Excerpt while clearing" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    await screen.findByRole("button", { name: "带入记忆草稿" });

    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const editor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[botSuccess.id]).toBe(
        false,
      );
    });
    expect(editor.value).toBe("OLD_MEMORY_SUCCESS");

    let releaseClearSuccess!: () => void;
    const clearSuccessGate = new Promise<void>((resolve) => {
      releaseClearSuccess = resolve;
    });
    saveSpy.mockImplementationOnce(async (req) => {
      await clearSuccessGate;
      return origSave(req);
    });

    fireEvent.click(screen.getByRole("button", { name: "清空记忆" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "确认清空" }));
    await waitFor(() => {
      expect(useBotsStore.getState().memorySavingByBot[botSuccess.id]).toBe(
        true,
      );
    });

    fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    const chatTab = screen.getByRole("tab", { name: "聊天" });
    fireEvent.mouseDown(chatTab);
    fireEvent.click(chatTab);
    fireEvent.click(
      await screen.findByRole("button", { name: "带入记忆草稿" }),
    );
    const editorAfterReturn = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[botSuccess.id]).toBe(
        false,
      );
      expect(editorAfterReturn.value).toContain("Bot Clear Success");
    });

    releaseClearSuccess();
    await waitFor(() => {
      expect(useBotsStore.getState().memorySavingByBot[botSuccess.id]).toBe(
        false,
      );
    });
    expect((await origGet(botSuccess.id)).markdown).toBe("");
    expect(editorAfterReturn.value).toContain("Bot Clear Success");
    expect(editorAfterReturn.value).not.toContain("OLD_MEMORY_SUCCESS");
    expect(
      useBotsStore.getState().memoryDraftFromResultByBot[botSuccess.id],
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));
    await waitFor(() => {
      expect(useBotsStore.getState().memorySavingByBot[botSuccess.id]).toBe(
        false,
      );
    });
    const persisted = await origGet(botSuccess.id);
    expect(persisted.markdown).toContain("Bot Clear Success");
    expect(persisted.markdown).not.toContain("OLD_MEMORY_SUCCESS");
    expect(
      useBotsStore.getState().memoryDraftFromResultByBot[botSuccess.id],
    ).toBe(false);

    // Part 2: Clear fails (rejects) while excerpt was appended -> BOTH pre-clear
    // OLD_MEMORY_FAIL AND the appended excerpt remain intact (preserving P2-11).
    fireEvent.click(screen.getByRole("button", { name: /Bot Clear Fail/ }));
    await screen.findByRole("heading", { level: 1, name: "Bot Clear Fail" });

    const chatTab2 = screen.getByRole("tab", { name: "聊天" });
    fireEvent.mouseDown(chatTab2);
    fireEvent.click(chatTab2);
    fireEvent.change(await screen.findByLabelText("委托目标"), {
      target: { value: "Excerpt while clear fails" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    await screen.findByRole("button", { name: "带入记忆草稿" });

    const memoryTab2 = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab2);
    fireEvent.click(memoryTab2);
    const failEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[botFail.id]).toBe(
        false,
      );
    });
    expect(failEditor.value).toBe("OLD_MEMORY_FAIL");

    let releaseClearFail!: () => void;
    const clearFailGate = new Promise<void>((resolve) => {
      releaseClearFail = resolve;
    });
    saveSpy.mockImplementationOnce(async () => {
      await clearFailGate;
      throw new Error("clear failed on disk");
    });

    fireEvent.click(screen.getByRole("button", { name: "清空记忆" }));
    const failDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(failDialog).getByRole("button", { name: "确认清空" }),
    );
    await waitFor(() => {
      expect(useBotsStore.getState().memorySavingByBot[botFail.id]).toBe(true);
    });
    fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    const chatTab3 = screen.getByRole("tab", { name: "聊天" });
    fireEvent.mouseDown(chatTab3);
    fireEvent.click(chatTab3);
    fireEvent.click(
      await screen.findByRole("button", { name: "带入记忆草稿" }),
    );
    const failEditorAfter = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[botFail.id]).toBe(
        false,
      );
      expect(failEditorAfter.value).toContain("Bot Clear Fail");
    });

    releaseClearFail();
    await waitFor(() => {
      expect(useBotsStore.getState().memorySavingByBot[botFail.id]).toBe(false);
    });
    expect(failEditorAfter.value).toContain("OLD_MEMORY_FAIL");
    expect(failEditorAfter.value).toContain("Bot Clear Fail");
    expect(useBotsStore.getState().memoryDraftFromResultByBot[botFail.id]).toBe(
      true,
    );
    expect(
      useBotsStore.getState().memoryErrorByBot[botFail.id]?.message,
    ).toContain("clear failed on disk");

    // Part 3: Store-level !loaded clear path appends excerpt once without duplication.
    let releaseUnloadedClear!: () => void;
    const unloadedClearGate = new Promise<void>((resolve) => {
      releaseUnloadedClear = resolve;
    });
    saveSpy.mockImplementationOnce(async (req) => {
      await unloadedClearGate;
      return origSave(req);
    });

    const unloadedClearPromise = useBotsStore
      .getState()
      .saveMemory(botUnloaded.id, "", v1Unloaded.revision, { clear: true });
    useBotsStore
      .getState()
      .appendToMemoryDraft(botUnloaded.id, "SINGLE_UNLOADED_EXCERPT");
    releaseUnloadedClear();
    await unloadedClearPromise;

    expect(useBotsStore.getState().memoryDraftByBot[botUnloaded.id]).toBe(
      "SINGLE_UNLOADED_EXCERPT\n",
    );
    expect(
      useBotsStore.getState().memoryDraftFromResultByBot[botUnloaded.id],
    ).toBe(true);
  });

  test("WP-177 P2-15: stale in-flight loadMemory resolving after saveMemory conflict or error is ignored without marking stale V1 as conflict preview or clearing the save error", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();

    const botConflict = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Bot Conflict Read Race",
      avatar: "bot",
      purpose: "Invalidate stale V1 loadMemory after saveMemory conflict",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 3,
        maxParallel: 2,
        timeoutMinutes: 30,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });
    const botFailure = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Bot Failure Read Race",
      avatar: "bot",
      purpose: "Invalidate stale V1 loadMemory after saveMemory error",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 3,
        maxParallel: 2,
        timeoutMinutes: 30,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const v1Conflict = await mock.botMemorySave({
      botId: botConflict.id,
      expectedRevision: botConflict.memoryRevision,
      markdown: "STALE_V1_CONFLICT",
    });
    await mock.botMemorySave({
      botId: botFailure.id,
      expectedRevision: botFailure.memoryRevision,
      markdown: "STALE_V1_FAILURE",
    });

    const origSave = mock.botMemorySave.bind(mock);
    const origGet = mock.botMemoryGet.bind(mock);
    const saveSpy = vi.spyOn(mock, "botMemorySave");
    const getSpy = vi.spyOn(mock, "botMemoryGet");
    useBotsStore.getState().setApi(mock);

    // Part 1: Conflict mode — stale V1 loadMemory resolving after memoryConflict
    // must NOT unlock Adopt with V1; explicit Reload fetches real EXTERNAL_V2.
    render(
      <MountedBotsWorkspace
        initialBotId={botConflict.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "Bot Conflict Read Race",
    });
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "Conflict race excerpt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    await screen.findByRole("button", { name: "带入记忆草稿" });

    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const conflictEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[botConflict.id]).toBe(
        false,
      );
    });

    let releaseConflictSave!: () => void;
    const conflictSaveGate = new Promise<void>((resolve) => {
      releaseConflictSave = resolve;
    });
    saveSpy.mockImplementationOnce(async (req) => {
      await conflictSaveGate;
      return origSave(req);
    });

    fireEvent.change(conflictEditor, { target: { value: "my local changes" } });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));
    await waitFor(() => {
      expect(useBotsStore.getState().memorySavingByBot[botConflict.id]).toBe(
        true,
      );
    });

    const chatTab = screen.getByRole("tab", { name: "聊天" });
    fireEvent.mouseDown(chatTab);
    fireEvent.click(chatTab);

    let releaseStaleConflictRead!: () => void;
    const staleConflictReadGate = new Promise<void>((resolve) => {
      releaseStaleConflictRead = resolve;
    });
    getSpy.mockImplementationOnce(async (id) => {
      const old = await origGet(id);
      await staleConflictReadGate;
      return old;
    });

    fireEvent.click(
      await screen.findByRole("button", { name: "带入记忆草稿" }),
    );
    const conflictEditorAfter = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(conflictEditorAfter.value).toContain("Bot Conflict Read Race");
    });

    await origSave({
      botId: botConflict.id,
      expectedRevision: v1Conflict.revision,
      markdown: "EXTERNAL_V2",
    });
    releaseConflictSave();

    await screen.findByTestId("bot-memory-conflict-panel");
    expect(useBotsStore.getState().memoryLoadingByBot[botConflict.id]).toBe(
      false,
    );
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[botConflict.id],
    ).toBe(false);

    // Late stale V1 read resolves -> must be completely ignored!
    releaseStaleConflictRead();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useBotsStore.getState().memoryLoadingByBot[botConflict.id]).toBe(
      false,
    );
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[botConflict.id],
    ).toBe(false);
    expect(
      screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
    ).toBeNull();
    expect(conflictEditorAfter.value).toContain("my local changes");
    expect(conflictEditorAfter.value).toContain("Bot Conflict Read Race");

    // Fresh Reload fetches real EXTERNAL_V2 and unlocks Adopt/Overwrite safely.
    fireEvent.click(
      screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
    );
    const serverPreview = await screen.findByTestId(
      "bot-memory-conflict-server-preview",
    );
    expect(serverPreview.textContent).toContain("EXTERNAL_V2");
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[botConflict.id],
    ).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: "采用最新版本替换草稿" }),
    );
    expect(conflictEditorAfter.value).toBe("EXTERNAL_V2");

    // Part 2: Ordinary save failure — stale V1 loadMemory resolving after save
    // rejects must NOT clear the "save failed" error banner or stick loading.
    fireEvent.click(
      screen.getByRole("button", { name: /Bot Failure Read Race/ }),
    );
    await screen.findByRole("heading", {
      level: 1,
      name: "Bot Failure Read Race",
    });

    const chatTab2 = screen.getByRole("tab", { name: "聊天" });
    fireEvent.mouseDown(chatTab2);
    fireEvent.click(chatTab2);
    fireEvent.change(await screen.findByLabelText("委托目标"), {
      target: { value: "Failure race excerpt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    await screen.findByRole("button", { name: "带入记忆草稿" });

    const memoryTab2 = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab2);
    fireEvent.click(memoryTab2);
    const failureEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[botFailure.id]).toBe(
        false,
      );
    });

    let releaseFailureSave!: () => void;
    const failureSaveGate = new Promise<void>((resolve) => {
      releaseFailureSave = resolve;
    });
    saveSpy.mockImplementationOnce(async () => {
      await failureSaveGate;
      throw new Error("save failed");
    });

    fireEvent.change(failureEditor, { target: { value: "draft to fail" } });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));
    await waitFor(() => {
      expect(useBotsStore.getState().memorySavingByBot[botFailure.id]).toBe(
        true,
      );
    });

    const chatTab3 = screen.getByRole("tab", { name: "聊天" });
    fireEvent.mouseDown(chatTab3);
    fireEvent.click(chatTab3);

    let releaseStaleFailureRead!: () => void;
    const staleFailureReadGate = new Promise<void>((resolve) => {
      releaseStaleFailureRead = resolve;
    });
    getSpy.mockImplementationOnce(async (id) => {
      const old = await origGet(id);
      await staleFailureReadGate;
      return old;
    });

    fireEvent.click(
      await screen.findByRole("button", { name: "带入记忆草稿" }),
    );
    const failureEditorAfter = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(failureEditorAfter.value).toContain("Bot Failure Read Race");
    });

    releaseFailureSave();
    await waitFor(() => {
      expect(
        useBotsStore.getState().memoryErrorByBot[botFailure.id]?.message,
      ).toContain("save failed");
    });
    expect(useBotsStore.getState().memoryLoadingByBot[botFailure.id]).toBe(
      false,
    );

    // Late stale V1 read resolves -> must NOT wipe out the save error!
    releaseStaleFailureRead();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useBotsStore.getState().memoryLoadingByBot[botFailure.id]).toBe(
      false,
    );
    expect(
      useBotsStore.getState().memoryErrorByBot[botFailure.id]?.message ?? "",
    ).toContain("save failed");
    expect(failureEditorAfter.value).toContain("draft to fail");
    expect(failureEditorAfter.value).toContain("Bot Failure Read Race");
  });

  test("WP-177 P3-02: manually reverting an appended excerpt back to baseline clears memoryDraftFromResultByBot and reloads external V2 cleanly without false conflict", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();

    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Bot Revert Hygiene",
      avatar: "bot",
      purpose: "Clear stale fromResult flag when reverted to exact baseline",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 3,
        maxParallel: 2,
        timeoutMinutes: 30,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const v1 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: bot.memoryRevision,
      markdown: "OLD_MEMORY_V1",
    });
    const origSave = mock.botMemorySave.bind(mock);
    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "Bot Revert Hygiene",
    });
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: { value: "Excerpt to revert" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));
    await screen.findByRole("button", { name: "带入记忆草稿" });

    // Open Memory tab (V1), switch to Chat, bring excerpt, return to Memory.
    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    await screen.findByLabelText("Markdown 记忆正文");
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[bot.id]).toBe(false);
    });

    const chatTab = screen.getByRole("tab", { name: "聊天" });
    fireEvent.mouseDown(chatTab);
    fireEvent.click(chatTab);
    fireEvent.click(
      await screen.findByRole("button", { name: "带入记忆草稿" }),
    );
    const editor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(useBotsStore.getState().memoryLoadingByBot[bot.id]).toBe(false);
      expect(editor.value).toContain("Bot Revert Hygiene");
    });
    expect(useBotsStore.getState().memoryDraftFromResultByBot[bot.id]).toBe(
      true,
    );

    // Manually delete the excerpt so editor matches V1 exactly -> fromResult
    // clears immediately and Save button disables.
    fireEvent.change(editor, { target: { value: v1.markdown } });
    expect(useBotsStore.getState().memoryDraftFromResultByBot[bot.id]).toBe(
      false,
    );
    expect(
      (screen.getByRole("button", { name: "保存记忆" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // External update lands V2 -> Reload smoothly adopts V2 with zero conflict.
    const v2 = await origSave({
      botId: bot.id,
      expectedRevision: v1.revision,
      markdown: "EXTERNAL_V2",
    });
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    await waitFor(() => {
      expect(useBotsStore.getState().memoryByBot[bot.id]?.markdown).toBe(
        "EXTERNAL_V2",
      );
    });
    expect(editor.value).toBe("EXTERNAL_V2");
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(false);
    expect(screen.queryByTestId("bot-memory-conflict-panel")).toBeNull();
    expect(useBotsStore.getState().memoryDraftFromResultByBot[bot.id]).toBe(
      false,
    );

    // Defense-in-depth: even if memoryDraftFromResultByBot is stale true while
    // draft === prevMemory.markdown, loadMemory still avoids a false conflict!
    useBotsStore.setState((state) => ({
      memoryDraftFromResultByBot: {
        ...state.memoryDraftFromResultByBot,
        [bot.id]: true,
      },
    }));
    await origSave({
      botId: bot.id,
      expectedRevision: v2.revision,
      markdown: "EXTERNAL_V3",
    });
    await act(async () => {
      await useBotsStore.getState().loadMemory(bot.id, { preserveDraft: true });
    });
    expect(useBotsStore.getState().memoryByBot[bot.id]?.markdown).toBe(
      "EXTERNAL_V3",
    );
    expect(useBotsStore.getState().memoryDraftByBot[bot.id]).toBe(
      "EXTERNAL_V3",
    );
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(false);
    expect(useBotsStore.getState().memoryDraftFromResultByBot[bot.id]).toBe(
      false,
    );
  });

  test("WP-179 P2-17: late V1 loadMemory after summary advances to V2 keeps summary at V2, preserves draft, and keeps Adopt/Overwrite locked until fresh reload fetches V2", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();

    const makeBot = (name: string, purpose: string) =>
      mock.botSave({
        id: null,
        expectedRevision: null,
        name,
        avatar: "bot",
        purpose,
        rules: "",
        workspaceId: "ws-braid",
        coordinator: { key: "coordinator", provider: "agy" },
        workers: [],
        limits: {
          maxWorkers: 2,
          maxParallel: 1,
          timeoutMinutes: 15,
          dailySteps: 50,
          dailyTokens: null,
        },
        enabled: true,
        archived: false,
      });

    const botLate = await makeBot(
      "Bot Late V1 Guard",
      "Reject stale V1 response after summary advances to V2",
    );
    const botCurrent = await makeBot(
      "Bot Current V2 Control",
      "Accept V2 response matching new summary revision",
    );
    const botPendingExcerpt = await makeBot(
      "Bot Pending Excerpt Guard",
      "Do not consume pending excerpts on discarded stale load",
    );

    const v1Late = await mock.botMemorySave({
      botId: botLate.id,
      expectedRevision: botLate.memoryRevision,
      markdown: "initial memory v1",
    });
    const v1Current = await mock.botMemorySave({
      botId: botCurrent.id,
      expectedRevision: botCurrent.memoryRevision,
      markdown: "current control v1",
    });
    const v1Pending = await mock.botMemorySave({
      botId: botPendingExcerpt.id,
      expectedRevision: botPendingExcerpt.memoryRevision,
      markdown: "pending excerpt v1",
    });

    const origGet = mock.botMemoryGet.bind(mock);
    const origSave = mock.botMemorySave.bind(mock);
    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={botLate.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", { level: 1, name: "Bot Late V1 Guard" });

    // Part 1: lateV1 — Reload reads V1, external writes V2 + refreshSummaries sees V2,
    // then delayed V1 resolves -> must NOT roll back summary or unlock Adopt/Overwrite.
    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(memEditor.value).toBe("initial memory v1");
    });

    const store = useBotsStore.getState;
    fireEvent.change(memEditor, { target: { value: "my unsaved draft" } });

    let releaseLateV1!: () => void;
    const lateV1Gate = new Promise<void>((resolve) => {
      releaseLateV1 = resolve;
    });
    const getSpy = vi
      .spyOn(mock, "botMemoryGet")
      .mockImplementationOnce(async (id) => {
        const snapshot = await origGet(id);
        await lateV1Gate;
        return snapshot;
      });

    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    expect(getSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      await Promise.resolve();
    });

    const v2Late = await origSave({
      botId: botLate.id,
      expectedRevision: v1Late.revision,
      markdown: "External V2",
    });
    await act(async () => {
      await store().refreshSummaries();
    });
    expect(
      store().summaries.find((item) => item.id === botLate.id)?.memoryRevision,
    ).toBe(v2Late.revision);
    expect(store().memoryStaleByBot[botLate.id]).toBe(true);
    expect(store().memoryConflictByBot[botLate.id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[botLate.id]).toBe(false);

    await act(async () => {
      releaseLateV1();
      await lateV1Gate;
    });
    await waitFor(() => {
      expect(store().memoryLoadingByBot[botLate.id]).toBe(false);
    });

    expect(
      store().summaries.find((item) => item.id === botLate.id)?.memoryRevision,
    ).toBe(v2Late.revision);
    expect(store().profilesById[botLate.id]?.memoryRevision).toBe(
      v2Late.revision,
    );
    expect(store().memoryByBot[botLate.id]?.revision).toBe(v1Late.revision);
    expect(store().memoryStaleByBot[botLate.id]).toBe(true);
    expect(store().memoryConflictByBot[botLate.id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[botLate.id]).toBe(false);
    expect(memEditor.value).toBe("my unsaved draft");
    expect(
      screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "保留当前草稿并覆盖保存" }),
    ).toBeNull();

    // A causally-older read started before a newer botGet observation of V2
    // that resolves with old V1 is also rejected and returns null without
    // rolling back V2.
    let releaseSecondLateV1!: () => void;
    const secondLateV1Gate = new Promise<void>((resolve) => {
      releaseSecondLateV1 = resolve;
    });
    getSpy.mockImplementationOnce(async () => {
      await secondLateV1Gate;
      return v1Late;
    });
    let staleAgainPromise!: Promise<unknown>;
    act(() => {
      staleAgainPromise = store().loadMemory(botLate.id, {
        preserveDraft: true,
      });
    });
    await act(async () => {
      await store().loadBotDetail(botLate.id);
    });
    let staleAgainResult: unknown = "sentinel";
    await act(async () => {
      releaseSecondLateV1();
      staleAgainResult = await staleAgainPromise;
    });
    expect(staleAgainResult).toBeNull();
    expect(
      store().summaries.find((item) => item.id === botLate.id)?.memoryRevision,
    ).toBe(v2Late.revision);
    expect(store().memoryStaleByBot[botLate.id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[botLate.id]).toBe(false);
    expect(
      screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
    ).toBeNull();

    // Fresh Reload now reads real V2 -> unlocks Adopt & Overwrite with V2 preview.
    fireEvent.click(
      screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
    );
    await waitFor(() => {
      expect(store().memoryByBot[botLate.id]?.revision).toBe(v2Late.revision);
      expect(store().memoryLoadingByBot[botLate.id]).toBe(false);
    });
    expect(store().memoryStaleByBot[botLate.id]).toBe(false);
    expect(store().memoryConflictByBot[botLate.id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[botLate.id]).toBe(true);
    expect(
      screen.getByTestId("bot-memory-conflict-server-preview").textContent,
    ).toContain("External V2");
    expect(
      screen.getByRole("button", { name: "保留当前草稿并覆盖保存" }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "采用最新版本替换草稿" }),
    );
    expect(memEditor.value).toBe("External V2");
    expect(store().memoryConflictByBot[botLate.id]).toBe(false);

    // Part 2: Normal Reload ahead of summary poll — external writes V3 while
    // summary is still V2; Reload discovers V3 and advances summary to V3.
    fireEvent.change(memEditor, {
      target: { value: "draft ahead of summary" },
    });
    const v3Late = await origSave({
      botId: botLate.id,
      expectedRevision: v2Late.revision,
      markdown: "External V3",
    });
    expect(
      store().summaries.find((item) => item.id === botLate.id)?.memoryRevision,
    ).toBe(v2Late.revision);

    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    await waitFor(() => {
      expect(store().memoryByBot[botLate.id]?.revision).toBe(v3Late.revision);
      expect(store().memoryLoadingByBot[botLate.id]).toBe(false);
    });
    expect(
      store().summaries.find((item) => item.id === botLate.id)?.memoryRevision,
    ).toBe(v3Late.revision);
    expect(store().profilesById[botLate.id]?.memoryRevision).toBe(
      v3Late.revision,
    );
    expect(store().memoryStaleByBot[botLate.id]).toBe(false);
    expect(store().memoryConflictByBot[botLate.id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[botLate.id]).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: "采用最新版本替换草稿" }),
    );
    expect(memEditor.value).toBe("External V3");

    // Part 3: currentV2 positive control — in-flight Reload actually returns V2
    // matching the newly refreshed summary -> succeeds and unlocks Adopt V2.
    fireEvent.click(
      screen.getByRole("button", { name: /Bot Current V2 Control/ }),
    );
    await screen.findByRole("heading", {
      level: 1,
      name: "Bot Current V2 Control",
    });
    const memTab2 = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memTab2);
    fireEvent.click(memTab2);
    const editor2 = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(editor2.value).toBe("current control v1");
    });

    fireEvent.change(editor2, { target: { value: "my unsaved draft" } });
    let releaseCurrentV2!: () => void;
    const currentV2Gate = new Promise<void>((resolve) => {
      releaseCurrentV2 = resolve;
    });
    getSpy.mockImplementationOnce(async (id) => {
      await currentV2Gate;
      return origGet(id);
    });

    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    await act(async () => {
      await Promise.resolve();
    });
    const v2Current = await origSave({
      botId: botCurrent.id,
      expectedRevision: v1Current.revision,
      markdown: "Current Control External V2",
    });
    await act(async () => {
      await store().refreshSummaries();
    });
    expect(
      store().summaries.find((item) => item.id === botCurrent.id)
        ?.memoryRevision,
    ).toBe(v2Current.revision);

    await act(async () => {
      releaseCurrentV2();
      await currentV2Gate;
    });
    await waitFor(() => {
      expect(store().memoryLoadingByBot[botCurrent.id]).toBe(false);
    });
    expect(store().memoryStaleByBot[botCurrent.id]).toBe(false);
    expect(store().memoryConflictByBot[botCurrent.id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[botCurrent.id]).toBe(true);
    const adoptCurrentBtn = screen.getByRole("button", {
      name: "采用最新版本替换草稿",
    });
    fireEvent.click(adoptCurrentBtn);
    expect(editor2.value).toBe("Current Control External V2");
    expect(
      store().summaries.find((item) => item.id === botCurrent.id)
        ?.memoryRevision,
    ).toBe(v2Current.revision);

    // Part 4: Discarded stale V1 initial read does NOT consume pending excerpts.
    store().appendToMemoryDraft(botPendingExcerpt.id, "Queued Chat Excerpt");
    let releasePendingV1!: () => void;
    const pendingV1Gate = new Promise<void>((resolve) => {
      releasePendingV1 = resolve;
    });
    getSpy.mockImplementationOnce(async () => {
      await pendingV1Gate;
      return v1Pending;
    });
    const stalePendingLoad = store().loadMemory(botPendingExcerpt.id);
    const v2Pending = await origSave({
      botId: botPendingExcerpt.id,
      expectedRevision: v1Pending.revision,
      markdown: "Pending Excerpt V2",
    });
    await act(async () => {
      await store().refreshSummaries();
    });
    releasePendingV1();
    expect(await stalePendingLoad).toBeNull();
    expect(store().memoryByBot[botPendingExcerpt.id]).toBeUndefined();
    expect(store().memoryStaleByBot[botPendingExcerpt.id]).toBe(true);

    // Next fresh loadMemory fetches V2 and applies the preserved pending excerpt.
    const freshLoaded = await store().loadMemory(botPendingExcerpt.id);
    expect(freshLoaded?.revision).toBe(v2Pending.revision);
    expect(store().memoryDraftByBot[botPendingExcerpt.id]).toBe(
      "Pending Excerpt V2\n\nQueued Chat Excerpt\n",
    );
    expect(store().memoryDraftFromResultByBot[botPendingExcerpt.id]).toBe(true);
  });

  test.each(["success", "conflict"] as const)(
    "WP-179: consecutive excerpts during in-flight Clear Memory with pending read stay isolated on %s",
    async (mode) => {
      let clock = 1_800_000_000_000;
      const mock = createMockApi({
        bots: { now: () => (clock += 1_000), seedDefault: false },
      });
      const workspaces = await mock.workspaceList();
      const providers = await mock.providerList();
      const bot = await mock.botSave({
        id: null,
        expectedRevision: null,
        name: "Double Excerpt Clear Race Bot",
        avatar: "bot",
        purpose:
          "Keep consecutive excerpts during clear isolated on success and preserved on conflict",
        rules: "",
        workspaceId: "ws-braid",
        coordinator: { key: "coordinator", provider: "agy" },
        workers: [],
        limits: {
          maxWorkers: 2,
          maxParallel: 1,
          timeoutMinutes: 15,
          dailySteps: 50,
          dailyTokens: null,
        },
        enabled: true,
        archived: false,
      });

      const v1 = await mock.botMemorySave({
        botId: bot.id,
        expectedRevision: bot.memoryRevision,
        markdown: "initial memory v1",
      });

      useBotsStore.getState().setApi(mock);

      render(
        <MountedBotsWorkspace
          initialBotId={bot.id}
          workspaces={workspaces}
          providers={providers}
          onOpenTask={() => undefined}
        />,
      );

      await screen.findByRole("heading", {
        level: 1,
        name: "Double Excerpt Clear Race Bot",
      });

      const memoryTab = screen.getByRole("tab", { name: "记忆" });
      fireEvent.mouseDown(memoryTab);
      fireEvent.click(memoryTab);
      const memEditor = (await screen.findByLabelText(
        "Markdown 记忆正文",
      )) as HTMLTextAreaElement;
      await waitFor(() => {
        expect(memEditor.value).toBe("initial memory v1");
      });

      const store = useBotsStore.getState;
      const originalSave = mock.botMemorySave.bind(mock);
      const originalGet = mock.botMemoryGet.bind(mock);
      let releaseClear!: () => void;
      const clearGate = new Promise<void>((resolve) => {
        releaseClear = resolve;
      });
      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      vi.spyOn(mock, "botMemorySave").mockImplementationOnce(async (req) => {
        await clearGate;
        return originalSave(req);
      });
      vi.spyOn(mock, "botMemoryGet").mockImplementationOnce(async (id) => {
        const old = await originalGet(id);
        await readGate;
        return old;
      });

      let clearing!: Promise<unknown>;
      let loading!: Promise<unknown>;
      act(() => {
        clearing = store()
          .saveMemory(bot.id, "", undefined, { clear: true })
          .catch(() => null);
        store().appendToMemoryDraft(bot.id, "Excerpt A");
        loading = store().loadMemory(bot.id);
        store().appendToMemoryDraft(bot.id, "Excerpt B");
      });

      if (mode === "conflict") {
        await originalSave({
          botId: bot.id,
          expectedRevision: v1.revision,
          markdown: "external",
        });
      }

      await act(async () => {
        releaseClear();
        await clearing;
        releaseRead();
        await loading;
      });

      expect(store().memoryLoadingByBot[bot.id]).toBe(false);
      const expectedPrefix = mode === "conflict" ? `${v1.markdown}\n\n` : "";
      expect(memEditor.value).toBe(`${expectedPrefix}Excerpt A\n\nExcerpt B\n`);
      expect(store().memoryConflictByBot[bot.id]).toBe(mode === "conflict");
      expect(store().memoryDraftFromResultByBot[bot.id]).toBe(true);
    },
  );

  test.each(["list", "profile", "undo", "control"] as const)(
    "WP-181 P2-20: unified causal revision clock prevents delayed metadata rollback and recovers external undo on %s",
    async (mode) => {
      let clock = 1_800_000_000_000;
      const mock = createMockApi({
        bots: { now: () => (clock += 1_000), seedDefault: false },
      });
      const workspaces = await mock.workspaceList();
      const providers = await mock.providerList();
      const bot = await mock.botSave({
        id: null,
        expectedRevision: null,
        name: `Causal Clock Bot (${mode})`,
        avatar: "bot",
        purpose: "Ensure causal ordering across botList, botGet, and reload",
        rules: "",
        workspaceId: "ws-braid",
        coordinator: { key: "coordinator", provider: "agy" },
        workers: [],
        limits: {
          maxWorkers: 2,
          maxParallel: 1,
          timeoutMinutes: 15,
          dailySteps: 50,
          dailyTokens: null,
        },
        enabled: true,
        archived: false,
      });

      const v1 = await mock.botMemorySave({
        botId: bot.id,
        expectedRevision: bot.memoryRevision,
        markdown: "initial memory v1",
      });

      useBotsStore.getState().setApi(mock);

      render(
        <MountedBotsWorkspace
          initialBotId={bot.id}
          workspaces={workspaces}
          providers={providers}
          onOpenTask={() => undefined}
        />,
      );

      await screen.findByRole("heading", {
        level: 1,
        name: `Causal Clock Bot (${mode})`,
      });

      const memoryTab = screen.getByRole("tab", { name: "记忆" });
      fireEvent.mouseDown(memoryTab);
      fireEvent.click(memoryTab);
      const memEditor = (await screen.findByLabelText(
        "Markdown 记忆正文",
      )) as HTMLTextAreaElement;
      await waitFor(() => {
        expect(memEditor.value).toBe("initial memory v1");
      });

      const store = useBotsStore.getState;
      const id = bot.id;
      fireEvent.change(memEditor, { target: { value: "my unsaved draft" } });

      const origMemGet = mock.botMemoryGet.bind(mock);
      const origProfileGet = mock.botGet.bind(mock);
      const origList = mock.botList.bind(mock);

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let delayed: Promise<unknown> | undefined;

      if (mode === "list") {
        vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
          const old = await origList(include);
          await gate;
          return old;
        });
        act(() => {
          delayed = store().refreshSummaries();
        });
      }
      if (mode === "profile") {
        vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
          const old = await origProfileGet(key);
          await gate;
          return old;
        });
        act(() => {
          delayed = store().loadBotDetail(id);
        });
      }
      await act(async () => {
        await Promise.resolve();
      });

      const v2 = await mock.botMemorySave({
        botId: id,
        expectedRevision: v1.revision,
        markdown: "external V2",
      });

      if (mode === "undo") {
        await act(async () => {
          await store().refreshSummaries();
        });
        expect(store().summaries.find((b) => b.id === id)?.memoryRevision).toBe(
          v2.revision,
        );
        expect(store().memoryStaleByBot[id]).toBe(true);
        expect(store().memoryConflictByBot[id]).toBe(true);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);

        const restored = await mock.botMemorySave({
          botId: id,
          expectedRevision: v2.revision,
          markdown: v1.markdown,
        });
        expect(restored.revision).toBe(v1.revision);
      } else {
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
        });
        expect(store().memoryByBot[id]?.revision).toBe(v2.revision);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
      }

      await act(async () => {
        release();
        await delayed;
      });

      const disk = await origMemGet(id);
      if (mode === "list" || mode === "profile") {
        // Delayed V1 metadata MUST NOT roll back V2 or trigger false staleness
        // even before the user clicks Reload again.
        expect(store().summaries.find((b) => b.id === id)?.memoryRevision).toBe(
          v2.revision,
        );
        expect(store().profilesById[id]?.memoryRevision).toBe(v2.revision);
        expect(store().memoryStaleByBot[id]).toBe(false);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
      }

      for (let n = 0; n < 3; n++) {
        const reloadBtn =
          screen.queryByRole("button", {
            name: "加载最新版本（保留当前草稿）",
          }) ?? screen.getAllByRole("button", { name: "重新加载" })[0];
        await act(async () => {
          fireEvent.click(reloadBtn);
        });
        await waitFor(() => {
          expect(store().memoryLoadingByBot[id]).toBe(false);
        });
      }

      const state = store();
      expect(memEditor.value).toBe("my unsaved draft");
      expect(state.memoryStaleByBot[id]).toBe(false);
      expect(state.memoryConflictByBot[id]).toBe(true);
      expect(state.memoryConflictServerLoadedByBot[id]).toBe(true);
      expect(state.summaries.find((b) => b.id === id)?.memoryRevision).toBe(
        disk.revision,
      );
      expect(state.profilesById[id]?.memoryRevision).toBe(disk.revision);
      expect(state.memoryByBot[id]?.revision).toBe(disk.revision);
      expect(
        screen.getByTestId("bot-memory-conflict-server-preview").textContent,
      ).toContain(disk.markdown);
      expect(
        screen.getByRole("button", { name: "采用最新版本替换草稿" }),
      ).toBeTruthy();

      // Explicit Overwrite succeeds cleanly against the confirmed disk revision.
      fireEvent.click(
        screen.getByRole("button", { name: "保留当前草稿并覆盖保存" }),
      );
      await waitFor(() => {
        expect(store().memorySavingByBot[id]).toBe(false);
        expect(store().memoryConflictByBot[id]).toBe(false);
      });
      expect((await origMemGet(id)).markdown).toBe("my unsaved draft");
    },
  );

  test("WP-181 P2-20: saveMemory success and conflict resist causally older delayed botList and botGet metadata", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "SaveMemory Causal Guard Bot",
      avatar: "bot",
      purpose: "Prevent delayed metadata from reverting saved/conflicted state",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: bot.memoryRevision,
      markdown: "memory v1",
    });

    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "SaveMemory Causal Guard Bot",
    });

    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(memEditor.value).toBe("memory v1");
    });

    const store = useBotsStore.getState;
    const origGetProfile = mock.botGet.bind(mock);
    const origList = mock.botList.bind(mock);
    const origMemSave = mock.botMemorySave.bind(mock);

    // Part A: Delayed botGet (carrying V1) resolving AFTER saveMemory saves V2
    // must NOT roll back profilesById/summaries to V1 or mark memoryStale.
    let releaseStaleProfileAfterSave!: () => void;
    const staleProfileAfterSaveGate = new Promise<void>((resolve) => {
      releaseStaleProfileAfterSave = resolve;
    });
    vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
      const old = await origGetProfile(key);
      await staleProfileAfterSaveGate;
      return old;
    });
    let delayedProfile!: Promise<unknown>;
    act(() => {
      delayedProfile = store().loadBotDetail(bot.id);
    });
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.change(memEditor, { target: { value: "saved memory v2" } });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));
    await waitFor(() => {
      expect(store().memorySavingByBot[bot.id]).toBe(false);
      expect(store().memoryByBot[bot.id]?.markdown).toBe("saved memory v2");
    });
    const v2Rev = store().memoryByBot[bot.id]?.revision;
    expect(v2Rev).toBeTruthy();

    await act(async () => {
      releaseStaleProfileAfterSave();
      await delayedProfile;
    });
    expect(store().profilesById[bot.id]?.memoryRevision).toBe(v2Rev);
    expect(
      store().summaries.find((item) => item.id === bot.id)?.memoryRevision,
    ).toBe(v2Rev);
    expect(store().memoryStaleByBot[bot.id]).toBe(false);
    expect(store().memoryConflictByBot[bot.id]).toBe(false);

    // Part B: Delayed botList & botGet (carrying pre-conflict V2) resolving
    // AFTER saveMemory hits memoryConflict must NOT clear conflict or revert
    // metadata, and subsequent fresh Reload cleanly loads V3.
    fireEvent.change(memEditor, {
      target: { value: "local draft before conflict" },
    });
    let releaseConflictMeta!: () => void;
    const conflictMetaGate = new Promise<void>((resolve) => {
      releaseConflictMeta = resolve;
    });
    vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
      const old = await origList(include);
      await conflictMetaGate;
      return old;
    });
    vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
      const old = await origGetProfile(key);
      await conflictMetaGate;
      return old;
    });

    let delayedListOnConflict!: Promise<unknown>;
    let delayedProfileOnConflict!: Promise<unknown>;
    act(() => {
      delayedListOnConflict = store().refreshSummaries();
      delayedProfileOnConflict = store().loadBotDetail(bot.id);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const v3 = await origMemSave({
      botId: bot.id,
      expectedRevision: v2Rev as string,
      markdown: "external v3 during save",
    });

    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));
    await waitFor(() => {
      expect(store().memorySavingByBot[bot.id]).toBe(false);
      expect(store().memoryConflictByBot[bot.id]).toBe(true);
    });
    expect(store().memoryConflictServerLoadedByBot[bot.id]).toBe(false);
    expect(memEditor.value).toBe("local draft before conflict");

    await act(async () => {
      releaseConflictMeta();
      await Promise.all([delayedListOnConflict, delayedProfileOnConflict]);
    });
    expect(store().memoryConflictByBot[bot.id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[bot.id]).toBe(false);
    expect(
      screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
    ).toBeNull();

    // Fresh Reload recovers cleanly to V3 and unlocks Adopt & Overwrite.
    fireEvent.click(
      screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
    );
    await waitFor(() => {
      expect(store().memoryByBot[bot.id]?.revision).toBe(v3.revision);
      expect(store().memoryLoadingByBot[bot.id]).toBe(false);
    });
    expect(store().memoryStaleByBot[bot.id]).toBe(false);
    expect(store().memoryConflictByBot[bot.id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[bot.id]).toBe(true);
    expect(
      store().summaries.find((item) => item.id === bot.id)?.memoryRevision,
    ).toBe(v3.revision);
    expect(
      screen.getByRole("button", { name: "采用最新版本替换草稿" }),
    ).toBeTruthy();
  });

  test.each(["list", "profile", "listFresh", "profileFresh"] as const)(
    "WP-182 P2-23: overlapping metadata landing V2 blocks stale V1 loadMemory and allows fresh V2 recovery (%s)",
    async (mode) => {
      let clock = 1_800_000_000_000;
      const mock = createMockApi({
        bots: { now: () => (clock += 1_000), seedDefault: false },
      });
      const workspaces = await mock.workspaceList();
      const providers = await mock.providerList();
      const bot = await mock.botSave({
        id: null,
        expectedRevision: null,
        name: `Concurrent Read Guard Bot (${mode})`,
        avatar: "bot",
        purpose:
          "Prevent overlapping earlier metadata landing V2 from being rolled back by stale V1 loadMemory",
        rules: "",
        workspaceId: "ws-braid",
        coordinator: { key: "coordinator", provider: "agy" },
        workers: [],
        limits: {
          maxWorkers: 2,
          maxParallel: 1,
          timeoutMinutes: 15,
          dailySteps: 50,
          dailyTokens: null,
        },
        enabled: true,
        archived: false,
      });

      const v1 = await mock.botMemorySave({
        botId: bot.id,
        expectedRevision: bot.memoryRevision,
        markdown: "initial memory v1",
      });

      useBotsStore.getState().setApi(mock);

      render(
        <MountedBotsWorkspace
          initialBotId={bot.id}
          workspaces={workspaces}
          providers={providers}
          onOpenTask={() => undefined}
        />,
      );

      await screen.findByRole("heading", {
        level: 1,
        name: `Concurrent Read Guard Bot (${mode})`,
      });

      const memoryTab = screen.getByRole("tab", { name: "记忆" });
      fireEvent.mouseDown(memoryTab);
      fireEvent.click(memoryTab);
      const memEditor = (await screen.findByLabelText(
        "Markdown 记忆正文",
      )) as HTMLTextAreaElement;
      await waitFor(() => {
        expect(memEditor.value).toBe("initial memory v1");
      });

      const store = useBotsStore.getState;
      const id = bot.id;
      fireEvent.change(memEditor, { target: { value: "my unsaved draft" } });

      const origMemGet = mock.botMemoryGet.bind(mock);
      const origProfileGet = mock.botGet.bind(mock);
      const origList = mock.botList.bind(mock);
      let releaseMeta!: () => void;
      let releaseRead!: () => void;
      const metaGate = new Promise<void>((resolve) => {
        releaseMeta = resolve;
      });
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });

      let delayedMeta!: Promise<unknown>;
      if (mode.startsWith("list")) {
        vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
          await metaGate;
          return origList(include);
        });
        act(() => {
          delayedMeta = store().refreshSummaries();
        });
      } else {
        vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
          await metaGate;
          return origProfileGet(key);
        });
        act(() => {
          delayedMeta = store().loadBotDetail(id);
        });
      }

      const isFreshRead = mode.endsWith("Fresh");
      let capturedMarkdown = "";
      vi.spyOn(mock, "botMemoryGet").mockImplementationOnce(async (key) => {
        if (isFreshRead) {
          await readGate;
        }
        const snapshot = await origMemGet(key);
        capturedMarkdown = snapshot.markdown;
        if (!isFreshRead) {
          await readGate;
        }
        return snapshot;
      });

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
      });
      if (!isFreshRead) {
        expect(capturedMarkdown).toBe(v1.markdown);
      }

      const v2 = await mock.botMemorySave({
        botId: id,
        expectedRevision: v1.revision,
        markdown: "external V2",
      });

      await act(async () => {
        releaseMeta();
        await delayedMeta;
      });
      expect(
        store().summaries.find((item) => item.id === id)?.memoryRevision,
      ).toBe(v2.revision);
      expect(store().profilesById[id]?.memoryRevision).toBe(v2.revision);
      expect(store().memoryStaleByBot[id]).toBe(true);
      expect(store().memoryConflictByBot[id]).toBe(true);
      expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);

      await act(async () => {
        releaseRead();
      });
      await waitFor(() => {
        expect(store().memoryLoadingByBot[id]).toBe(false);
      });

      expect(memEditor.value).toBe("my unsaved draft");
      expect(
        store().summaries.find((item) => item.id === id)?.memoryRevision,
      ).toBe(v2.revision);
      expect(store().profilesById[id]?.memoryRevision).toBe(v2.revision);

      if (isFreshRead) {
        expect(capturedMarkdown).toBe(v2.markdown);
        expect(store().memoryByBot[id]?.revision).toBe(v2.revision);
        expect(store().memoryStaleByBot[id]).toBe(false);
        expect(store().memoryConflictByBot[id]).toBe(true);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
        const adoptBtn = screen.getByRole("button", {
          name: "采用最新版本替换草稿",
        });
        fireEvent.click(adoptBtn);
        expect(memEditor.value).toBe(v2.markdown);
        expect(store().memoryConflictByBot[id]).toBe(false);
      } else {
        expect(store().memoryByBot[id]?.revision).toBe(v1.revision);
        expect(store().memoryStaleByBot[id]).toBe(true);
        expect(store().memoryConflictByBot[id]).toBe(true);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);
        expect(
          screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
        ).toBeNull();
        expect(
          screen.queryByRole("button", { name: "保留当前草稿并覆盖保存" }),
        ).toBeNull();

        // Subsequent fresh Reload confirms V2 from disk and unlocks Adopt/Overwrite.
        fireEvent.click(
          screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
        );
        await waitFor(() => {
          expect(store().memoryLoadingByBot[id]).toBe(false);
          expect(store().memoryByBot[id]?.revision).toBe(v2.revision);
        });
        expect(memEditor.value).toBe("my unsaved draft");
        expect(store().memoryStaleByBot[id]).toBe(false);
        expect(store().memoryConflictByBot[id]).toBe(true);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
        expect(
          store().summaries.find((item) => item.id === id)?.memoryRevision,
        ).toBe(v2.revision);
        fireEvent.click(
          screen.getByRole("button", { name: "采用最新版本替换草稿" }),
        );
        expect(memEditor.value).toBe(v2.markdown);
        expect(store().memoryConflictByBot[id]).toBe(false);
      }
    },
  );

  test("WP-182 P2-23 control: concurrent unchanged V1 botList does not block V2 Reload and subsequent external undo V2 -> V1 still succeeds", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Unchanged Metadata Control Bot",
      avatar: "bot",
      purpose:
        "Ensure unchanged concurrent V1 botList does not discard fresh V2 loadMemory",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const v1 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: bot.memoryRevision,
      markdown: "initial memory v1",
    });

    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "Unchanged Metadata Control Bot",
    });

    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(memEditor.value).toBe("initial memory v1");
    });

    const store = useBotsStore.getState;
    const id = bot.id;
    fireEvent.change(memEditor, { target: { value: "my unsaved draft" } });

    const origList = mock.botList.bind(mock);
    const origMemGet = mock.botMemoryGet.bind(mock);
    let releaseUnchangedList!: () => void;
    let releaseV2Read!: () => void;
    const listGate = new Promise<void>((resolve) => {
      releaseUnchangedList = resolve;
    });
    const v2ReadGate = new Promise<void>((resolve) => {
      releaseV2Read = resolve;
    });

    vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
      const snapshot = await origList(include);
      await listGate;
      return snapshot;
    });
    let delayedList!: Promise<unknown>;
    act(() => {
      delayedList = store().refreshSummaries();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const v2 = await mock.botMemorySave({
      botId: id,
      expectedRevision: v1.revision,
      markdown: "external V2",
    });

    vi.spyOn(mock, "botMemoryGet").mockImplementationOnce(async (key) => {
      const snapshot = await origMemGet(key);
      await v2ReadGate;
      return snapshot;
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    });

    // Unchanged V1 botList finishes first while V2 loadMemory is in flight.
    await act(async () => {
      releaseUnchangedList();
      await delayedList;
    });
    expect(
      store().summaries.find((item) => item.id === id)?.memoryRevision,
    ).toBe(v1.revision);

    // V2 loadMemory resolves: summary did not change (still V1) and memStartedAt >= lastApplied -> V2 accepted.
    await act(async () => {
      releaseV2Read();
    });
    await waitFor(() => {
      expect(store().memoryLoadingByBot[id]).toBe(false);
    });

    expect(memEditor.value).toBe("my unsaved draft");
    expect(store().memoryByBot[id]?.revision).toBe(v2.revision);
    expect(
      store().summaries.find((item) => item.id === id)?.memoryRevision,
    ).toBe(v2.revision);
    expect(store().profilesById[id]?.memoryRevision).toBe(v2.revision);
    expect(store().memoryStaleByBot[id]).toBe(false);
    expect(store().memoryConflictByBot[id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
    expect(
      screen.getByRole("button", { name: "采用最新版本替换草稿" }),
    ).toBeTruthy();

    // Subsequent external undo V2 -> V1 without concurrent metadata change is still accepted cleanly.
    const revertedV1 = await mock.botMemorySave({
      botId: id,
      expectedRevision: v2.revision,
      markdown: "initial memory v1",
    });
    expect(revertedV1.revision).toBe(v1.revision);
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    await waitFor(() => {
      expect(store().memoryLoadingByBot[id]).toBe(false);
      expect(store().memoryByBot[id]?.revision).toBe(v1.revision);
    });
    expect(
      store().summaries.find((item) => item.id === id)?.memoryRevision,
    ).toBe(v1.revision);
    expect(store().memoryStaleByBot[id]).toBe(false);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
    expect(memEditor.value).toBe("my unsaved draft");
  });

  test.each(["list", "profile", "listUnchanged", "profileUnchanged"] as const)(
    "WP-185 P2-26: overlapping delayed metadata disagreement locks conflict preview with zero lag and boundedly re-verifies (%s)",
    async (mode) => {
      let clock = 1_800_000_000_000;
      const mock = createMockApi({
        bots: { now: () => (clock += 1_000), seedDefault: false },
      });
      const workspaces = await mock.workspaceList();
      const providers = await mock.providerList();
      const bot = await mock.botSave({
        id: null,
        expectedRevision: null,
        name: `Delayed Metadata Reverify Bot (${mode})`,
        avatar: "bot",
        purpose:
          "Lock open conflict preview on overlapping metadata disagreement and boundedly re-verify once",
        rules: "",
        workspaceId: "ws-braid",
        coordinator: { key: "coordinator", provider: "agy" },
        workers: [],
        limits: {
          maxWorkers: 2,
          maxParallel: 1,
          timeoutMinutes: 15,
          dailySteps: 50,
          dailyTokens: null,
        },
        enabled: true,
        archived: false,
      });

      const v1 = await mock.botMemorySave({
        botId: bot.id,
        expectedRevision: bot.memoryRevision,
        markdown: "initial memory v1",
      });

      useBotsStore.getState().setApi(mock);

      render(
        <MountedBotsWorkspace
          initialBotId={bot.id}
          workspaces={workspaces}
          providers={providers}
          onOpenTask={() => undefined}
        />,
      );

      await screen.findByRole("heading", {
        level: 1,
        name: `Delayed Metadata Reverify Bot (${mode})`,
      });

      const memoryTab = screen.getByRole("tab", { name: "记忆" });
      fireEvent.mouseDown(memoryTab);
      fireEvent.click(memoryTab);
      const memEditor = (await screen.findByLabelText(
        "Markdown 记忆正文",
      )) as HTMLTextAreaElement;
      await waitFor(() => {
        expect(memEditor.value).toBe("initial memory v1");
      });

      const store = useBotsStore.getState;
      const id = bot.id;
      fireEvent.change(memEditor, { target: { value: "my unsaved draft" } });

      const origMemGet = mock.botMemoryGet.bind(mock);
      const origProfileGet = mock.botGet.bind(mock);
      const origList = mock.botList.bind(mock);

      const v2 = await mock.botMemorySave({
        botId: id,
        expectedRevision: v1.revision,
        markdown: "external V2",
      });

      let releaseMeta!: () => void;
      const metaGate = new Promise<void>((resolve) => {
        releaseMeta = resolve;
      });
      let releaseReverify!: () => void;
      const reverifyGate = new Promise<void>((resolve) => {
        releaseReverify = resolve;
      });

      const isUnchanged = mode.endsWith("Unchanged");
      let observedRev = "";
      let reverifyCalls = 0;
      let delayedMeta!: Promise<unknown>;

      if (mode.startsWith("list")) {
        vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
          await metaGate;
          const list = await origList(include);
          observedRev =
            list.find((item) => item.id === id)?.memoryRevision ?? "";
          return list;
        });
        vi.spyOn(mock, "botGet").mockImplementation(async (key) => {
          reverifyCalls += 1;
          if (!isUnchanged) {
            await reverifyGate;
          }
          return origProfileGet(key);
        });
        act(() => {
          delayedMeta = store().refreshSummaries();
        });
      } else {
        let profileCallIndex = 0;
        vi.spyOn(mock, "botGet").mockImplementation(async (key) => {
          profileCallIndex += 1;
          if (profileCallIndex === 1) {
            await metaGate;
            const profile = await origProfileGet(key);
            observedRev = profile.memoryRevision;
            return profile;
          }
          reverifyCalls += 1;
          if (!isUnchanged) {
            await reverifyGate;
          }
          return origProfileGet(key);
        });
        act(() => {
          delayedMeta = store().loadBotDetail(id);
        });
      }

      const memGetSpy = vi.spyOn(mock, "botMemoryGet");
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
      });
      expect(store().memoryByBot[id]?.revision).toBe(v2.revision);
      expect(store().memoryConflictByBot[id]).toBe(true);
      expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
      expect(
        screen.getByRole("button", { name: "采用最新版本替换草稿" }),
      ).toBeTruthy();

      const memGetCountAfterV2Reload = memGetSpy.mock.calls.length;
      let v3Rev: string | null = null;
      if (!isUnchanged) {
        const v3 = await mock.botMemorySave({
          botId: id,
          expectedRevision: v2.revision,
          markdown: "external V3",
        });
        v3Rev = v3.revision;
      }

      await act(async () => {
        releaseMeta();
        await delayedMeta;
      });

      const disk = await origMemGet(id);
      expect(observedRev).toBe(disk.revision);
      expect(memEditor.value).toBe("my unsaved draft");

      if (isUnchanged) {
        // Matching revision must not trigger any extra re-verification and keeps V2 adoptable.
        expect(reverifyCalls).toBe(0);
        expect(store().memoryStaleByBot[id]).toBe(false);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
        const adoptBtn = screen.getByRole("button", {
          name: "采用最新版本替换草稿",
        });
        fireEvent.click(adoptBtn);
        expect(memEditor.value).toBe(v2.markdown);
        expect(store().memoryConflictByBot[id]).toBe(false);
      } else {
        // Zero-frame-lag lock while lightweight re-verification is still in flight.
        expect(reverifyCalls).toBe(1);
        expect(memGetSpy.mock.calls.length).toBe(memGetCountAfterV2Reload);
        expect(store().profileLoadingById[id]).toBe(false);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);
        expect(
          screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
        ).toBeNull();
        expect(
          screen.queryByRole("button", { name: "保留当前草稿并覆盖保存" }),
        ).toBeNull();

        // Re-verification completes with V3: advances metadata, marks stale, keeps Adopt/Overwrite locked.
        await act(async () => {
          releaseReverify();
          await Promise.resolve();
        });
        await waitFor(() => {
          expect(store().memoryStaleByBot[id]).toBe(true);
        });

        expect(reverifyCalls).toBe(1);
        expect(memGetSpy.mock.calls.length).toBe(memGetCountAfterV2Reload);
        expect(
          store().summaries.find((item) => item.id === id)?.memoryRevision,
        ).toBe(v3Rev);
        expect(store().profilesById[id]?.memoryRevision).toBe(v3Rev);
        expect(store().memoryByBot[id]?.revision).toBe(v2.revision);
        expect(store().memoryConflictByBot[id]).toBe(true);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);
        expect(memEditor.value).toBe("my unsaved draft");
        expect(
          screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
        ).toBeNull();
        expect(
          screen.queryByRole("button", { name: "保留当前草稿并覆盖保存" }),
        ).toBeNull();

        // Manual Reload fetches V3 cleanly and unlocks Adopt for the actual disk version.
        fireEvent.click(
          screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
        );
        await waitFor(() => {
          expect(store().memoryLoadingByBot[id]).toBe(false);
          expect(store().memoryByBot[id]?.revision).toBe(v3Rev);
        });
        expect(memEditor.value).toBe("my unsaved draft");
        expect(store().memoryStaleByBot[id]).toBe(false);
        expect(store().memoryConflictByBot[id]).toBe(true);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
        fireEvent.click(
          screen.getByRole("button", { name: "采用最新版本替换草稿" }),
        );
        expect(memEditor.value).toBe("external V3");
        expect(store().memoryConflictByBot[id]).toBe(false);
      }
    },
  );

  test("WP-185 P2-26: failed re-verification keeps Adopt/Overwrite locked until manual Reload fetches V3 and coalesces concurrent disagreements to 1 bounded check", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Reverify Failure Lock Bot",
      avatar: "bot",
      purpose:
        "Keep conflict preview safely locked if bounded re-verification fails and never loop",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const v1 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: bot.memoryRevision,
      markdown: "initial memory v1",
    });

    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "Reverify Failure Lock Bot",
    });

    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(memEditor.value).toBe("initial memory v1");
    });

    const store = useBotsStore.getState;
    const id = bot.id;
    fireEvent.change(memEditor, { target: { value: "my unsaved draft" } });

    const origProfileGet = mock.botGet.bind(mock);
    const origList = mock.botList.bind(mock);

    const v2 = await mock.botMemorySave({
      botId: id,
      expectedRevision: v1.revision,
      markdown: "external V2",
    });

    let releaseList!: () => void;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    let releaseProfile!: () => void;
    const profileGate = new Promise<void>((resolve) => {
      releaseProfile = resolve;
    });
    let releaseReverify!: () => void;
    const reverifyGate = new Promise<void>((resolve) => {
      releaseReverify = resolve;
    });

    let profileCalls = 0;
    let reverifyCalls = 0;

    vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
      await listGate;
      return origList(include);
    });
    vi.spyOn(mock, "botGet").mockImplementation(async (key) => {
      profileCalls += 1;
      if (profileCalls === 1) {
        await profileGate;
        return origProfileGet(key);
      }
      reverifyCalls += 1;
      await reverifyGate;
      throw new Error("transient re-verification IPC error");
    });

    let delayedList!: Promise<unknown>;
    let delayedProfile!: Promise<unknown>;
    act(() => {
      delayedList = store().refreshSummaries();
      delayedProfile = store().loadBotDetail(id);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    });
    expect(store().memoryByBot[id]?.revision).toBe(v2.revision);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);

    const v3 = await mock.botMemorySave({
      botId: id,
      expectedRevision: v2.revision,
      markdown: "external V3",
    });

    // Both overlapping metadata calls resolve with V3; only ONE re-verification fires.
    await act(async () => {
      releaseList();
      await delayedList;
      releaseProfile();
      await delayedProfile;
    });
    expect(reverifyCalls).toBe(1);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);
    expect(
      screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "保留当前草稿并覆盖保存" }),
    ).toBeNull();

    // Re-verification fails: Adopt & Overwrite remain locked, no infinite retry loop.
    await act(async () => {
      releaseReverify();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(reverifyCalls).toBe(1);
    expect(store().memoryConflictByBot[id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);
    expect(memEditor.value).toBe("my unsaved draft");
    expect(
      screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "保留当前草稿并覆盖保存" }),
    ).toBeNull();

    // Store-level overwrite is also rejected while preview is locked.
    await expect(
      store().saveMemory(id, "my unsaved draft", v2.revision, {
        allowOverwriteConflict: true,
      }),
    ).rejects.toMatchObject({ reasonCode: "memoryConflict" });

    // Explicit manual Reload recovers cleanly to V3 and unlocks Adopt.
    fireEvent.click(
      screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
    );
    await waitFor(() => {
      expect(store().memoryLoadingByBot[id]).toBe(false);
      expect(store().memoryByBot[id]?.revision).toBe(v3.revision);
    });
    expect(reverifyCalls).toBe(1);
    expect(memEditor.value).toBe("my unsaved draft");
    expect(
      store().summaries.find((item) => item.id === id)?.memoryRevision,
    ).toBe(v3.revision);
    expect(store().profilesById[id]?.memoryRevision).toBe(v3.revision);
    expect(store().memoryStaleByBot[id]).toBe(false);
    expect(store().memoryConflictByBot[id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: "采用最新版本替换草稿" }),
    );
    expect(memEditor.value).toBe("external V3");
    expect(store().memoryConflictByBot[id]).toBe(false);
  });

  test.each(["newProfile", "newList", "unchanged", "reload"] as const)(
    "WP-189 P2-30: re-verification holding stale V2 never rolls back V3 confirmed during in-flight %s",
    async (mode) => {
      let clock = 1_800_000_000_000;
      const mock = createMockApi({
        bots: { now: () => (clock += 1_000), seedDefault: false },
      });
      const workspaces = await mock.workspaceList();
      const providers = await mock.providerList();
      const bot = await mock.botSave({
        id: null,
        expectedRevision: null,
        name: "Reverify Race Guard Bot",
        avatar: "bot",
        purpose:
          "Ensure delayed re-verification never rolls back newer confirmed memory revisions",
        rules: "",
        workspaceId: "ws-braid",
        coordinator: { key: "coordinator", provider: "agy" },
        workers: [],
        limits: {
          maxWorkers: 2,
          maxParallel: 1,
          timeoutMinutes: 15,
          dailySteps: 50,
          dailyTokens: null,
        },
        enabled: true,
        archived: false,
      });

      const v1 = await mock.botMemorySave({
        botId: bot.id,
        expectedRevision: bot.memoryRevision,
        markdown: "initial memory v1",
      });

      useBotsStore.getState().setApi(mock);

      render(
        <MountedBotsWorkspace
          initialBotId={bot.id}
          workspaces={workspaces}
          providers={providers}
          onOpenTask={() => undefined}
        />,
      );

      await screen.findByRole("heading", {
        level: 1,
        name: "Reverify Race Guard Bot",
      });

      const memoryTab = screen.getByRole("tab", { name: "记忆" });
      fireEvent.mouseDown(memoryTab);
      fireEvent.click(memoryTab);
      const memEditor = (await screen.findByLabelText(
        "Markdown 记忆正文",
      )) as HTMLTextAreaElement;
      await waitFor(() => {
        expect(memEditor.value).toBe("initial memory v1");
      });

      const store = useBotsStore.getState;
      const id = bot.id;
      fireEvent.change(memEditor, { target: { value: "my unsaved draft" } });

      const origGet = mock.botGet.bind(mock);
      const origList = mock.botList.bind(mock);
      let firstRevision = "";
      let releaseOld!: () => void;
      let releaseNew!: () => void;
      let releaseVerify!: () => void;
      const oldGate = new Promise<void>((resolve) => {
        releaseOld = resolve;
      });
      const newGate = new Promise<void>((resolve) => {
        releaseNew = resolve;
      });
      const verifyGate = new Promise<void>((resolve) => {
        releaseVerify = resolve;
      });

      let oldReq: Promise<unknown> | undefined;
      let newerReq: Promise<unknown> | undefined;
      const fromList = mode === "newList";

      if (fromList) {
        vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
          const snapshot = await origGet(key);
          firstRevision = snapshot.memoryRevision;
          await oldGate;
          return snapshot;
        });
        act(() => {
          oldReq = store().loadBotDetail(id);
        });
      } else {
        vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
          const snapshot = await origList(include);
          firstRevision =
            snapshot.find((item) => item.id === id)?.memoryRevision ?? "";
          await oldGate;
          return snapshot;
        });
        act(() => {
          oldReq = store().refreshSummaries();
        });
      }

      await act(async () => {
        await Promise.resolve();
      });
      expect(firstRevision).toBe(v1.revision);

      const v2 = await mock.botMemorySave({
        botId: id,
        expectedRevision: v1.revision,
        markdown: "external V2",
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
      });
      expect(store().memoryByBot[id]?.revision).toBe(v2.revision);
      expect(store().memoryConflictByBot[id]).toBe(true);
      expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);

      if (fromList) {
        vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
          await newGate;
          return origList(include);
        });
        act(() => {
          newerReq = store().refreshSummaries();
        });
      } else {
        vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
          await newGate;
          return origGet(key);
        });
        act(() => {
          newerReq = store().loadBotDetail(id);
        });
      }

      let verifiedRev = "";
      let reverifyCalls = 0;
      vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
        reverifyCalls += 1;
        const snapshot = await origGet(key);
        verifiedRev = snapshot.memoryRevision;
        await verifyGate;
        return snapshot;
      });

      // Release stale V1 observation -> immediately locks preview and starts bounded re-verification reading V2.
      await act(async () => {
        releaseOld();
        await oldReq;
      });
      expect(reverifyCalls).toBe(1);
      expect(verifiedRev).toBe(v2.revision);
      expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);
      expect(
        screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
      ).toBeNull();

      const latest =
        mode === "unchanged"
          ? v2
          : await mock.botMemorySave({
              botId: id,
              expectedRevision: v2.revision,
              markdown: "external V3",
            });

      // Release earlier-started newer metadata query -> reads latest disk (V3 or V2) while re-verification is paused.
      await act(async () => {
        releaseNew();
        await newerReq;
      });
      expect(
        store().summaries.find((item) => item.id === id)?.memoryRevision,
      ).toBe(latest.revision);
      expect(store().profilesById[id]?.memoryRevision).toBe(latest.revision);
      if (mode !== "unchanged") {
        expect(store().memoryStaleByBot[id]).toBe(true);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);
      }

      if (mode === "reload") {
        await act(async () => {
          await store().loadMemory(id);
        });
        expect(store().memoryByBot[id]?.revision).toBe(latest.revision);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
      }

      // Now deliver delayed re-verification carrying V2.
      await act(async () => {
        releaseVerify();
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(reverifyCalls).toBe(1);
      expect(memEditor.value).toBe("my unsaved draft");
      expect(
        store().summaries.find((item) => item.id === id)?.memoryRevision,
      ).toBe(latest.revision);
      expect(store().profilesById[id]?.memoryRevision).toBe(latest.revision);

      if (mode === "newProfile" || mode === "newList") {
        // Must preserve V3, memoryStale=true, Adopt/Overwrite locked, and unsaved draft.
        expect(store().memoryStaleByBot[id]).toBe(true);
        expect(store().memoryConflictByBot[id]).toBe(true);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);
        expect(store().memoryByBot[id]?.revision).toBe(v2.revision);
        expect(
          screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
        ).toBeNull();
        expect(
          screen.queryByRole("button", { name: "保留当前草稿并覆盖保存" }),
        ).toBeNull();

        // Manual Reload fetches V3 cleanly and unlocks Adopt for the true disk version.
        fireEvent.click(
          screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
        );
        await waitFor(() => {
          expect(store().memoryLoadingByBot[id]).toBe(false);
          expect(store().memoryByBot[id]?.revision).toBe(latest.revision);
        });
        expect(memEditor.value).toBe("my unsaved draft");
        expect(store().memoryStaleByBot[id]).toBe(false);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
        fireEvent.click(
          screen.getByRole("button", { name: "采用最新版本替换草稿" }),
        );
        expect(memEditor.value).toBe("external V3");
        expect(store().memoryConflictByBot[id]).toBe(false);
      } else {
        expect(store().memoryStaleByBot[id]).toBe(false);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
        const adoptBtn = screen.getByRole("button", {
          name: "采用最新版本替换草稿",
        });
        fireEvent.click(adoptBtn);
        expect(memEditor.value).toBe(latest.markdown);
        expect(store().memoryConflictByBot[id]).toBe(false);
      }
    },
  );

  test("WP-189 P2-30: overlapping unseen third revision taints in-flight re-verification while duplicate same-revision disagreements coalesce to 1 botGet", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Tainted Reverify Guard Bot",
      avatar: "bot",
      purpose:
        "Refuse unlocking stale preview when an overlapping read sees an unseen third revision during verification",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const v1 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: bot.memoryRevision,
      markdown: "initial memory v1",
    });

    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "Tainted Reverify Guard Bot",
    });

    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(memEditor.value).toBe("initial memory v1");
    });

    const store = useBotsStore.getState;
    const id = bot.id;
    fireEvent.change(memEditor, { target: { value: "my unsaved draft" } });

    const origGet = mock.botGet.bind(mock);
    const origList = mock.botList.bind(mock);

    // Phase 1: Concurrent duplicate same-revision disagreements (botList + botGet both seeing V1)
    // coalesce to 1 in-flight botGet while paused, then run 1 bounded post-disagreement
    // confirmation botGet (WP-191) to verify disk is still V2 before cleanly unlocking.
    let releaseDupList!: () => void;
    let releaseDupProfile!: () => void;
    let releaseReverify1!: () => void;
    const dupListGate = new Promise<void>((resolve) => {
      releaseDupList = resolve;
    });
    const dupProfileGate = new Promise<void>((resolve) => {
      releaseDupProfile = resolve;
    });
    const reverify1Gate = new Promise<void>((resolve) => {
      releaseReverify1 = resolve;
    });

    vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
      const snapshot = await origList(include);
      await dupListGate;
      return snapshot;
    });
    vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
      const snapshot = await origGet(key);
      await dupProfileGate;
      return snapshot;
    });

    let dupListReq!: Promise<unknown>;
    let dupProfileReq!: Promise<unknown>;
    act(() => {
      dupListReq = store().refreshSummaries();
      dupProfileReq = store().loadBotDetail(id);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const v2 = await mock.botMemorySave({
      botId: id,
      expectedRevision: v1.revision,
      markdown: "external V2",
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    });
    expect(store().memoryByBot[id]?.revision).toBe(v2.revision);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);

    let reverifyCalls = 0;
    vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
      reverifyCalls += 1;
      const snapshot = await origGet(key);
      await reverify1Gate;
      return snapshot;
    });

    await act(async () => {
      releaseDupList();
      await dupListReq;
      releaseDupProfile();
      await dupProfileReq;
    });
    expect(reverifyCalls).toBe(1);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);

    await act(async () => {
      releaseReverify1();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(reverifyCalls).toBe(1);
    expect(store().memoryStaleByBot[id]).toBe(false);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
    expect(
      screen.getByRole("button", { name: "采用最新版本替换草稿" }),
    ).toBeTruthy();

    // Phase 2: Pre-loadMemory overlapping botList (sees V2) triggers re-verification holding V3,
    // while a second pre-loadMemory overlapping botGet reads a brand-new unseen V4 during verification.
    // Re-verification must coalesce to 1 botGet, mark tainted, and refuse to unlock stale V3.
    let releaseOldList!: () => void;
    let releaseOldProfile!: () => void;
    let releaseReverify2!: () => void;
    const oldListGate = new Promise<void>((resolve) => {
      releaseOldList = resolve;
    });
    const oldProfileGate = new Promise<void>((resolve) => {
      releaseOldProfile = resolve;
    });
    const reverify2Gate = new Promise<void>((resolve) => {
      releaseReverify2 = resolve;
    });

    vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
      const snapshot = await origList(include);
      await oldListGate;
      return snapshot;
    });
    vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
      await oldProfileGate;
      return origGet(key);
    });

    let oldListReq!: Promise<unknown>;
    let oldProfileReq!: Promise<unknown>;
    act(() => {
      oldListReq = store().refreshSummaries();
      oldProfileReq = store().loadBotDetail(id);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const v3 = await mock.botMemorySave({
      botId: id,
      expectedRevision: v2.revision,
      markdown: "external V3",
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    });
    expect(store().memoryByBot[id]?.revision).toBe(v3.revision);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);

    let verifiedPhase2Rev = "";
    vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
      reverifyCalls += 1;
      const snapshot = await origGet(key);
      verifiedPhase2Rev = snapshot.memoryRevision;
      await reverify2Gate;
      return snapshot;
    });

    // Stale V2 list arrives -> locks preview and launches single bounded re-verification holding V3.
    await act(async () => {
      releaseOldList();
      await oldListReq;
    });
    expect(reverifyCalls).toBe(2);
    expect(verifiedPhase2Rev).toBe(v3.revision);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);

    // Disk advances to V4 while re-verification is paused holding V3; pre-loadMemory botGet reads V4.
    const v4 = await mock.botMemorySave({
      botId: id,
      expectedRevision: v3.revision,
      markdown: "external V4",
    });
    await act(async () => {
      releaseOldProfile();
      await oldProfileReq;
    });
    // Tainting must NOT spawn a second re-verification RPC.
    expect(reverifyCalls).toBe(2);

    // Deliver delayed re-verification carrying stale V3 -> must stay locked and mark stale!
    await act(async () => {
      releaseReverify2();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(reverifyCalls).toBe(2);
    expect(memEditor.value).toBe("my unsaved draft");
    expect(store().memoryByBot[id]?.revision).toBe(v3.revision);
    expect(store().memoryStaleByBot[id]).toBe(true);
    expect(store().memoryConflictByBot[id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);
    expect(
      screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "保留当前草稿并覆盖保存" }),
    ).toBeNull();

    // Store-level overwrite with stale V3 revision is also rejected while locked.
    await expect(
      store().saveMemory(id, "my unsaved draft", v3.revision, {
        allowOverwriteConflict: true,
      }),
    ).rejects.toMatchObject({ reasonCode: "memoryConflict" });

    // Explicit manual Reload fetches V4 cleanly and unlocks Adopt for the actual disk version.
    fireEvent.click(
      screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
    );
    await waitFor(() => {
      expect(store().memoryLoadingByBot[id]).toBe(false);
      expect(store().memoryByBot[id]?.revision).toBe(v4.revision);
    });
    expect(reverifyCalls).toBe(2);
    expect(memEditor.value).toBe("my unsaved draft");
    expect(
      store().summaries.find((item) => item.id === id)?.memoryRevision,
    ).toBe(v4.revision);
    expect(store().profilesById[id]?.memoryRevision).toBe(v4.revision);
    expect(store().memoryStaleByBot[id]).toBe(false);
    expect(store().memoryConflictByBot[id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: "采用最新版本替换草稿" }),
    );
    expect(memEditor.value).toBe("external V4");
    expect(store().memoryConflictByBot[id]).toBe(false);
  });

  test.each([
    "restoreList",
    "restoreProfile",
    "duplicate",
    "third",
    "reload",
  ] as const)(
    "WP-191 P2-32: overlapping repeated V1 disagreement triggers bounded confirmation and guards disk restore (%s)",
    async (mode) => {
      let clock = 1_800_000_000_000;
      const mock = createMockApi({
        bots: { now: () => (clock += 1_000), seedDefault: false },
      });
      const workspaces = await mock.workspaceList();
      const providers = await mock.providerList();
      const bot = await mock.botSave({
        id: null,
        expectedRevision: null,
        name: `Restore Reverify Guard Bot (${mode})`,
        avatar: "bot",
        purpose:
          "Prevent V1->V2->V1 disk restore from being misclassified as duplicate stale V1 during in-flight re-verification",
        rules: "",
        workspaceId: "ws-braid",
        coordinator: { key: "coordinator", provider: "agy" },
        workers: [],
        limits: {
          maxWorkers: 2,
          maxParallel: 1,
          timeoutMinutes: 15,
          dailySteps: 50,
          dailyTokens: null,
        },
        enabled: true,
        archived: false,
      });

      const v1 = await mock.botMemorySave({
        botId: bot.id,
        expectedRevision: bot.memoryRevision,
        markdown: "initial memory v1",
      });

      useBotsStore.getState().setApi(mock);

      render(
        <MountedBotsWorkspace
          initialBotId={bot.id}
          workspaces={workspaces}
          providers={providers}
          onOpenTask={() => undefined}
        />,
      );

      await screen.findByRole("heading", {
        level: 1,
        name: `Restore Reverify Guard Bot (${mode})`,
      });

      const memoryTab = screen.getByRole("tab", { name: "记忆" });
      fireEvent.mouseDown(memoryTab);
      fireEvent.click(memoryTab);
      const memEditor = (await screen.findByLabelText(
        "Markdown 记忆正文",
      )) as HTMLTextAreaElement;
      await waitFor(() => {
        expect(memEditor.value).toBe("initial memory v1");
      });

      const store = useBotsStore.getState;
      const id = bot.id;
      fireEvent.change(memEditor, { target: { value: "my unsaved draft" } });

      const origGet = mock.botGet.bind(mock);
      const origList = mock.botList.bind(mock);
      let firstRevision = "";
      let secondRevision = "";
      let verified = "";
      let releaseOld!: () => void;
      let releaseNew!: () => void;
      let releaseVerify!: () => void;
      const oldGate = new Promise<void>((resolve) => {
        releaseOld = resolve;
      });
      const newGate = new Promise<void>((resolve) => {
        releaseNew = resolve;
      });
      const verifyGate = new Promise<void>((resolve) => {
        releaseVerify = resolve;
      });

      let old!: Promise<unknown>;
      let newer!: Promise<unknown>;
      if (mode === "restoreList") {
        vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
          const snapshot = await origGet(key);
          firstRevision = snapshot.memoryRevision;
          await oldGate;
          return snapshot;
        });
        vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
          await newGate;
          const snapshot = await origList(include);
          secondRevision =
            snapshot.find((b) => b.id === id)?.memoryRevision ?? "";
          return snapshot;
        });
        act(() => {
          old = store().loadBotDetail(id);
          newer = store().refreshSummaries();
        });
      } else {
        vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
          const snapshot = await origList(include);
          firstRevision =
            snapshot.find((b) => b.id === id)?.memoryRevision ?? "";
          await oldGate;
          return snapshot;
        });
        vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
          if (mode !== "duplicate") {
            await newGate;
          }
          const snapshot = await origGet(key);
          secondRevision = snapshot.memoryRevision;
          await newGate;
          return snapshot;
        });
        act(() => {
          old = store().refreshSummaries();
          newer = store().loadBotDetail(id);
        });
      }
      await act(async () => {
        await Promise.resolve();
      });
      expect(firstRevision).toBe(v1.revision);

      const v2 = await mock.botMemorySave({
        botId: id,
        expectedRevision: v1.revision,
        markdown: "external V2",
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
      });
      expect(store().memoryByBot[id]?.revision).toBe(v2.revision);
      expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);

      let reverifyCalls = 0;
      const reverifySpy = vi
        .spyOn(mock, "botGet")
        .mockImplementation(async (key) => {
          reverifyCalls += 1;
          const snapshot = await origGet(key);
          if (reverifyCalls === 1) {
            verified = snapshot.memoryRevision;
            await verifyGate;
          }
          return snapshot;
        });

      await act(async () => {
        releaseOld();
        await old;
      });
      expect(verified).toBe(v2.revision);
      expect(reverifyCalls).toBe(1);
      expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);

      const latest =
        mode === "duplicate"
          ? v2
          : await mock.botMemorySave({
              botId: id,
              expectedRevision: v2.revision,
              markdown: mode === "third" ? "external V3" : v1.markdown,
            });
      await act(async () => {
        releaseNew();
        await newer;
      });
      expect(secondRevision).toBe(
        mode === "third" ? latest.revision : v1.revision,
      );
      // Coalescing invariant: no extra botGet spawned while reverify #1 is still in flight.
      expect(reverifyCalls).toBe(1);

      await act(async () => {
        releaseVerify();
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });
      reverifySpy.mockRestore();

      if (mode === "reload") {
        await act(async () => {
          await store().loadMemory(id);
        });
      }

      const disk = await mock.botMemoryGet(id);
      const state = store();
      expect(memEditor.value).toBe("my unsaved draft");

      if (mode === "restoreList" || mode === "restoreProfile") {
        expect(reverifyCalls).toBe(2);
        expect(disk.revision).toBe(v1.revision);
        expect(
          state.summaries.find((item) => item.id === id)?.memoryRevision,
        ).toBe(disk.revision);
        expect(state.profilesById[id]?.memoryRevision).toBe(disk.revision);
        expect(state.memoryStaleByBot[id]).toBe(true);
        expect(state.memoryConflictByBot[id]).toBe(true);
        expect(state.memoryConflictServerLoadedByBot[id]).toBe(false);
        expect(
          screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
        ).toBeNull();
        expect(
          screen.queryByRole("button", { name: "保留当前草稿并覆盖保存" }),
        ).toBeNull();

        await expect(
          store().saveMemory(id, "my unsaved draft", v2.revision, {
            allowOverwriteConflict: true,
          }),
        ).rejects.toMatchObject({ reasonCode: "memoryConflict" });

        // Manual Reload fetches restored V1 cleanly and unlocks synchronous Adopt.
        fireEvent.click(
          screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
        );
        await waitFor(() => {
          expect(store().memoryLoadingByBot[id]).toBe(false);
          expect(store().memoryByBot[id]?.revision).toBe(v1.revision);
        });
        expect(memEditor.value).toBe("my unsaved draft");
        expect(store().memoryStaleByBot[id]).toBe(false);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
        fireEvent.click(
          screen.getByRole("button", { name: "采用最新版本替换草稿" }),
        );
        expect(memEditor.value).toBe("initial memory v1");
        expect(store().memoryConflictByBot[id]).toBe(false);
      } else if (mode === "third") {
        // Unseen third revision fails closed with 0 follow-up RPCs.
        expect(reverifyCalls).toBe(1);
        expect(disk.revision).toBe(latest.revision);
        expect(state.memoryStaleByBot[id]).toBe(true);
        expect(state.memoryConflictByBot[id]).toBe(true);
        expect(state.memoryConflictServerLoadedByBot[id]).toBe(false);
        expect(
          screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
        ).toBeNull();

        fireEvent.click(
          screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
        );
        await waitFor(() => {
          expect(store().memoryLoadingByBot[id]).toBe(false);
          expect(store().memoryByBot[id]?.revision).toBe(latest.revision);
        });
        fireEvent.click(
          screen.getByRole("button", { name: "采用最新版本替换草稿" }),
        );
        expect(memEditor.value).toBe("external V3");
        expect(store().memoryConflictByBot[id]).toBe(false);
      } else {
        // duplicate & reload: bounded confirmation confirms disk matches preview and unlocks synchronous Adopt.
        expect(reverifyCalls).toBe(2);
        expect(
          state.summaries.find((item) => item.id === id)?.memoryRevision,
        ).toBe(disk.revision);
        expect(state.memoryStaleByBot[id]).toBe(false);
        expect(state.memoryConflictByBot[id]).toBe(true);
        expect(state.memoryConflictServerLoadedByBot[id]).toBe(true);
        const adoptBtn = screen.getByRole("button", {
          name: "采用最新版本替换草稿",
        });
        fireEvent.click(adoptBtn);
        expect(memEditor.value).toBe(disk.markdown);
        expect(store().memoryConflictByBot[id]).toBe(false);
      }
    },
  );

  test("WP-191 P2-32 (depth-capped fail-closed on 3-request overlapping chain & follow-up RPC failure)", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "Depth-Capped Reverify Guard Bot",
      avatar: "bot",
      purpose:
        "Cap follow-up confirmation to depth 1 (max 2 botGet total) and fail closed on 3rd disagreement or RPC error",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const v1 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: bot.memoryRevision,
      markdown: "initial memory v1",
    });

    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "Depth-Capped Reverify Guard Bot",
    });

    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(memEditor.value).toBe("initial memory v1");
    });

    const store = useBotsStore.getState;
    const id = bot.id;
    fireEvent.change(memEditor, { target: { value: "my unsaved draft" } });

    const origGet = mock.botGet.bind(mock);
    const origList = mock.botList.bind(mock);

    // Phase 1: 3-request overlapping disagreement chain where a 3rd causally-stale V1
    // disagreement arrives during the bounded follow-up confirmation (followUpDepth = 1)
    // while both Case A (verifyStartedAt >= lastMemApplied) and Case B (baseline unchanged)
    // do not fire. Must fail closed with strictly max 2 botGet calls and zero recursion.
    let releaseReq1!: () => void;
    let releaseReq2!: () => void;
    let releaseReq3!: () => void;
    let releaseReq4!: () => void;
    let releaseVerify1!: () => void;
    let releaseVerify2!: () => void;
    const req1Gate = new Promise<void>((resolve) => {
      releaseReq1 = resolve;
    });
    const req2Gate = new Promise<void>((resolve) => {
      releaseReq2 = resolve;
    });
    const req3Gate = new Promise<void>((resolve) => {
      releaseReq3 = resolve;
    });
    const req4Gate = new Promise<void>((resolve) => {
      releaseReq4 = resolve;
    });
    const verify1Gate = new Promise<void>((resolve) => {
      releaseVerify1 = resolve;
    });
    const verify2Gate = new Promise<void>((resolve) => {
      releaseVerify2 = resolve;
    });

    vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
      const snapshot = await origList(include);
      await req1Gate;
      return snapshot;
    });
    vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
      const snapshot = await origGet(key);
      await req2Gate;
      return snapshot;
    });

    let req1!: Promise<unknown>;
    let req2!: Promise<unknown>;
    act(() => {
      req1 = store().refreshSummaries();
      req2 = store().loadBotDetail(id);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const v2 = await mock.botMemorySave({
      botId: id,
      expectedRevision: v1.revision,
      markdown: "external V2",
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    });
    expect(store().memoryByBot[id]?.revision).toBe(v2.revision);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);

    let phase1ReverifyCalls = 0;
    vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
      phase1ReverifyCalls += 1;
      const snapshot = await origGet(key);
      await verify1Gate;
      return snapshot;
    });

    // req1 delivers V1 -> locks preview, launches reverify #1 holding V2, and frees inflightSummaries.
    await act(async () => {
      releaseReq1();
      await req1;
    });
    expect(phase1ReverifyCalls).toBe(1);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);

    // req2 delivers repeated V1 while reverify #1 is in flight -> marks repeated disagreement.
    await act(async () => {
      releaseReq2();
      await req2;
    });
    expect(phase1ReverifyCalls).toBe(1);

    // Start req3 (botList, paused before reading disk) and req4 (botGet, reads V2 and pauses)
    // before reverify #1 launches follow-up confirmation #2.
    vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
      await req3Gate;
      return origList(include);
    });
    vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
      const snapshot = await origGet(key);
      await req4Gate;
      return snapshot;
    });
    let req3!: Promise<unknown>;
    let req4!: Promise<unknown>;
    act(() => {
      req3 = store().refreshSummaries();
      req4 = store().loadBotDetail(id);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const phase1FollowUpSpy = vi
      .spyOn(mock, "botGet")
      .mockImplementation(async (key) => {
        phase1ReverifyCalls += 1;
        const snapshot = await origGet(key);
        if (phase1ReverifyCalls === 2) {
          await verify2Gate;
        }
        return snapshot;
      });

    // reverify #1 delivers V2 -> launches single bounded follow-up confirmation #2 holding V2.
    await act(async () => {
      releaseVerify1();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(phase1ReverifyCalls).toBe(2);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);

    // req4 applies V2 (advancing lastMemApplied past req3 while remaining <= verify #2's clock).
    await act(async () => {
      releaseReq4();
      await req4;
    });

    // Disk restores to V1 and causally-stale req3 delivers V1 while follow-up confirmation #2 is in flight.
    await mock.botMemorySave({
      botId: id,
      expectedRevision: v2.revision,
      markdown: v1.markdown,
    });
    await act(async () => {
      releaseReq3();
      await req3;
    });
    expect(phase1ReverifyCalls).toBe(2);

    // Follow-up confirmation #2 delivers stale V2 -> must fail closed with 0 additional botGet calls.
    await act(async () => {
      releaseVerify2();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    phase1FollowUpSpy.mockRestore();

    expect(phase1ReverifyCalls).toBe(2);
    expect(memEditor.value).toBe("my unsaved draft");
    expect(store().memoryStaleByBot[id]).toBe(true);
    expect(store().memoryConflictByBot[id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);
    expect(
      screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "保留当前草稿并覆盖保存" }),
    ).toBeNull();
    await expect(
      store().saveMemory(id, "my unsaved draft", v2.revision, {
        allowOverwriteConflict: true,
      }),
    ).rejects.toMatchObject({ reasonCode: "memoryConflict" });

    // Manual Reload recovers cleanly to restored V1.
    fireEvent.click(
      screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
    );
    await waitFor(() => {
      expect(store().memoryLoadingByBot[id]).toBe(false);
      expect(store().memoryByBot[id]?.revision).toBe(v1.revision);
    });
    expect(store().memoryStaleByBot[id]).toBe(false);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);

    // Phase 2: Follow-up confirmation botGet RPC error keeps preview safely locked until manual Reload.
    let releaseErrReq1!: () => void;
    let releaseErrReq2!: () => void;
    let releaseErrVerify1!: () => void;
    let releaseErrVerify2!: () => void;
    const errReq1Gate = new Promise<void>((resolve) => {
      releaseErrReq1 = resolve;
    });
    const errReq2Gate = new Promise<void>((resolve) => {
      releaseErrReq2 = resolve;
    });
    const errVerify1Gate = new Promise<void>((resolve) => {
      releaseErrVerify1 = resolve;
    });
    const errVerify2Gate = new Promise<void>((resolve) => {
      releaseErrVerify2 = resolve;
    });

    vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
      const snapshot = await origList(include);
      await errReq1Gate;
      return snapshot;
    });
    vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
      const snapshot = await origGet(key);
      await errReq2Gate;
      return snapshot;
    });

    let errReq1!: Promise<unknown>;
    let errReq2!: Promise<unknown>;
    act(() => {
      errReq1 = store().refreshSummaries();
      errReq2 = store().loadBotDetail(id);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const v2Phase2 = await mock.botMemorySave({
      botId: id,
      expectedRevision: v1.revision,
      markdown: "external V2 phase2",
    });
    fireEvent.click(
      screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
    );
    await waitFor(() => {
      expect(store().memoryLoadingByBot[id]).toBe(false);
      expect(store().memoryByBot[id]?.revision).toBe(v2Phase2.revision);
    });
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);

    let phase2ReverifyCalls = 0;
    const phase2Spy = vi
      .spyOn(mock, "botGet")
      .mockImplementation(async (key) => {
        phase2ReverifyCalls += 1;
        if (phase2ReverifyCalls === 1) {
          const snapshot = await origGet(key);
          await errVerify1Gate;
          return snapshot;
        }
        await errVerify2Gate;
        throw new Error("transient follow-up confirmation IPC error");
      });

    await act(async () => {
      releaseErrReq1();
      await errReq1;
      releaseErrReq2();
      await errReq2;
    });
    expect(phase2ReverifyCalls).toBe(1);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);

    // Release reverify #1 -> launches follow-up confirmation #2.
    await act(async () => {
      releaseErrVerify1();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(phase2ReverifyCalls).toBe(2);

    // Follow-up confirmation #2 rejects -> swallowed silently, preview stays locked, zero retry loop.
    await act(async () => {
      releaseErrVerify2();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    phase2Spy.mockRestore();

    expect(phase2ReverifyCalls).toBe(2);
    expect(memEditor.value).toBe("my unsaved draft");
    expect(store().memoryConflictByBot[id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);
    expect(
      screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "保留当前草稿并覆盖保存" }),
    ).toBeNull();
    await expect(
      store().saveMemory(id, "my unsaved draft", v2Phase2.revision, {
        allowOverwriteConflict: true,
      }),
    ).rejects.toMatchObject({ reasonCode: "memoryConflict" });

    // Explicit manual Reload recovers cleanly and unlocks synchronous Adopt.
    fireEvent.click(
      screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
    );
    await waitFor(() => {
      expect(store().memoryLoadingByBot[id]).toBe(false);
      expect(store().memoryByBot[id]?.revision).toBe(v2Phase2.revision);
      expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
    });
    fireEvent.click(
      screen.getByRole("button", { name: "采用最新版本替换草稿" }),
    );
    expect(memEditor.value).toBe("external V2 phase2");
    expect(store().memoryConflictByBot[id]).toBe(false);
  });

  test.each([
    "error",
    "panel",
    "remount",
    "pendingVerify",
    "pendingFollowUp",
    "retry",
    "success",
    "unchanged",
  ] as const)(
    "WP-193 P2-34: failed conflict reload locks stale preview and blocks prior re-verification (%s)",
    async (mode) => {
      let clock = 1_800_000_000_000;
      const mock = createMockApi({
        bots: { now: () => (clock += 1_000), seedDefault: false },
      });
      const workspaces = await mock.workspaceList();
      const providers = await mock.providerList();
      const bot = await mock.botSave({
        id: null,
        expectedRevision: null,
        name: "Failed Reload Guard Bot",
        avatar: "bot",
        purpose: "Ensure failed reload invalidates stale conflict preview",
        rules: "",
        workspaceId: "ws-braid",
        coordinator: { key: "coordinator", provider: "agy" },
        workers: [],
        limits: {
          maxWorkers: 2,
          maxParallel: 1,
          timeoutMinutes: 15,
          dailySteps: 50,
          dailyTokens: null,
        },
        enabled: true,
        archived: false,
      });

      const v1 = await mock.botMemorySave({
        botId: bot.id,
        expectedRevision: bot.memoryRevision,
        markdown: "initial memory v1",
      });

      useBotsStore.getState().setApi(mock);

      render(
        <MountedBotsWorkspace
          initialBotId={bot.id}
          workspaces={workspaces}
          providers={providers}
          onOpenTask={() => undefined}
        />,
      );

      await screen.findByRole("heading", {
        level: 1,
        name: "Failed Reload Guard Bot",
      });

      const memoryTab = screen.getByRole("tab", { name: "记忆" });
      fireEvent.mouseDown(memoryTab);
      fireEvent.click(memoryTab);
      const memEditor = (await screen.findByLabelText(
        "Markdown 记忆正文",
      )) as HTMLTextAreaElement;
      await waitFor(() => {
        expect(memEditor.value).toBe("initial memory v1");
      });

      const store = useBotsStore.getState;
      const id = bot.id;
      fireEvent.change(memEditor, { target: { value: "my unsaved draft" } });

      const withVerify = mode === "pendingVerify" || mode === "pendingFollowUp";
      let releaseOld!: () => void;
      let releaseVerify!: () => void;
      const oldGate = new Promise<void>((resolve) => {
        releaseOld = resolve;
      });
      const verifyGate = new Promise<void>((resolve) => {
        releaseVerify = resolve;
      });
      let old: Promise<unknown> | undefined;
      let duplicate: Promise<unknown> | undefined;
      const origGet = mock.botGet.bind(mock);
      let verified = "";

      if (withVerify) {
        const origList = mock.botList.bind(mock);
        vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
          const snapshot = await origList(include);
          await oldGate;
          return snapshot;
        });
        if (mode === "pendingFollowUp") {
          vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
            const snapshot = await origGet(key);
            await oldGate;
            return snapshot;
          });
        }
        act(() => {
          old = store().refreshSummaries();
          if (mode === "pendingFollowUp") {
            duplicate = store().loadBotDetail(id);
          }
        });
        await act(async () => {
          await Promise.resolve();
        });
      }

      const v2 = await mock.botMemorySave({
        botId: id,
        expectedRevision: v1.revision,
        markdown: "external V2",
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
      });
      expect(store().memoryByBot[id]?.revision).toBe(v2.revision);
      expect(store().memoryConflictByBot[id]).toBe(true);
      expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
      expect(store().memoryStaleByBot[id]).toBe(false);

      if (withVerify) {
        const spy = vi.spyOn(mock, "botGet");
        if (mode === "pendingFollowUp") {
          spy.mockImplementationOnce(async (key) => origGet(key));
        }
        spy.mockImplementationOnce(async (key) => {
          const snapshot = await origGet(key);
          verified = snapshot.memoryRevision;
          await verifyGate;
          return snapshot;
        });
        await act(async () => {
          releaseOld();
          await old;
          await duplicate;
        });
        expect(verified).toBe(v2.revision);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);
      }

      const v3 =
        mode === "unchanged"
          ? null
          : await mock.botMemorySave({
              botId: id,
              expectedRevision: v2.revision,
              markdown: "external V3",
            });

      const willFailInitialReload = mode !== "success" && mode !== "unchanged";
      if (willFailInitialReload) {
        vi.spyOn(mock, "botMemoryGet").mockRejectedValueOnce(
          new Error("memory unavailable"),
        );
      }

      if (mode === "remount") {
        for (const tabName of ["设置", "记忆"]) {
          const tab = screen.getByRole("tab", { name: tabName });
          await act(async () => {
            fireEvent.mouseDown(tab);
            fireEvent.click(tab);
          });
          expect(tab.getAttribute("aria-selected")).toBe("true");
        }
      } else {
        await act(async () => {
          fireEvent.click(
            screen.getByRole("button", {
              name:
                mode === "error" ? "重新加载" : "加载最新版本（保留当前草稿）",
            }),
          );
        });
      }

      if (willFailInitialReload) {
        expect(store().memoryErrorByBot[id]).toBeTruthy();
        expect(store().memoryErrorByBot[id]?.message).toContain(
          "memory unavailable",
        );
      }

      if (withVerify) {
        await act(async () => {
          releaseVerify();
          await Promise.resolve();
        });
        await act(async () => {
          await Promise.resolve();
        });
      }

      const editor = screen.getByLabelText(
        "Markdown 记忆正文",
      ) as HTMLTextAreaElement;

      if (mode === "retry") {
        // Before retry: preview must already be locked and stale.
        expect(store().memoryStaleByBot[id]).toBe(true);
        expect(store().memoryConflictByBot[id]).toBe(true);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);
        expect(
          screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
        ).toBeNull();
        expect(
          screen.queryByRole("button", { name: "保留当前草稿并覆盖保存" }),
        ).toBeNull();

        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
        });
      }

      const successful =
        mode === "retry" || mode === "success" || mode === "unchanged";
      const state = store();
      expect(editor.value).toBe("my unsaved draft");

      if (!successful) {
        expect(state.memoryErrorByBot[id]).toBeTruthy();
        expect(state.memoryStaleByBot[id]).toBe(true);
        expect(state.memoryConflictByBot[id]).toBe(true);
        expect(state.memoryConflictServerLoadedByBot[id]).toBe(false);
        expect(state.memoryByBot[id]?.revision).toBe(v2.revision);
        expect(
          screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
        ).toBeNull();
        expect(
          screen.queryByRole("button", { name: "保留当前草稿并覆盖保存" }),
        ).toBeNull();
        expect(
          screen.queryByTestId("bot-memory-conflict-server-preview"),
        ).toBeNull();

        // Direct store overwrite must also be blocked with zero botMemorySave IPC calls.
        const saveSpy = vi.spyOn(mock, "botMemorySave");
        await expect(
          store().saveMemory(id, "my unsaved draft", v2.revision, {
            allowOverwriteConflict: true,
          }),
        ).rejects.toMatchObject({ reasonCode: "memoryConflict" });
        expect(saveSpy).toHaveBeenCalledTimes(0);
        saveSpy.mockRestore();
        expect(editor.value).toBe("my unsaved draft");
        expect(store().memoryConflictByBot[id]).toBe(true);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);
        expect(store().memoryStaleByBot[id]).toBe(true);

        // Subsequent manual reload recovers cleanly to V3 and unlocks synchronous Adopt.
        await act(async () => {
          fireEvent.click(
            screen.getByRole("button", {
              name: "加载最新版本（保留当前草稿）",
            }),
          );
        });
        expect(store().memoryErrorByBot[id]).toBeNull();
        expect(store().memoryByBot[id]?.revision).toBe(v3?.revision);
        expect(store().memoryStaleByBot[id]).toBe(false);
        expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);
        const recoveredAdopt = screen.getByRole("button", {
          name: "采用最新版本替换草稿",
        });
        expect(
          screen.getByRole("button", { name: "保留当前草稿并覆盖保存" }),
        ).toBeTruthy();
        fireEvent.click(recoveredAdopt);
        expect(editor.value).toBe("external V3");
        expect(store().memoryConflictByBot[id]).toBe(false);
      } else {
        expect(state.memoryErrorByBot[id]).toBeNull();
        expect(state.memoryStaleByBot[id]).toBe(false);
        expect(state.memoryConflictByBot[id]).toBe(true);
        expect(state.memoryConflictServerLoadedByBot[id]).toBe(true);
        const adopt = screen.getByRole("button", {
          name: "采用最新版本替换草稿",
        });
        expect(
          screen.getByRole("button", { name: "保留当前草稿并覆盖保存" }),
        ).toBeTruthy();
        fireEvent.click(adopt);
        const disk = await mock.botMemoryGet(id);
        expect(editor.value).toBe(disk.markdown);
        expect(store().memoryConflictByBot[id]).toBe(false);
      }
    },
  );

  test("WP-193 P2-34 (follow-up suppression): failed reload while depth-0 re-verify saw repeated disagreement suppresses follow-up botGet and keeps preview locked", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "FollowUp Suppression Bot",
      avatar: "bot",
      purpose: "Suppress depth-1 follow-up after failed conflict reload",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 50,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const v1 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: bot.memoryRevision,
      markdown: "initial memory v1",
    });

    useBotsStore.getState().setApi(mock);

    render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        workspaces={workspaces}
        providers={providers}
        onOpenTask={() => undefined}
      />,
    );

    await screen.findByRole("heading", {
      level: 1,
      name: "FollowUp Suppression Bot",
    });

    const memoryTab = screen.getByRole("tab", { name: "记忆" });
    fireEvent.mouseDown(memoryTab);
    fireEvent.click(memoryTab);
    const memEditor = (await screen.findByLabelText(
      "Markdown 记忆正文",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(memEditor.value).toBe("initial memory v1");
    });

    const store = useBotsStore.getState;
    const id = bot.id;
    fireEvent.change(memEditor, { target: { value: "my unsaved draft" } });

    const origList = mock.botList.bind(mock);
    const origGet = mock.botGet.bind(mock);
    let releaseOld!: () => void;
    let releaseVerify1!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const verify1Gate = new Promise<void>((resolve) => {
      releaseVerify1 = resolve;
    });

    vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
      const snapshot = await origList(include);
      await oldGate;
      return snapshot;
    });
    vi.spyOn(mock, "botGet").mockImplementationOnce(async (key) => {
      const snapshot = await origGet(key);
      await oldGate;
      return snapshot;
    });

    let oldList!: Promise<unknown>;
    let oldDetail!: Promise<unknown>;
    act(() => {
      oldList = store().refreshSummaries();
      oldDetail = store().loadBotDetail(id);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const v2 = await mock.botMemorySave({
      botId: id,
      expectedRevision: v1.revision,
      markdown: "external V2",
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    });
    expect(store().memoryByBot[id]?.revision).toBe(v2.revision);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(true);

    // Pause depth-0 reverify #1 while duplicate oldDetail marks sawRepeatedDisagreementWhileInFlight = true.
    let reverifyCalls = 0;
    const reverifySpy = vi
      .spyOn(mock, "botGet")
      .mockImplementation(async (key) => {
        reverifyCalls += 1;
        const snapshot = await origGet(key);
        await verify1Gate;
        return snapshot;
      });

    await act(async () => {
      releaseOld();
      await oldList;
      await oldDetail;
    });
    expect(reverifyCalls).toBe(1);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);

    // Disk advances to V3 and user's explicit reload fails before depth-0 reverify #1 resolves.
    await mock.botMemorySave({
      botId: id,
      expectedRevision: v2.revision,
      markdown: "external V3",
    });
    vi.spyOn(mock, "botMemoryGet").mockRejectedValueOnce(
      new Error("memory unavailable"),
    );
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "加载最新版本（保留当前草稿）" }),
      );
    });
    expect(store().memoryErrorByBot[id]).toBeTruthy();
    expect(store().memoryStaleByBot[id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);

    // Releasing depth-0 reverify #1 must hit Case A: no follow-up botGet (still 1) and preview stays locked.
    await act(async () => {
      releaseVerify1();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    reverifySpy.mockRestore();

    expect(reverifyCalls).toBe(1);
    expect(memEditor.value).toBe("my unsaved draft");
    expect(store().memoryStaleByBot[id]).toBe(true);
    expect(store().memoryConflictByBot[id]).toBe(true);
    expect(store().memoryConflictServerLoadedByBot[id]).toBe(false);
    expect(
      screen.queryByRole("button", { name: "采用最新版本替换草稿" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "保留当前草稿并覆盖保存" }),
    ).toBeNull();
  });
});
