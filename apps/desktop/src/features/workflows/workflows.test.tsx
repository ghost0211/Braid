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
import { TaskRow } from "../sidebar/TaskRow";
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
      pendingSourceTaskId: null,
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
      pendingSourceTaskId: null,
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

    await waitFor(
      () => {
        expect(useUiStore.getState().view).toBe("workflows");
        expect(
          screen.getByRole("complementary", { name: "协作流水线侧栏" }),
        ).toBeTruthy();
        expect(
          screen.getByRole("heading", { name: "发起跨 Agent 协作" }),
        ).toBeTruthy();
      },
      { timeout: 4000 },
    );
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

  test("WP-132: exports custom template JSON from card & editor, imports via paste/file safely without overwriting, and rejects invalid/cyclic payloads", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const createObjectUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock-template");
    const revokeObjectUrlSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);

    const original = await useWorkflowsStore.getState().saveTemplate({
      id: null,
      name: "团队安全审查流",
      description: "隔离实现并由独立审阅者把关",
      badge: "便携分享",
      stages: [
        {
          id: "impl",
          role: "implementer",
          title: "隔离实现",
          readOnly: false,
          useWorktree: true,
          defaultProvider: "agy",
          defaultModel: null,
          defaultEffort: null,
          dependsOn: [],
          parallelGroup: null,
          promptTemplate: "在独立分支中实现功能",
        },
        {
          id: "audit",
          role: "reviewer",
          title: "安全审阅",
          readOnly: true,
          useWorktree: false,
          defaultProvider: "codex",
          defaultModel: null,
          defaultEffort: null,
          dependsOn: ["impl"],
          parallelGroup: null,
          promptTemplate: "只读审阅全部改动",
        },
      ],
    });

    renderWorkflowsWorkspace();

    const card = await screen.findByTestId(
      `workflow-custom-template-card-${original.id}`,
    );

    // 1. Copy JSON from custom template card.
    fireEvent.click(
      within(card).getByRole("button", {
        name: "复制模板「团队安全审查流」的 JSON",
      }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const exportedJson = writeText.mock.calls[0][0] as string;
    const parsedExport = JSON.parse(exportedJson) as Record<string, unknown>;
    expect(parsedExport.schemaVersion).toBe(1);
    expect(parsedExport.kind).toBe("braid-workflow-template");
    expect(parsedExport.id).toBeUndefined();
    expect(parsedExport.name).toBe("团队安全审查流");

    // 2. Export JSON file download from custom template card.
    fireEvent.click(
      within(card).getByRole("button", {
        name: "导出模板「团队安全审查流」为 JSON",
      }),
    );
    await waitFor(() => expect(anchorClickSpy).toHaveBeenCalledTimes(1));
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlSpy).toHaveBeenCalledTimes(1);

    // 3. Copy JSON from WorkflowTemplateEditorDialog footer as well.
    fireEvent.click(
      within(card).getByRole("button", {
        name: "编辑自定义模板「团队安全审查流」",
      }),
    );
    const editorDialog = await screen.findByTestId(
      "workflow-template-editor-dialog",
    );
    fireEvent.click(
      within(editorDialog).getByRole("button", { name: "复制 JSON" }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    fireEvent.click(within(editorDialog).getByRole("button", { name: "取消" }));

    // 4. Open Import Template dialog: reject cyclic JSON first, then import valid JSON without overwriting original.
    fireEvent.click(screen.getByRole("button", { name: "导入模板" }));
    const importDialog = await screen.findByTestId(
      "workflow-template-import-dialog",
    );
    const jsonBox = within(importDialog).getByLabelText("模板 JSON 内容");

    // Cyclic dependency payload must be rejected with alert.
    fireEvent.change(jsonBox, {
      target: {
        value: JSON.stringify({
          schemaVersion: 1,
          kind: "braid-workflow-template",
          name: "非法环模板",
          stages: [
            { id: "a", role: "custom", title: "A", dependsOn: ["b"] },
            { id: "b", role: "custom", title: "B", dependsOn: ["a"] },
          ],
        }),
      },
    });
    fireEvent.click(
      within(importDialog).getByRole("button", { name: "校验并导入" }),
    );
    expect(
      (await within(importDialog).findByRole("alert")).textContent,
    ).toMatch(/无前置依赖|循环/);
    expect(useWorkflowsStore.getState().templates).toHaveLength(1);

    // Paste valid exported JSON -> imports with brand-new ID and preserves original template!
    fireEvent.change(jsonBox, { target: { value: exportedJson } });
    fireEvent.click(
      within(importDialog).getByRole("button", { name: "校验并导入" }),
    );
    await waitFor(() => {
      expect(useWorkflowsStore.getState().templates).toHaveLength(2);
    });
    const importedIds = useWorkflowsStore.getState().templates.map((t) => t.id);
    expect(importedIds).toContain(original.id);
    expect(new Set(importedIds).size).toBe(2);

    // 5. Also verify picking a .json file in Import dialog loads file text and imports cleanly.
    fireEvent.click(screen.getByRole("button", { name: "导入模板" }));
    const importDialog2 = await screen.findByTestId(
      "workflow-template-import-dialog",
    );
    const fileInput = within(importDialog2).getByLabelText(
      "选择协作模板 JSON 文件",
    ) as HTMLInputElement;
    const mockFile = new File([exportedJson], "shared.braid-workflow.json", {
      type: "application/json",
    });
    Object.defineProperty(mockFile, "text", {
      value: async () => exportedJson,
    });
    fireEvent.change(fileInput, { target: { files: [mockFile] } });
    await waitFor(() => {
      expect(
        (
          within(importDialog2).getByLabelText(
            "模板 JSON 内容",
          ) as HTMLTextAreaElement
        ).value,
      ).toContain("团队安全审查流");
    });
    fireEvent.click(
      within(importDialog2).getByRole("button", { name: "校验并导入" }),
    );
    await waitFor(() => {
      expect(useWorkflowsStore.getState().templates).toHaveLength(3);
    });
  });

  test("WP-132: promotes an existing idle session via Launcher selector and TaskRow context menu without re-prompting Stage 1", async () => {
    const idleTask = useTasksStore
      .getState()
      .tasks.find((task) => task.id === "task-idle-unread");
    const runningTask = useTasksStore
      .getState()
      .tasks.find((task) => task.id === "task-running");
    expect(idleTask).toBeDefined();
    expect(runningTask).toBeDefined();
    if (!idleTask || !runningTask) return;

    // 1. TaskRow context menu disables promote for running task and enables it for idle task.
    const rowRender = render(
      <TooltipProvider>
        <TaskRow
          task={runningTask}
          selected={false}
          onSelect={() => undefined}
        />
        <TaskRow task={idleTask} selected={false} onSelect={() => undefined} />
      </TooltipProvider>,
    );

    fireEvent.contextMenu(
      screen.getByRole("button", { name: runningTask.title }),
    );
    const disabledItem = await screen.findByRole("menuitem", {
      name: "转入跨 Agent 协作",
    });
    expect(disabledItem.getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyDown(disabledItem, { key: "Escape" });

    fireEvent.contextMenu(screen.getByRole("button", { name: idleTask.title }));
    const promoteItem = await screen.findByRole("menuitem", {
      name: "转入跨 Agent 协作",
    });
    expect(promoteItem.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(promoteItem);

    expect(useUiStore.getState().view).toBe("workflows");
    expect(useUiStore.getState().selectedWorkflowId).toBeNull();
    expect(useWorkflowsStore.getState().pendingSourceTaskId).toBe(idleTask.id);
    rowRender.unmount();

    // 2. Mounting WorkflowsView consumes pendingSourceTaskId, prefills source selector & goal, and marks Stage 1 reused.
    const eventsBefore = await api.taskEvents(idleTask.id, 0, 500);
    renderWorkflowsWorkspace();

    const banner = await screen.findByTestId("workflow-source-task-banner");
    expect(banner.textContent).toContain(idleTask.title);
    expect(useWorkflowsStore.getState().pendingSourceTaskId).toBeNull();
    expect(
      (screen.getByLabelText("协作目标") as HTMLTextAreaElement).value,
    ).toBe(idleTask.title);
    expect(
      screen.getByTestId("workflow-stage-reused-implement").textContent,
    ).toContain(idleTask.title);

    // 3. Launch workflow -> Stage 1 directly binds idleTask as Completed without appending any turn to idleTask!
    fireEvent.click(screen.getByRole("button", { name: "启动协作流水线" }));
    const stage1Card = await screen.findByTestId(
      "workflow-stage-card-implement",
    );
    expect(within(stage1Card).getByText("已完成")).toBeTruthy();

    const createdRun = useWorkflowsStore.getState().workflows[0];
    expect(createdRun.stages[0].taskId).toBe(idleTask.id);
    expect(createdRun.stages[0].runCount).toBe(1);
    const eventsAfter = await api.taskEvents(idleTask.id, 0, 500);
    expect(eventsAfter.length).toBe(eventsBefore.length);

    // Stage 2 is immediately ready to advance!
    const stage2Card = screen.getByTestId("workflow-stage-card-review");
    const advanceBtn = within(stage2Card).getByRole("button", {
      name: "推进到下一阶段",
    }) as HTMLButtonElement;
    expect(advanceBtn.disabled).toBe(false);
    fireEvent.click(advanceBtn);
    await waitFor(() => {
      expect(within(stage2Card).getByText("已完成")).toBeTruthy();
    });

    // 4. Also verify selecting and clearing source task directly via WorkflowLauncher dropdown selector.
    const sidebar = screen.getByRole("complementary", {
      name: "协作流水线侧栏",
    });
    fireEvent.click(within(sidebar).getByRole("button", { name: "新建协作" }));
    const sourceSelect = await screen.findByRole("combobox", {
      name: "选择作为首阶段复用的已有空闲会话",
    });
    fireEvent.keyDown(sourceSelect, { key: "Enter" });
    const idleOption = await screen.findByRole("option", {
      name: new RegExp(`^${idleTask.title}`),
    });
    fireEvent.click(idleOption);
    expect(
      (await screen.findByTestId("workflow-source-task-banner")).textContent,
    ).toContain(idleTask.title);
    fireEvent.click(screen.getByRole("button", { name: "取消复用" }));
    expect(screen.queryByTestId("workflow-source-task-banner")).toBeNull();
  });

  test("WP-132: links stage Worktree toggle with Read-only guard and runs explicit stage check with pass/fail badges & expandable log", async () => {
    const checkSpy = vi.spyOn(api, "workflowRunStageCheck");
    renderWorkflowsWorkspace();

    // 1. In WorkflowTemplateEditorDialog, enabling Read-only automatically turns off and disables Worktree switch.
    fireEvent.click(
      await screen.findByRole("button", { name: "新建自定义模板" }),
    );
    const editor = await screen.findByTestId("workflow-template-editor-dialog");
    fireEvent.change(within(editor).getByLabelText("模板名称"), {
      target: { value: "隔离开发与验收模板" },
    });

    // Stage 2 starts as non-read-only ("实现与验证"): enable Worktree, then toggle Read-only ON -> Worktree must auto-turn OFF & disable.
    const stage2Editor = within(editor).getByTestId("workflow-editor-stage-1");
    const stage2WorktreeSwitch = within(stage2Editor).getByRole("switch", {
      name: /独立 Worktree 隔离/,
    }) as HTMLButtonElement;
    const stage2ReadOnlySwitch = within(stage2Editor).getByRole("switch", {
      name: /只读保护/,
    }) as HTMLButtonElement;
    expect(stage2WorktreeSwitch.disabled).toBe(false);
    fireEvent.click(stage2WorktreeSwitch);
    expect(stage2WorktreeSwitch.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(stage2ReadOnlySwitch);
    expect(stage2ReadOnlySwitch.getAttribute("aria-checked")).toBe("true");
    expect(stage2WorktreeSwitch.getAttribute("aria-checked")).toBe("false");
    expect(stage2WorktreeSwitch.disabled).toBe(true);
    expect(stage2Editor.textContent).toContain("独立 Worktree 已自动关闭");

    // Turn Read-only back OFF and enable Worktree on Stage 2; save template.
    fireEvent.click(stage2ReadOnlySwitch);
    expect(stage2WorktreeSwitch.disabled).toBe(false);
    fireEvent.click(stage2WorktreeSwitch);
    fireEvent.click(within(editor).getByRole("button", { name: "保存模板" }));

    await waitFor(() => {
      expect(useWorkflowsStore.getState().templates).toHaveLength(1);
    });
    expect(
      useWorkflowsStore.getState().templates[0]?.stages[1]?.useWorktree,
    ).toBe(true);

    // 2. Switch back to Implement -> Review -> Fix in Launcher and enable Worktree on Stage 1 (write stage).
    fireEvent.click(screen.getByRole("button", { name: /实现 → 审阅 → 修复/ }));
    const stage1Assign = screen.getByTestId("workflow-stage-assign-implement");
    const stage1WtSwitch = within(stage1Assign).getByRole("switch", {
      name: "为阶段「功能实现」启用独立 Git Worktree 隔离",
    });
    fireEvent.click(stage1WtSwitch);
    // Read-only Stage 2 worktree switch must be disabled.
    const stage2Assign = screen.getByTestId("workflow-stage-assign-review");
    const stage2WtSwitch = within(stage2Assign).getByRole("switch", {
      name: "为阶段「独立审阅」启用独立 Git Worktree 隔离",
    }) as HTMLButtonElement;
    expect(stage2WtSwitch.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("协作目标"), {
      target: { value: "验证独立 Worktree 徽章与显式阶段验收" },
    });
    fireEvent.click(screen.getByRole("button", { name: "启动协作流水线" }));

    // Stage 1 displays its isolated Git Worktree branch badge.
    const stage1Card = await screen.findByTestId(
      "workflow-stage-card-implement",
    );
    const wtBadge = await within(stage1Card).findByTestId(
      "workflow-stage-worktree-implement",
    );
    expect(wtBadge.textContent).toContain("braid/wf-implement-");

    // Stage check MUST NOT run automatically!
    expect(checkSpy).not.toHaveBeenCalled();

    // Explicit click on "运行阶段验收" executes check and displays Passed badge + expandable log.
    const runCheckBtn = await within(stage1Card).findByRole("button", {
      name: "运行阶段验收",
    });
    fireEvent.click(runCheckBtn);

    await waitFor(() => expect(checkSpy).toHaveBeenCalledTimes(1));
    const checkBadge = await within(stage1Card).findByTestId(
      "workflow-stage-check-badge-implement",
    );
    expect(checkBadge.getAttribute("data-passed")).toBe("true");
    expect(checkBadge.textContent).toContain("验收通过");

    // Expand check log and confirm output is shown.
    const toggleLogBtn = within(stage1Card).getByRole("button", {
      name: "展开验收日志",
    });
    fireEvent.click(toggleLogBtn);
    const logPre = within(stage1Card).getByTestId(
      "workflow-stage-check-log-implement",
    );
    expect(logPre.textContent).toContain("pnpm check");

    // 3. Also verify failed stage check displays Failed badge and failure log.
    const failRun = await useWorkflowsStore.getState().create({
      template: "implementReviewFix",
      title: "失败验收验证",
      workspaceId: useWorkspacesStore.getState().workspaces[0].id,
      goal: "FAIL_CHECK 触发阶段验收失败并检查徽章与日志",
      stages: [
        {
          id: "implement",
          role: "implementer",
          title: "功能实现",
          provider: "agy",
          model: null,
          effort: null,
          dependsOn: [],
          parallelGroup: null,
          promptTemplate: "实现",
          readOnly: false,
          useWorktree: true,
        },
        {
          id: "review",
          role: "reviewer",
          title: "独立审阅",
          provider: "codex",
          model: null,
          effort: null,
          dependsOn: ["implement"],
          parallelGroup: null,
          promptTemplate: "审阅",
          readOnly: true,
          useWorktree: false,
        },
      ],
      approvalPolicy: "ask",
    });
    act(() => {
      useUiStore.getState().selectWorkflow(failRun.id);
    });

    const failStage1Card = await screen.findByTestId(
      "workflow-stage-card-implement",
    );
    fireEvent.click(
      await within(failStage1Card).findByRole("button", {
        name: "运行阶段验收",
      }),
    );
    const failBadge = await within(failStage1Card).findByTestId(
      "workflow-stage-check-badge-implement",
    );
    expect(failBadge.getAttribute("data-passed")).toBe("false");
    expect(failBadge.textContent).toContain("验收未通过");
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
