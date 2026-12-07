import type { Task } from "@braid/protocol-ts";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import {
  isMergeConflictError,
  parseMergeConflictFiles,
  WorktreeBar,
} from "./WorktreeBar";

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-wt-test",
    workspaceId: "ws-braid",
    title: "重构登录流程",
    provider: "agy",
    model: "gemini-4-neon",
    mode: "default",
    effort: "medium",
    approvalPolicy: "ask",
    status: "idle",
    unread: false,
    cwd: "C:\\Users\\demo\\AppData\\Local\\Braid\\worktrees\\Braid-9a4b2c1d\\otp-login",
    worktree: {
      path: "C:\\Users\\demo\\AppData\\Local\\Braid\\worktrees\\Braid-9a4b2c1d\\otp-login",
      branch: "braid/otp-login",
      baseBranch: "main",
      baseCommit: "a1b2c3d4e5f67890",
    },
    providerSessionId: "sess-1",
    diffStats: { files: 2, additions: 20, deletions: 4 },
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    lastEventSeq: 5,
    ...overrides,
  };
}

afterEach(async () => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  await useSettingsStore.getState().save({ defaultMergeStrategy: "noFf" });
});

describe("WorktreeBar conflict helpers", () => {
  test("extracts conflicted Chinese and space filenames from structured backend message", () => {
    const err = {
      code: "conflict",
      message:
        "合并存在冲突（目标分支 main，来源分支 braid/otp），已安全停止且未修改源工作区。冲突文件：\n- src/auth/login.ts\n- 文档/说明 文档.txt",
    };
    expect(isMergeConflictError(err)).toBe(true);
    expect(parseMergeConflictFiles(err)).toEqual([
      "src/auth/login.ts",
      "文档/说明 文档.txt",
    ]);
  });

  test("extracts filenames from standard git CONFLICT output and ignores unrelated errors", () => {
    const gitErr = new Error(
      "CONFLICT (content): Merge conflict in src/app.ts\nAutomatic merge failed",
    );
    expect(isMergeConflictError(gitErr)).toBe(true);
    expect(parseMergeConflictFiles(gitErr)).toEqual(["src/app.ts"]);

    const otherErr = {
      code: "conflict",
      message: "当前 worktree 没有可提交的改动。",
    };
    expect(isMergeConflictError(otherErr)).toBe(false);
    expect(parseMergeConflictFiles(otherErr)).toEqual([]);
  });
});

describe("WorktreeBar component", () => {
  test("renders nothing for non-worktree tasks and disables actions while running", () => {
    const { container, rerender } = render(
      <TooltipProvider>
        <WorktreeBar task={makeTask({ worktree: null })} />
      </TooltipProvider>,
    );
    expect(container.firstChild).toBeNull();

    rerender(
      <TooltipProvider>
        <WorktreeBar task={makeTask({ status: "running" })} />
      </TooltipProvider>,
    );
    expect(
      screen
        .getByRole("button", { name: "合并到 main" })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(
      screen.getByRole("button", { name: "提交" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(
      screen.getByRole("button", { name: "丢弃" }).hasAttribute("disabled"),
    ).toBe(true);
  });

  test("supports merge strategy selection (noFf / squash) with confirmation dialog", async () => {
    const task = makeTask();
    useTasksStore.getState().upsert(task);
    const mergeSpy = vi.spyOn(api, "worktreeMerge").mockResolvedValueOnce();
    const getSpy = vi.spyOn(api, "taskGet").mockResolvedValueOnce(task);
    const afterAction = vi.fn();

    render(
      <TooltipProvider>
        <WorktreeBar task={task} onAfterAction={afterAction} />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "合并到 main" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("braid/otp-login");

    fireEvent.click(
      within(dialog).getByRole("radio", { name: /压缩为单个提交/ }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "确认合并" }));

    await waitFor(() => {
      expect(mergeSpy).toHaveBeenCalledWith(task.id, "squash");
      expect(getSpy).toHaveBeenCalledWith(task.id);
      expect(afterAction).toHaveBeenCalledTimes(1);
    });
  });

  test("shows conflict file list and opens external editor when merge conflicts occur", async () => {
    const task = makeTask();
    const mergeSpy = vi.spyOn(api, "worktreeMerge").mockRejectedValueOnce({
      code: "conflict",
      message:
        "合并存在冲突（目标分支 main，来源分支 braid/otp-login），已安全停止且未修改源工作区。冲突文件：\n- src/auth/login.ts\n- 文档/设计 说明.md",
    });
    const editorSpy = vi
      .spyOn(api, "workspaceOpenExternal")
      .mockResolvedValueOnce();

    render(
      <TooltipProvider>
        <WorktreeBar task={task} />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "合并到 main" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "确认合并" }));

    await waitFor(() => {
      expect(mergeSpy).toHaveBeenCalledWith(task.id, "noFf");
    });

    const list = await within(dialog).findByRole("list", {
      name: "冲突文件列表",
    });
    expect(list.textContent).toContain("src/auth/login.ts");
    expect(list.textContent).toContain("文档/设计 说明.md");

    fireEvent.click(
      within(dialog).getByRole("button", { name: "在编辑器中处理" }),
    );
    await waitFor(() => {
      expect(editorSpy).toHaveBeenCalledWith(task.workspaceId, "editor");
    });
  });

  test("commits changes with custom message and discards worktree with branch option", async () => {
    const task = makeTask();
    useTasksStore.getState().upsert(task);
    const commitSpy = vi.spyOn(api, "worktreeCommit").mockResolvedValueOnce();
    const discardSpy = vi.spyOn(api, "worktreeDiscard").mockResolvedValueOnce();
    const discardedTask = makeTask({
      worktree: null,
      cwd: "D:\\proj\\Braid",
      updatedAt: task.updatedAt + 1000,
    });
    vi.spyOn(api, "taskGet")
      .mockResolvedValueOnce(task)
      .mockResolvedValueOnce(discardedTask);
    const afterAction = vi.fn();

    render(
      <TooltipProvider>
        <WorktreeBar task={task} onAfterAction={afterAction} />
      </TooltipProvider>,
    );

    // Commit flow
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    const commitDialog = await screen.findByRole("dialog");
    const textarea = within(commitDialog).getByRole<HTMLTextAreaElement>(
      "textbox",
      { name: "提交信息" },
    );
    fireEvent.change(textarea, { target: { value: "feat: 完成 OTP 登录" } });
    fireEvent.click(
      within(commitDialog).getByRole("button", { name: "确认提交" }),
    );
    await waitFor(() => {
      expect(commitSpy).toHaveBeenCalledWith(task.id, "feat: 完成 OTP 登录");
    });

    // Discard flow (toggle deleteBranch off -> passes false)
    fireEvent.click(screen.getByRole("button", { name: "丢弃" }));
    const discardDialog = await screen.findByRole("dialog");
    const branchSwitch = within(discardDialog).getByRole("switch", {
      name: "同时删除分支",
    });
    expect(branchSwitch.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(branchSwitch);
    expect(branchSwitch.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(
      within(discardDialog).getByRole("button", { name: "确认丢弃" }),
    );
    await waitFor(() => {
      expect(discardSpy).toHaveBeenCalledWith(task.id, false);
      expect(afterAction).toHaveBeenCalledTimes(2);
    });
  });

  test("initializes merge dialog strategy from settings.defaultMergeStrategy while allowing one-off overrides", async () => {
    await useSettingsStore.getState().save({ defaultMergeStrategy: "squash" });
    const task = makeTask();
    useTasksStore.getState().upsert(task);
    const mergeSpy = vi.spyOn(api, "worktreeMerge").mockResolvedValue();
    vi.spyOn(api, "taskGet").mockResolvedValue(task);

    render(
      <TooltipProvider>
        <WorktreeBar task={task} />
      </TooltipProvider>,
    );

    // Opens with squash selected by default.
    fireEvent.click(screen.getByRole("button", { name: "合并到 main" }));
    const dialog = await screen.findByRole("dialog");
    const squashRadio = within(dialog).getByRole<HTMLInputElement>("radio", {
      name: /压缩为单个提交/,
    });
    const noFfRadio = within(dialog).getByRole<HTMLInputElement>("radio", {
      name: /保留提交历史/,
    });
    expect(squashRadio.checked).toBe(true);
    expect(noFfRadio.checked).toBe(false);

    // User can temporarily override to noFf for this merge.
    fireEvent.click(noFfRadio);
    expect(noFfRadio.checked).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "确认合并" }));
    await waitFor(() => expect(mergeSpy).toHaveBeenCalledWith(task.id, "noFf"));

    // Reopening resets back to settings.defaultMergeStrategy ("squash").
    fireEvent.click(screen.getByRole("button", { name: "合并到 main" }));
    const reopened = await screen.findByRole("dialog");
    expect(
      within(reopened).getByRole<HTMLInputElement>("radio", {
        name: /压缩为单个提交/,
      }).checked,
    ).toBe(true);
    fireEvent.click(within(reopened).getByRole("button", { name: "确认合并" }));
    await waitFor(() =>
      expect(mergeSpy).toHaveBeenCalledWith(task.id, "squash"),
    );
  });
});
