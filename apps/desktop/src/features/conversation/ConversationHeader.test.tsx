import type { Task } from "@braid/protocol-ts";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { ConversationHeader } from "./ConversationHeader";

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-header-wt",
    workspaceId: "ws-braid",
    title: "隔离分支任务",
    provider: "agy",
    model: "gemini-4-neon",
    mode: "default",
    effort: "medium",
    approvalPolicy: "ask",
    status: "idle",
    unread: false,
    cwd: "C:\\Users\\demo\\AppData\\Local\\Braid\\worktrees\\中文 仓库-12ab34cd\\fix-login",
    worktree: {
      path: "C:\\Users\\demo\\AppData\\Local\\Braid\\worktrees\\中文 仓库-12ab34cd\\fix-login",
      branch: "braid/fix-login",
      baseBranch: "main",
      baseCommit: "98765432abcdef00",
    },
    providerSessionId: "sess-wt",
    diffStats: { files: 0, additions: 0, deletions: 0 },
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    lastEventSeq: 0,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ConversationHeader worktree capsule", () => {
  test("displays worktree branch badge, details popover, and opens Changes panel", async () => {
    const task = makeTask();
    useTasksStore.getState().upsert(task);
    vi.spyOn(api, "providerModels").mockResolvedValue([]);
    vi.spyOn(api, "gitStatus").mockResolvedValue({
      branch: "braid/fix-login",
      ahead: 1,
      behind: 0,
      changed: 0,
      untracked: 0,
      isWorktree: true,
    });

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );

    const capsule = await screen.findByRole("button", {
      name: "Worktree 分支 braid/fix-login",
    });
    expect(capsule.getAttribute("data-worktree")).toBe("true");
    expect(capsule.textContent).toContain("WT");

    fireEvent.click(capsule);

    expect(await screen.findByText("独立 Git Worktree")).toBeTruthy();
    expect(screen.getByText("main")).toBeTruthy();
    expect(screen.getByText("98765432")).toBeTruthy();
    expect(screen.getByText(task.worktree?.path ?? "")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "合并与管理" }));
    await waitFor(() => {
      expect(useUiStore.getState().rightTab).toBe("changes");
      expect(useUiStore.getState().rightPanelOpen).toBe(true);
    });
  });

  test("renders plain branch chip without worktree trigger for normal tasks", async () => {
    const normalTask = makeTask({
      id: "task-header-plain",
      cwd: "D:\\proj\\Braid",
      worktree: null,
    });
    useTasksStore.getState().upsert(normalTask);
    vi.spyOn(api, "providerModels").mockResolvedValue([]);
    vi.spyOn(api, "gitStatus").mockResolvedValue({
      branch: "main",
      ahead: 0,
      behind: 0,
      changed: 0,
      untracked: 0,
      isWorktree: false,
    });

    render(
      <TooltipProvider>
        <ConversationHeader taskId={normalTask.id} />
      </TooltipProvider>,
    );

    expect(await screen.findByText("main")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Worktree 分支/ })).toBeNull();
  });
});
