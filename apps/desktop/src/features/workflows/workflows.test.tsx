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
import { AppShell } from "../../app/AppShell";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { createSeedState } from "../../lib/ipc/mock/seed";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkflowsStore } from "../../stores/workflows";
import { useWorkspacesStore } from "../../stores/workspaces";
import { groupStagesForDisplay, WorkflowSidebar, WorkflowsView } from "./index";

async function readLocalText(relativePath: string): Promise<string> {
  const modName = "node:fs";
  const fsMod = (await import(/* @vite-ignore */ modName)) as {
    readFileSync(url: URL, encoding: string): string;
  };
  return fsMod.readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

function renderWorkflowsWorkspace() {
  return render(
    <TooltipProvider>
      <div className="workflows-test-shell">
        <WorkflowSidebar />
        <WorkflowsView />
      </div>
      <ToastViewport />
    </TooltipProvider>,
  );
}

describe("Cross-Agent Collaboration Workflows (WP-118)", () => {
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

    const seed = createSeedState();
    useWorkspacesStore.setState({
      workspaces: structuredClone(seed.workspaces),
      activeWorkspaceId: seed.workspaces[0]?.id ?? null,
    });
    useTasksStore.setState({
      tasks: structuredClone(seed.tasks),
      ready: true,
    });
    await useProvidersStore.getState().load();
    await useSettingsStore.getState().save({
      locale: "zh-CN",
      theme: "dark",
      onboarded: true,
    });
    // Clean any workflows & custom templates persisted in the singleton mockApi from previous tests.
    const existing = await api.workflowList();
    for (const item of existing) {
      await api.workflowDelete(item.id);
    }
    const existingTemplates = await api.workflowTemplateList();
    for (const tpl of existingTemplates) {
      await api.workflowTemplateDelete(tpl.id);
    }
    useWorkflowsStore.setState({
      workflows: [],
      templates: [],
      loading: false,
      ready: true,
      templatesReady: true,
    });
    useUiStore.setState({
      view: "workflows",
      selectedWorkflowId: null,
      selectedTaskId: null,
      sidebarCollapsed: false,
      rightPanelOpen: false,
    });
  });

  afterEach(async () => {
    cleanup();
    const existing = await api.workflowList();
    for (const item of existing) {
      await api.workflowDelete(item.id);
    }
    const existingTemplates = await api.workflowTemplateList();
    for (const tpl of existingTemplates) {
      await api.workflowTemplateDelete(tpl.id);
    }
    useWorkflowsStore.setState({
      workflows: [],
      templates: [],
      loading: false,
      ready: false,
      templatesReady: false,
    });
    useUiStore.setState({
      view: "main",
      selectedWorkflowId: null,
      selectedTaskId: null,
    });
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  test("switches across all 4 built-in templates, assigns per-stage agents, advances with custom note, opens chat, and deletes without deleting linked tasks", async () => {
    renderWorkflowsWorkspace();

    // All 4 built-in templates are presented as selectable cards.
    const t1 = await screen.findByRole("button", {
      name: /实现 → 审阅 → 修复/,
    });
    const t2 = screen.getByRole("button", { name: /规划 → 实现 → 测试/ });
    const t3 = screen.getByRole("button", {
      name: /双 Agent 独立分析 → 汇总/,
    });
    const t4 = screen.getByRole("button", { name: /开发 → 持续审阅/ });
    expect(t1.getAttribute("aria-pressed")).toBe("true");

    // Switch through templates and verify stage assignment rows update.
    fireEvent.click(t2);
    expect(screen.getByTestId("workflow-stage-assign-plan")).toBeTruthy();
    expect(screen.getByTestId("workflow-stage-assign-implement")).toBeTruthy();
    expect(screen.getByTestId("workflow-stage-assign-test")).toBeTruthy();

    fireEvent.click(t3);
    expect(screen.getByTestId("workflow-stage-assign-analyze_a")).toBeTruthy();
    expect(screen.getByTestId("workflow-stage-assign-analyze_b")).toBeTruthy();
    expect(screen.getByTestId("workflow-stage-assign-synthesize")).toBeTruthy();

    fireEvent.click(t4);
    expect(screen.getByTestId("workflow-stage-assign-dev")).toBeTruthy();
    expect(screen.getByTestId("workflow-stage-assign-review")).toBeTruthy();

    // Return to Implement -> Review -> Fix and assign stage 2 reviewer explicitly.
    fireEvent.click(t1);
    const reviewStageAssign = screen.getByTestId(
      "workflow-stage-assign-review",
    );
    const reviewAgentSelect = within(reviewStageAssign).getByRole("combobox", {
      name: "选择阶段「独立审阅」的 Agent",
    });
    fireEvent.keyDown(reviewAgentSelect, { key: "Enter" });
    const codexOption = await screen.findByRole("option", { name: /Codex/i });
    fireEvent.click(codexOption);

    // Fill title and goal, then launch.
    fireEvent.change(screen.getByLabelText("协作标题（可选）"), {
      target: { value: "OTP 登录协作流" },
    });
    fireEvent.change(screen.getByLabelText("协作目标"), {
      target: { value: "实现登录 OTP 校验并由独立 Agent 审阅修复" },
    });
    fireEvent.click(screen.getByRole("button", { name: "启动协作流水线" }));

    // Workflow detail opens with Stage 1 completed and Stage 2 ready for manual advancement.
    const stage1Card = await screen.findByTestId(
      "workflow-stage-card-implement",
    );
    expect(within(stage1Card).getByText("已完成")).toBeTruthy();
    const stage2Card = screen.getByTestId("workflow-stage-card-review");
    expect(within(stage2Card).getByText("待推进")).toBeTruthy();

    // Add custom note and manually advance into Stage 2 (review).
    const noteBox = within(stage2Card).getByRole("textbox", {
      name: "阶段「独立审阅」推进补充说明",
    });
    fireEvent.change(noteBox, {
      target: { value: "请重点核对空验证码边界" },
    });
    fireEvent.click(
      within(stage2Card).getByRole("button", { name: "推进到下一阶段" }),
    );

    await waitFor(() => {
      expect(within(stage2Card).getByText("已完成")).toBeTruthy();
      expect(stage2Card.textContent).toContain("请重点核对空验证码边界");
    });

    // Advance Stage 3 (fix).
    const stage3Card = screen.getByTestId("workflow-stage-card-fix");
    fireEvent.click(
      within(stage3Card).getByRole("button", { name: "推进到下一阶段" }),
    );
    await waitFor(() => {
      expect(within(stage3Card).getByText("已完成")).toBeTruthy();
    });

    // Capture linked task IDs before jumping & deleting.
    const activeRun = useWorkflowsStore.getState().workflows[0];
    expect(activeRun).toBeDefined();
    const linkedTaskIds = activeRun.stages
      .map((s) => s.taskId)
      .filter((id): id is string => Boolean(id));
    expect(linkedTaskIds).toHaveLength(3);

    // Clicking "打开会话" navigates directly to that stage's task in main view.
    fireEvent.click(
      within(stage2Card).getByRole("button", { name: "打开会话" }),
    );
    expect(useUiStore.getState().view).toBe("main");
    expect(useUiStore.getState().selectedTaskId).toBe(
      activeRun.stages[1].taskId,
    );

    // Switch back to workflows view and delete the orchestration record.
    act(() => {
      useUiStore.getState().openWorkflows(activeRun.id);
    });
    fireEvent.click(screen.getByRole("button", { name: "删除编排" }));
    const confirmDialog = await screen.findByRole("dialog", {
      name: "删除协作编排记录？",
    });
    expect(confirmDialog.textContent).toContain("不会删除其关联的 Agent 任务");
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "确认删除编排" }),
    );

    await waitFor(() => {
      expect(useWorkflowsStore.getState().workflows).toHaveLength(0);
    });

    // All 3 linked tasks MUST still exist in mock backend & tasks store.
    for (const taskId of linkedTaskIds) {
      const stillThere = await api.taskGet(taskId);
      expect(stillThere.id).toBe(taskId);
    }
  });

  test("renders dual parallel entry stages side by side and supports continuous review loop & feedback return", async () => {
    renderWorkflowsWorkspace();

    // 1. Dual parallel analysis -> synthesize
    fireEvent.click(
      await screen.findByRole("button", { name: /双 Agent 独立分析 → 汇总/ }),
    );
    fireEvent.change(screen.getByLabelText("协作目标"), {
      target: { value: "独立评估 WebSocket 与 SSE 的长连接可靠性" },
    });
    fireEvent.click(screen.getByRole("button", { name: "启动协作流水线" }));

    const cardA = await screen.findByTestId("workflow-stage-card-analyze_a");
    const cardB = screen.getByTestId("workflow-stage-card-analyze_b");
    expect(cardA.parentElement?.className).toContain(
      "workflow-stage-row--parallel",
    );
    expect(cardB.parentElement).toBe(cardA.parentElement);

    const dualRun = useWorkflowsStore.getState().workflows[0];
    expect(
      groupStagesForDisplay(dualRun.stages).map((r) => r.stages.length),
    ).toEqual([2, 1]);
    expect(dualRun.stages[0].taskId).toBeTruthy();
    expect(dualRun.stages[1].taskId).toBeTruthy();
    expect(dualRun.stages[0].taskId).not.toBe(dualRun.stages[1].taskId);

    const synthCard = screen.getByTestId("workflow-stage-card-synthesize");
    fireEvent.click(
      within(synthCard).getByRole("button", { name: "推进到下一阶段" }),
    );
    await waitFor(() => {
      expect(within(synthCard).getByText("已完成")).toBeTruthy();
    });

    // 2. Dev -> Continuous Review: repeatable review count & feedback return to dev
    fireEvent.click(
      screen
        .getByRole("complementary", { name: "协作流水线侧栏" })
        .querySelector(
          "button.ui-secondary-sidebar-create",
        ) as HTMLButtonElement,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /开发 → 持续审阅/ }),
    );
    fireEvent.change(screen.getByLabelText("协作目标"), {
      target: { value: "持续重构支付回调与幂等校验" },
    });
    fireEvent.click(screen.getByRole("button", { name: "启动协作流水线" }));

    const reviewCard = await screen.findByTestId("workflow-stage-card-review");
    fireEvent.click(
      within(reviewCard).getByRole("button", { name: "推进到下一阶段" }),
    );
    await waitFor(() => {
      expect(
        within(reviewCard).getByRole("button", { name: "再次复审" }),
      ).toBeTruthy();
    });

    // Trigger 2nd continuous review -> run count increments to 2.
    fireEvent.click(
      within(reviewCard).getByRole("button", { name: "再次复审" }),
    );
    await waitFor(() => {
      expect(within(reviewCard).getByText("第 2 轮")).toBeTruthy();
    });

    // Send review feedback back into Stage 1 dev task.
    const devCard = screen.getByTestId("workflow-stage-card-dev");
    fireEvent.click(
      within(devCard).getByRole("button", { name: "将审阅意见回传开发" }),
    );
    await waitFor(() => {
      expect(within(devCard).getByText("第 2 轮")).toBeTruthy();
    });
  });

  test("blocks manual advancement when upstream stage is running and renders cleanly in English with accessible buttons", async () => {
    const created = await useWorkflowsStore.getState().create({
      template: "implementReviewFix",
      title: "Running Guard Check",
      workspaceId: "__scratch__",
      goal: "Verify running upstream blocks advancement",
      stages: [
        {
          id: "implement",
          role: "implementer",
          title: "Implementation",
          provider: "agy",
          model: null,
          effort: null,
          dependsOn: [],
          parallelGroup: null,
          promptTemplate: "Implement",
        },
        {
          id: "review",
          role: "reviewer",
          title: "Independent Review",
          provider: "codex",
          model: null,
          effort: null,
          dependsOn: ["implement"],
          parallelGroup: null,
          promptTemplate: "Review",
        },
      ],
      approvalPolicy: "ask",
    });

    // Simulate stage 1 task currently running in the tasks store.
    const stage1TaskId = created.stages[0].taskId as string;
    const stage1Task = useTasksStore
      .getState()
      .tasks.find((item) => item.id === stage1TaskId);
    expect(stage1Task).toBeDefined();
    if (stage1Task) {
      useTasksStore.getState().upsert({
        ...stage1Task,
        status: "running",
      });
    }
    useUiStore.getState().openWorkflows(created.id);

    const { container } = renderWorkflowsWorkspace();
    const reviewCard = await screen.findByTestId("workflow-stage-card-review");
    const advanceBtn = within(reviewCard).getByRole("button", {
      name: "推进到下一阶段",
    }) as HTMLButtonElement;
    expect(advanceBtn.disabled).toBe(true);
    expect(reviewCard.textContent).toContain("前置阶段仍在运行中");

    // Switch to English and verify labels & icon button accessibility.
    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });
    expect(
      screen.getByRole("complementary", { name: "Workflows sidebar" }),
    ).toBeTruthy();
    expect(
      within(reviewCard).getByRole("button", { name: "Advance to Stage" }),
    ).toBeTruthy();

    for (const btn of container.querySelectorAll<HTMLButtonElement>("button")) {
      const hasName = Boolean(
        btn.textContent?.trim() ||
          btn.getAttribute("aria-label")?.trim() ||
          btn.getAttribute("aria-labelledby")?.trim(),
      );
      expect(hasName, `missing accessible name: ${btn.outerHTML}`).toBe(true);
    }
  });

  test("AppShell left rail opens Workflows view cleanly without disturbing other views", async () => {
    useUiStore.setState({ view: "main", selectedWorkflowId: null });
    render(
      <TooltipProvider>
        <AppShell ipc="mock" />
        <ToastViewport />
      </TooltipProvider>,
    );

    const rail = screen.getByRole("navigation", { name: "主导航" });
    const wfBtn = within(rail).getByRole("button", { name: "协作" });
    fireEvent.click(wfBtn);

    await waitFor(() => {
      expect(useUiStore.getState().view).toBe("workflows");
      expect(
        screen.getByRole("complementary", { name: "协作流水线侧栏" }),
      ).toBeTruthy();
      expect(
        screen.getByRole("heading", { name: "发起跨 Agent 协作" }),
      ).toBeTruthy();
    });
  });

  test("creates, edits, launches, and deletes a custom workflow template and validates dependency cycles", async () => {
    renderWorkflowsWorkspace();

    // Open New Custom Template modal.
    fireEvent.click(
      await screen.findByRole("button", { name: "新建自定义模板" }),
    );
    const dialog = await screen.findByTestId("workflow-template-editor-dialog");

    // Empty name triggers validation error and disables Save.
    const saveBtn = within(dialog).getByRole("button", {
      name: "保存模板",
    }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    expect(within(dialog).getByRole("alert").textContent).toContain(
      "请输入模板名称",
    );

    // Fill template name, badge, description.
    fireEvent.change(within(dialog).getByLabelText("模板名称"), {
      target: { value: "安全审计 → 修复 → 回归" },
    });
    fireEvent.change(within(dialog).getByLabelText("标签徽章（可选）"), {
      target: { value: "安全闭环" },
    });
    fireEvent.change(within(dialog).getByLabelText("模板说明（可选）"), {
      target: { value: "先只读审计漏洞，再修复并跑回归检查" },
    });

    // Add a 3rd stage (sequentially depends on stage 2).
    fireEvent.click(within(dialog).getByRole("button", { name: "添加阶段" }));
    const stage3 = within(dialog).getByTestId("workflow-editor-stage-2");
    fireEvent.change(within(stage3).getByLabelText("阶段标题 3"), {
      target: { value: "回归测试" },
    });

    // Trigger a dependency cycle (make Stage 1 depend on Stage 2) and verify cycle validation blocks save.
    const stage1 = within(dialog).getByTestId("workflow-editor-stage-0");
    const stage1DepBtn = within(stage1).getByRole("button", {
      name: "实现与验证",
    });
    fireEvent.click(stage1DepBtn);
    expect(saveBtn.disabled).toBe(true);
    expect(within(dialog).getByRole("alert").textContent).toMatch(
      /无前置依赖|循环/,
    );

    // Undo cycle dependency -> save becomes enabled.
    fireEvent.click(stage1DepBtn);
    expect(saveBtn.disabled).toBe(false);

    fireEvent.click(saveBtn);

    // Newly saved custom template card appears and is auto-selected.
    await waitFor(() => {
      expect(useWorkflowsStore.getState().templates).toHaveLength(1);
    });
    const savedTpl = useWorkflowsStore.getState().templates[0];
    expect(savedTpl.stages).toHaveLength(3);

    const customCardWrap = await screen.findByTestId(
      `workflow-custom-template-card-${savedTpl.id}`,
    );
    expect(customCardWrap.hasAttribute("data-selected")).toBe(true);
    expect(customCardWrap.textContent).toContain("安全审计 → 修复 → 回归");
    expect(customCardWrap.textContent).toContain("安全闭环");

    // Edit the custom template name.
    fireEvent.click(
      within(customCardWrap).getByRole("button", {
        name: "编辑自定义模板「安全审计 → 修复 → 回归」",
      }),
    );
    const editDialog = await screen.findByTestId(
      "workflow-template-editor-dialog",
    );
    fireEvent.change(within(editDialog).getByLabelText("模板名称"), {
      target: { value: "安全审计 → 精准修复 → 回归" },
    });
    fireEvent.click(
      within(editDialog).getByRole("button", { name: "保存模板" }),
    );

    await waitFor(() => {
      expect(useWorkflowsStore.getState().templates[0]?.name).toBe(
        "安全审计 → 精准修复 → 回归",
      );
    });

    // Launch a workflow run directly from the custom template.
    fireEvent.change(screen.getByLabelText("协作目标"), {
      target: { value: "排查并修复接口越权问题" },
    });
    fireEvent.click(screen.getByRole("button", { name: "启动协作流水线" }));

    const stage1Card = await screen.findByTestId("workflow-stage-card-stage_1");
    expect(within(stage1Card).getByText("已完成")).toBeTruthy();

    // Both sidebar and detail header display the custom template name snapshot.
    const sidebar = screen.getByRole("complementary", {
      name: "协作流水线侧栏",
    });
    expect(sidebar.textContent).toContain("安全审计 → 精准修复 → 回归");
    expect(
      screen.getAllByText("安全审计 → 精准修复 → 回归").length,
    ).toBeGreaterThanOrEqual(2);

    // Advance Stage 2 and Stage 3.
    const stage2Card = screen.getByTestId("workflow-stage-card-stage_2");
    fireEvent.click(
      within(stage2Card).getByRole("button", { name: "推进到下一阶段" }),
    );
    await waitFor(() => {
      expect(within(stage2Card).getByText("已完成")).toBeTruthy();
    });

    // Return to launcher, clone a built-in template, and delete our first custom template.
    fireEvent.click(within(sidebar).getByRole("button", { name: "新建协作" }));
    fireEvent.click(
      await screen.findByTestId("workflow-template-clone-implementReviewFix"),
    );
    const cloneDialog = await screen.findByTestId(
      "workflow-template-editor-dialog",
    );
    const clonedNameInput = within(cloneDialog).getByLabelText(
      "模板名称",
    ) as HTMLInputElement;
    expect(clonedNameInput.value).toContain("实现 → 审阅 → 修复");
    fireEvent.click(
      within(cloneDialog).getByRole("button", { name: "保存模板" }),
    );
    await waitFor(() => {
      expect(useWorkflowsStore.getState().templates).toHaveLength(2);
    });

    // Delete the first custom template and confirm historical run still preserves its templateName.
    const firstCard = await screen.findByTestId(
      `workflow-custom-template-card-${savedTpl.id}`,
    );
    fireEvent.click(
      within(firstCard).getByRole("button", {
        name: "删除自定义模板「安全审计 → 精准修复 → 回归」",
      }),
    );
    const deleteDialog = await screen.findByRole("dialog", {
      name: "删除自定义协作模板？",
    });
    fireEvent.click(
      within(deleteDialog).getByRole("button", { name: "确认删除模板" }),
    );

    await waitFor(() => {
      expect(useWorkflowsStore.getState().templates).toHaveLength(1);
    });
    expect(useWorkflowsStore.getState().workflows).toHaveLength(1);
    expect(useWorkflowsStore.getState().workflows[0]?.templateName).toBe(
      "安全审计 → 精准修复 → 回归",
    );
  });

  test("workflows.css strictly uses tokens.css variables with zero hardcoded colors or dead <720px breakpoints", async () => {
    const css = await readLocalText("./workflows.css");
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\s*\(/);
    const mediaQueries = [...css.matchAll(/@media\s*\(([^)]+)\)/g)].map(
      (match) => match[1],
    );
    for (const query of mediaQueries) {
      const ltMatch = /(?:width\s*<|max-width:\s*)(\d+)px/.exec(query);
      if (ltMatch) {
        expect(Number(ltMatch[1])).toBeGreaterThanOrEqual(720);
      }
    }
  });
});
