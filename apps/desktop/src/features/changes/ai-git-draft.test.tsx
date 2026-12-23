import type { GitDraftInput, GitDraftResult } from "@braid/protocol-ts";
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
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { ChangesPanel } from "./ChangesPanel";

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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useUiStore.setState({
    view: "main",
    selectedTaskId: null,
    rightTab: "changes",
    rightPanelPayload: undefined,
  });
});

describe("WP-139 AI Commit / PR draft assistant", () => {
  test("AI commit draft shows AI badge/truncation, copies, edits, fills commit form, and never auto-commits", async () => {
    act(() => {
      useUiStore.getState().selectTask("task-cmp-agy");
      useUiStore.getState().openRightPanel("changes");
    });

    const draft: GitDraftResult = {
      kind: "commit",
      title: "feat: 补充 OTP 双因素校验",
      body: "## 变更\n- 新增 OTP 校验",
      mode: "ai",
      provider: "codex",
      model: "gpt-5.3-codex",
      fileCount: 3,
      truncatedDiff: true,
    };
    const generateSpy = vi
      .spyOn(api, "gitDraftGenerate")
      .mockResolvedValue(draft);
    const commitSpy = vi.spyOn(api, "worktreeCommit");
    const pushSpy = vi.spyOn(api, "taskGitPush");
    const prSpy = vi.spyOn(api, "taskGithubCreatePr");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    renderWithUi(<ChangesPanel />);

    fireEvent.click(
      await screen.findByRole("button", { name: "AI 起草 Commit" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("AI 起草 Commit 文案")).toBeTruthy();
    expect(await within(dialog).findByText("AI 起草 · Codex")).toBeTruthy();
    expect(within(dialog).getByText("Diff 已截断至 16 KiB")).toBeTruthy();
    expect(generateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-cmp-agy",
        kind: "commit",
        language: "zh-CN",
      }),
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "复制文案" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining("feat: 补充 OTP 双因素校验"),
      );
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining("新增 OTP 校验"),
      );
    });

    fireEvent.change(within(dialog).getByLabelText("标题"), {
      target: { value: "fix: 修正 OTP 边界" },
    });
    fireEvent.change(within(dialog).getByLabelText("正文"), {
      target: { value: "补充空值检查。" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "填入提交框" }));

    await waitFor(() => {
      const field = document.getElementById(
        "wt-commit-msg-task-cmp-agy",
      ) as HTMLTextAreaElement | null;
      expect(field).not.toBeNull();
      expect(field?.value).toContain("fix: 修正 OTP 边界");
      expect(field?.value).toContain("补充空值检查。");
    });
    await waitFor(() => {
      expect(screen.queryByText("AI 起草 Commit 文案")).toBeNull();
    });

    expect(commitSpy).not.toHaveBeenCalled();
    expect(pushSpy).not.toHaveBeenCalled();
    expect(prSpy).not.toHaveBeenCalled();
  });

  test("AI PR draft falls back to local heuristic badge and fills the PR form without pushing or creating", async () => {
    act(() => {
      useUiStore.getState().selectTask("task-cmp-agy");
      useUiStore.getState().openRightPanel("changes");
    });
    const pushSpy = vi.spyOn(api, "taskGitPush");
    const createPrSpy = vi.spyOn(api, "taskGithubCreatePr");
    const commitSpy = vi.spyOn(api, "worktreeCommit");

    renderWithUi(<ChangesPanel />);
    await screen.findByRole("button", { name: "创建 PR" });

    fireEvent.click(screen.getByRole("button", { name: "AI 起草 PR" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("AI 起草 PR 文案")).toBeTruthy();
    expect(await within(dialog).findByText("本地规则起草")).toBeTruthy();

    const titleField = within(dialog).getByLabelText(
      "标题",
    ) as HTMLInputElement;
    const bodyField = within(dialog).getByLabelText(
      "正文",
    ) as HTMLTextAreaElement;
    expect(titleField.value).toMatch(/^feat: /);
    expect(bodyField.value).toContain("## 变更概述");
    expect(bodyField.value).toContain("src/auth/otp.ts");

    fireEvent.click(
      within(dialog).getByRole("button", { name: "填入 PR 草稿" }),
    );

    await waitFor(() => {
      const prTitle = document.getElementById(
        "project-pr-title",
      ) as HTMLInputElement | null;
      const prBody = document.getElementById(
        "project-pr-body",
      ) as HTMLTextAreaElement | null;
      expect(prTitle).not.toBeNull();
      expect(prBody).not.toBeNull();
      expect(prTitle?.value).toBe(titleField.value);
      expect(prBody?.value).toBe(bodyField.value);
    });

    expect(pushSpy).not.toHaveBeenCalled();
    expect(createPrSpy).not.toHaveBeenCalled();
    expect(commitSpy).not.toHaveBeenCalled();
  });

  test("switching draft language regenerates with English and supports manual regenerate", async () => {
    act(() => {
      useUiStore.getState().selectTask("task-cmp-agy");
      useUiStore.getState().openRightPanel("changes");
    });
    const generateSpy = vi
      .spyOn(api, "gitDraftGenerate")
      .mockImplementation(async (input: GitDraftInput) => ({
        kind: input.kind,
        title:
          input.language === "en" ? "feat: OTP verification" : "feat: OTP 校验",
        body:
          input.language === "en"
            ? "## Summary\n- Added OTP"
            : "## 变更概述\n- 新增 OTP",
        mode: "ai",
        provider: "codex",
        model: "gpt-5.3-codex",
        fileCount: 3,
        truncatedDiff: false,
      }));

    renderWithUi(<ChangesPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "AI 起草 PR" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByDisplayValue("feat: OTP 校验"),
    ).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("combobox", { name: "起草语言" }));
    fireEvent.click(await screen.findByRole("option", { name: "English" }));

    await waitFor(() => {
      expect(generateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: "task-cmp-agy",
          kind: "pr",
          language: "en",
        }),
      );
    });
    expect(
      await within(dialog).findByDisplayValue("feat: OTP verification"),
    ).toBeTruthy();

    const callsBefore = generateSpy.mock.calls.length;
    fireEvent.click(within(dialog).getByRole("button", { name: "重新生成" }));
    await waitFor(() => {
      expect(generateSpy.mock.calls.length).toBe(callsBefore + 1);
    });
  });
});
