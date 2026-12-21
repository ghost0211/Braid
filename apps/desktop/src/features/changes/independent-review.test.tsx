import type { Task } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { useProviderConfigsStore } from "../settings/provider-meta";
import { ChangesPanel } from "./ChangesPanel";
import { parseReviewFindings, ReviewFeedbackBar } from "./ReviewFeedbackBar";

async function readLocalText(relativePath: string): Promise<string> {
  const modName = "node:fs";
  const fsMod = (await import(/* @vite-ignore */ modName)) as {
    readFileSync(url: URL, encoding: string): string;
  };
  return fsMod.readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

function renderWithUi(element: ReactElement) {
  return render(
    <TooltipProvider>
      {element}
      <ToastViewport />
    </TooltipProvider>,
  );
}

async function hydrateStores() {
  await Promise.all([
    useProvidersStore.getState().load(),
    useWorkspacesStore.getState().load(),
    useTasksStore.getState().load(),
  ]);
}

beforeEach(async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  HTMLElement.prototype.scrollIntoView = vi.fn();
  await useSettingsStore.getState().save({ locale: "zh-CN" });
  await hydrateStores();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  useDraftsStore.setState({ drafts: {} });
  useProviderConfigsStore.setState({ configs: {} });
  useTranscriptStore.setState({ tasks: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useUiStore.setState({
    view: "main",
    selectedTaskId: null,
    rightTab: "changes",
    rightPanelPayload: undefined,
  });
});

describe("WP-110 Independent Code Review workflow", () => {
  test("opens IndependentReviewDialog from ChangesPanel, defaults to same-host Codex, switches scope, and navigates to created review task", async () => {
    const startReviewSpy = vi.spyOn(api, "taskStartIndependentReview");

    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
      useUiStore.getState().openRightPanel("changes");
    });

    renderWithUi(<ChangesPanel />);

    const trigger = await screen.findByRole("button", { name: "独立审阅" });
    expect(trigger.hasAttribute("disabled")).toBe(false);
    fireEvent.click(trigger);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("发起独立代码审阅")).toBeTruthy();

    // Same-host Codex should be selected by default.
    const reviewerTrigger = within(dialog).getByRole("combobox", {
      name: "审阅 Agent",
    });
    expect(reviewerTrigger.textContent).toContain("Codex");

    // Switch scope to baseBranch and fill base branch + focus note.
    const scopeTrigger = within(dialog).getByRole("combobox", {
      name: "审阅范围",
    });
    fireEvent.click(scopeTrigger);
    const baseBranchOption = await screen.findByRole("option", {
      name: "对比基线分支",
    });
    fireEvent.click(baseBranchOption);

    const baseInput = within(dialog).getByLabelText("基线分支");
    fireEvent.change(baseInput, { target: { value: "release/v1" } });

    const focusInput = within(dialog).getByLabelText("重点关注说明（可选）");
    fireEvent.change(focusInput, {
      target: { value: "检查 OTP 验证边界条件" },
    });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "开始独立审阅" }),
    );

    await waitFor(() => {
      expect(startReviewSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceTaskId: "task-idle-unread",
          reviewerProvider: "codex",
          scope: "baseBranch",
          baseBranch: "release/v1",
          focusNote: "检查 OTP 验证边界条件",
        }),
      );
    });

    const createdReview = await startReviewSpy.mock.results[0].value;
    await waitFor(() => {
      expect(useUiStore.getState().selectedTaskId).toBe(createdReview.id);
    });
    expect(createdReview.title).toMatch(/^审阅 · /);
    expect(createdReview.parent?.taskId).toBe("task-idle-unread");
    expect(createdReview.parent?.kind).toBe("handoff");
  });

  test("allows selecting and editing review findings and dispatches directly when source task is idle", async () => {
    const promptSpy = vi
      .spyOn(api, "taskPrompt")
      .mockResolvedValue("turn-fix-1");

    const sourceTask = useTasksStore
      .getState()
      .tasks.find((item) => item.id === "task-idle-unread") as Task;
    expect(sourceTask).toBeTruthy();

    const reviewTask: Task = {
      ...sourceTask,
      id: "task-review-idle-src",
      title: `审阅 · ${sourceTask.title}`,
      provider: "codex",
      status: "idle",
      parent: {
        taskId: sourceTask.id,
        kind: "handoff",
        turnId: "turn-1",
      },
      lastEventSeq: 2,
    };

    vi.spyOn(api, "taskEvents").mockResolvedValue([
      {
        taskId: reviewTask.id,
        seq: 1,
        ts: Date.now(),
        turnId: "rev-turn-1",
        event: {
          type: "messageDelta",
          itemId: "rev-msg-1",
          text: [
            "1. [严重] `src/auth/login.ts:42` 缺少空值校验 — 在入口检查空 token",
            "2. [建议] `src/auth/otp.ts:18` 可抽取重复常量",
          ].join("\n"),
        },
      },
      {
        taskId: reviewTask.id,
        seq: 2,
        ts: Date.now(),
        turnId: "rev-turn-1",
        event: {
          type: "messageDone",
          itemId: "rev-msg-1",
        },
      },
    ]);

    act(() => {
      useTasksStore.getState().upsert(reviewTask);
      useUiStore.getState().selectTask(reviewTask.id);
    });

    renderWithUi(<ReviewFeedbackBar task={reviewTask} />);

    expect(await screen.findByText("已选 2 / 2 条审阅意见")).toBeTruthy();

    // Clicking "查看源任务" navigates back to the source task.
    fireEvent.click(screen.getByRole("button", { name: "查看源任务" }));
    expect(useUiStore.getState().selectedTaskId).toBe(sourceTask.id);
    act(() => {
      useUiStore.getState().selectTask(reviewTask.id);
    });

    // Uncheck the second finding and edit the first finding.
    fireEvent.click(screen.getByLabelText("选择第 2 条审阅意见"));
    expect(screen.getByText("已选 1 / 2 条审阅意见")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("编辑第 1 条审阅意见"));
    const editBox = screen.getByLabelText("编辑审阅意见内容");
    fireEvent.change(editBox, {
      target: { value: "`src/auth/login.ts:42` 必须补充空值校验并加单测" },
    });
    fireEvent.click(screen.getByRole("button", { name: "完成" }));

    fireEvent.click(screen.getByRole("button", { name: "发送给源任务修复" }));

    await waitFor(() => {
      expect(promptSpy).toHaveBeenCalledTimes(1);
    });
    const [targetTaskId, blocks] = promptSpy.mock.calls[0];
    expect(targetTaskId).toBe(sourceTask.id);
    const sentText =
      blocks[0] && "text" in blocks[0] ? blocks[0].text.text : "";
    expect(sentText).toContain("必须补充空值校验并加单测");
    expect(sentText).not.toContain("可抽取重复常量");
    expect(useUiStore.getState().selectedTaskId).toBe(sourceTask.id);
  });

  test("writes findings safely to source draft without interrupting when source task is running", async () => {
    const promptSpy = vi.spyOn(api, "taskPrompt");
    const cancelSpy = vi.spyOn(api, "taskCancel");

    const runningSource = useTasksStore
      .getState()
      .tasks.find((item) => item.id === "task-running") as Task;
    expect(runningSource?.status).toBe("running");

    const reviewTask: Task = {
      ...runningSource,
      id: "task-review-running-src",
      title: `审阅 · ${runningSource.title}`,
      provider: "codex",
      status: "idle",
      parent: {
        taskId: runningSource.id,
        kind: "handoff",
        turnId: "turn-run-1",
      },
      lastEventSeq: 2,
    };

    vi.spyOn(api, "taskEvents").mockResolvedValue([
      {
        taskId: reviewTask.id,
        seq: 1,
        ts: Date.now(),
        turnId: "rev-turn-run",
        event: {
          type: "messageDelta",
          itemId: "rev-msg-run",
          text: "1. [重要] `src/worker.ts:90` 并发队列未去重 — 在入队前校验任务 ID",
        },
      },
      {
        taskId: reviewTask.id,
        seq: 2,
        ts: Date.now(),
        turnId: "rev-turn-run",
        event: {
          type: "messageDone",
          itemId: "rev-msg-run",
        },
      },
    ]);

    act(() => {
      useTasksStore.getState().upsert(reviewTask);
      useUiStore.getState().selectTask(reviewTask.id);
    });

    renderWithUi(<ReviewFeedbackBar task={reviewTask} />);

    // Displays clear non-interrupt notice and draft button.
    expect(
      await screen.findByText(/源任务当前正在运行.*安全写入源任务草稿箱/),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "写入源任务草稿" }));

    expect(promptSpy).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();
    const draft = useDraftsStore.getState().drafts[runningSource.id];
    expect(draft?.text).toContain("并发队列未去重");
    expect(useUiStore.getState().selectedTaskId).toBe(runningSource.id);
  });

  test("disables independent review button when no ready reviewer exists and hides it on scratch tasks", async () => {
    act(() => {
      useProvidersStore.setState((state) => ({
        providers: state.providers.map((p) => ({
          ...p,
          status: "notLoggedIn",
        })),
      }));
      useUiStore.getState().selectTask("task-idle-unread");
    });

    const first = renderWithUi(<ChangesPanel />);
    const disabledTrigger = await screen.findByRole("button", {
      name: "独立审阅",
    });
    expect(disabledTrigger.hasAttribute("disabled")).toBe(true);
    first.unmount();

    // Scratch task must not expose the independent review trigger.
    const scratchTask: Task = {
      ...(useTasksStore.getState().tasks[0] as Task),
      id: "task-scratch-test",
      workspaceId: "__scratch__",
      title: "Scratch chat",
      archived: false,
    };
    act(() => {
      useTasksStore.getState().upsert(scratchTask);
      useUiStore.getState().selectTask(scratchTask.id);
    });

    renderWithUi(<ChangesPanel />);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "独立审阅" })).toBeNull();
    });
  });

  test("parseReviewFindings extracts structured findings and falls back cleanly for plain prose", () => {
    const structured = parseReviewFindings(
      [
        "1. [Critical] `src/a.ts:12` Race condition on unmount — guard with ref",
        "2. [重要] `src/b.ts:88` 缺少错误提示",
        "3. [Nit] `src/c.ts:5` Rename helper",
      ].join("\n"),
    );
    expect(structured).toHaveLength(3);
    expect(structured[0]).toMatchObject({
      severity: "high",
      location: "src/a.ts:12",
    });
    expect(structured[1]).toMatchObject({
      severity: "medium",
      location: "src/b.ts:88",
    });
    expect(structured[2]).toMatchObject({
      severity: "low",
      location: "src/c.ts:5",
    });

    const prose = parseReviewFindings(
      "Overall looks solid with one small caveat.",
    );
    expect(prose).toHaveLength(1);
    expect(prose[0].severity).toBe("info");
    expect(prose[0].text).toContain("Overall looks solid");
  });

  test("independent-review.css uses only design tokens for colors (no hardcoded hex/rgb/hsl)", async () => {
    const css = await readLocalText("./independent-review.css");
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(stripped).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(stripped).not.toMatch(/\brgba?\s*\(/i);
    expect(stripped).not.toMatch(/\bhsla?\s*\(/i);
    expect(stripped).toContain("var(--bg-elevated)");
    expect(stripped).toContain("var(--border-strong)");
    expect(stripped).toContain("var(--status-approval-bg)");
  });
});
