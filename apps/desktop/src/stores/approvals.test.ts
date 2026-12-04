import type {
  PendingApproval,
  PermissionOption,
  Task,
  TaskEventEnvelope,
} from "@braid/protocol-ts";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ToastViewport, TooltipProvider } from "../components/ui";
import { api } from "../lib/ipc";
import {
  applyApprovalEvent,
  sortPendingApprovals,
  useApprovalsStore,
} from "./approvals";
import { useTasksStore } from "./tasks";
import { useUiStore } from "./ui";

const agyOptions: PermissionOption[] = [
  { id: "allow", label: "Allow", kind: "allowOnce" },
  { id: "deny", label: "Deny", kind: "rejectOnce" },
];

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    workspaceId: "ws-braid",
    title: "示例任务",
    provider: "agy",
    model: "gemini-4-neon",
    mode: "default",
    effort: "high",
    approvalPolicy: "ask",
    status: "running",
    unread: false,
    cwd: "D:\\proj\\Braid",
    worktree: null,
    providerSessionId: "sess-1",
    diffStats: { files: 0, additions: 0, deletions: 0 },
    pinned: false,
    archived: false,
    createdAt: 1000,
    updatedAt: 1000,
    lastEventSeq: 1,
    ...overrides,
  };
}

function makePending(
  overrides: Partial<PendingApproval> = {},
): PendingApproval {
  return {
    taskId: "task-1",
    taskTitle: "示例任务",
    provider: "agy",
    requestId: "req-1",
    title: "运行命令：pnpm test",
    detail: null,
    options: agyOptions,
    requestedAt: 1000,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  useApprovalsStore.getState().reset();
  useTasksStore.setState({ tasks: [], ready: false });
  useUiStore.setState({ view: "main", selectedTaskId: null });
  vi.restoreAllMocks();
});

describe("applyApprovalEvent & sortPendingApprovals", () => {
  test("maintains oldest-first order, deduplicates requests, and resolves cleanly", () => {
    const first = applyApprovalEvent(
      [],
      {
        taskId: "task-b",
        seq: 1,
        ts: 2000,
        turnId: "t1",
        event: {
          type: "permissionRequested",
          requestId: "r-late",
          itemId: null,
          title: "第二条",
          detail: null,
          options: agyOptions,
        },
      },
      { title: "任务 B", provider: "codex" },
    );
    expect(first.added?.requestId).toBe("r-late");
    expect(first.pending).toHaveLength(1);

    const second = applyApprovalEvent(
      first.pending,
      {
        taskId: "task-a",
        seq: 1,
        ts: 1000,
        turnId: "t1",
        event: {
          type: "permissionRequested",
          requestId: "r-early",
          itemId: null,
          title: "第一条",
          detail: null,
          options: agyOptions,
        },
      },
      { title: "任务 A", provider: "agy" },
    );
    expect(second.added?.requestId).toBe("r-early");
    expect(second.pending.map((item) => item.requestId)).toEqual([
      "r-early",
      "r-late",
    ]);

    // Re-emitting the same request updates in place without flagging as newly added.
    const duplicate = applyApprovalEvent(second.pending, {
      taskId: "task-a",
      seq: 2,
      ts: 3000,
      turnId: "t1",
      event: {
        type: "permissionRequested",
        requestId: "r-early",
        itemId: null,
        title: "第一条（更新）",
        detail: "补充说明",
        options: agyOptions,
      },
    });
    expect(duplicate.added).toBeNull();
    expect(duplicate.pending).toHaveLength(2);
    expect(duplicate.pending[0].title).toBe("第一条（更新）");
    expect(duplicate.pending[0].requestedAt).toBe(1000);

    const resolved = applyApprovalEvent(duplicate.pending, {
      taskId: "task-a",
      seq: 3,
      ts: 3100,
      turnId: "t1",
      event: {
        type: "permissionResolved",
        requestId: "r-early",
        optionId: "allow",
        byPolicy: false,
      },
    });
    expect(resolved.resolvedKeys).toEqual(["task-a:r-early"]);
    expect(resolved.pending.map((item) => item.requestId)).toEqual(["r-late"]);
  });

  test("clears only the affected task on turnCompleted or error", () => {
    const initial = sortPendingApprovals([
      makePending({ taskId: "task-a", requestId: "r1", requestedAt: 200 }),
      makePending({ taskId: "task-a", requestId: "r2", requestedAt: 300 }),
      makePending({ taskId: "task-b", requestId: "r3", requestedAt: 100 }),
    ]);

    const afterComplete = applyApprovalEvent(initial, {
      taskId: "task-a",
      seq: 5,
      ts: 400,
      turnId: "t1",
      event: {
        type: "turnCompleted",
        turnId: "t1",
        stopReason: "cancelled",
        usage: null,
        durationMs: 10,
      },
    });
    expect(afterComplete.clearedTaskId).toBe("task-a");
    expect(afterComplete.resolvedKeys).toEqual(["task-a:r1", "task-a:r2"]);
    expect(afterComplete.pending.map((item) => item.requestId)).toEqual(["r3"]);

    const afterError = applyApprovalEvent(afterComplete.pending, {
      taskId: "task-b",
      seq: 2,
      ts: 500,
      turnId: "t2",
      event: {
        type: "error",
        message: "process crashed",
        recoverable: true,
        raw: null,
      },
    });
    expect(afterError.pending).toEqual([]);
    expect(afterError.resolvedKeys).toEqual(["task-b:r3"]);
  });
});

describe("useApprovalsStore", () => {
  test("merges concurrent live events arriving while approvalListPending is in flight", async () => {
    let resolvePendingList!: (items: PendingApproval[]) => void;
    const listPromise = new Promise<PendingApproval[]>((resolve) => {
      resolvePendingList = resolve;
    });

    let emitEvent!: (envelope: TaskEventEnvelope) => void;
    const unsubscribe = vi.fn();

    vi.spyOn(api, "approvalListPending").mockReturnValueOnce(listPromise);
    vi.spyOn(api, "onTaskEvent").mockImplementation((cb) => {
      emitEvent = cb;
      return unsubscribe;
    });

    useTasksStore.setState({
      tasks: [
        makeTask({ id: "task-1", title: "任务一" }),
        makeTask({ id: "task-2", title: "任务二" }),
      ],
      ready: true,
    });
    useUiStore.setState({ view: "main", selectedTaskId: "task-2" });

    const disconnect = useApprovalsStore.getState().connect();

    // While the initial snapshot is still pending, task-1's r1 is resolved and task-2 gets r2.
    emitEvent({
      taskId: "task-1",
      seq: 4,
      ts: 2000,
      turnId: "t1",
      event: {
        type: "permissionResolved",
        requestId: "r1",
        optionId: "allow",
        byPolicy: false,
      },
    });
    emitEvent({
      taskId: "task-2",
      seq: 2,
      ts: 2500,
      turnId: "t2",
      event: {
        type: "permissionRequested",
        requestId: "r2",
        itemId: null,
        title: "执行新命令",
        detail: null,
        options: agyOptions,
      },
    });

    // Now the stale snapshot returns r1 (already resolved) and r0 (still pending).
    resolvePendingList([
      makePending({ taskId: "task-1", requestId: "r0", requestedAt: 1000 }),
      makePending({ taskId: "task-1", requestId: "r1", requestedAt: 1500 }),
    ]);

    await waitFor(() => expect(useApprovalsStore.getState().ready).toBe(true));

    expect(
      useApprovalsStore
        .getState()
        .pending.map((item) => `${item.taskId}:${item.requestId}`),
    ).toEqual(["task-1:r0", "task-2:r2"]);

    disconnect();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  test("shows an approval toast only when away from that task and dismisses it on resolution", async () => {
    let emitEvent!: (envelope: TaskEventEnvelope) => void;
    vi.spyOn(api, "approvalListPending").mockResolvedValue([]);
    vi.spyOn(api, "onTaskEvent").mockImplementation((cb) => {
      emitEvent = cb;
      return () => undefined;
    });

    useTasksStore.setState({
      tasks: [
        makeTask({ id: "task-current", title: "当前任务" }),
        makeTask({ id: "task-bg", title: "后台任务" }),
        makeTask({
          id: "task-auto",
          title: "全自动任务",
          approvalPolicy: "fullAuto",
        }),
      ],
      ready: true,
    });
    useUiStore.setState({ view: "main", selectedTaskId: "task-current" });

    render(createElement(TooltipProvider, null, createElement(ToastViewport)));
    const disconnect = useApprovalsStore.getState().connect();
    await waitFor(() => expect(useApprovalsStore.getState().ready).toBe(true));

    // Current task approval does not raise a toast.
    act(() => {
      emitEvent({
        taskId: "task-current",
        seq: 1,
        ts: 1000,
        turnId: "t1",
        event: {
          type: "permissionRequested",
          requestId: "r-current",
          itemId: null,
          title: "当前任务命令",
          detail: null,
          options: agyOptions,
        },
      });
    });
    expect(screen.queryByText(/当前任务命令/)).toBeNull();

    // Background task approval raises an approval-tone toast.
    act(() => {
      emitEvent({
        taskId: "task-bg",
        seq: 1,
        ts: 1100,
        turnId: "t1",
        event: {
          type: "permissionRequested",
          requestId: "r-bg",
          itemId: null,
          title: "后台任务命令",
          detail: null,
          options: agyOptions,
        },
      });
    });
    const toastNode = screen
      .getByText(/后台任务：后台任务命令/)
      .closest(".ui-toast");
    expect(toastNode?.getAttribute("data-tone")).toBe("approval");

    // Resolving that approval dismisses its toast automatically.
    act(() => {
      emitEvent({
        taskId: "task-bg",
        seq: 2,
        ts: 1200,
        turnId: "t1",
        event: {
          type: "permissionResolved",
          requestId: "r-bg",
          optionId: "allow",
          byPolicy: false,
        },
      });
    });
    expect(screen.queryByText(/后台任务命令/)).toBeNull();

    // Policy auto-approval (requested immediately followed by resolved byPolicy) leaves no toast.
    act(() => {
      emitEvent({
        taskId: "task-auto",
        seq: 1,
        ts: 1300,
        turnId: "t1",
        event: {
          type: "permissionRequested",
          requestId: "r-auto",
          itemId: null,
          title: "策略自动命令",
          detail: null,
          options: agyOptions,
        },
      });
      emitEvent({
        taskId: "task-auto",
        seq: 2,
        ts: 1301,
        turnId: "t1",
        event: {
          type: "permissionResolved",
          requestId: "r-auto",
          optionId: "allow",
          byPolicy: true,
        },
      });
    });
    expect(screen.queryByText(/策略自动命令/)).toBeNull();
    expect(useApprovalsStore.getState().pending).toHaveLength(1);

    disconnect();
  });

  test("removes pending approvals when their task is deleted and clears responding state on failure", async () => {
    vi.spyOn(api, "approvalListPending").mockResolvedValue([
      makePending({ taskId: "task-1", requestId: "r1" }),
    ]);
    vi.spyOn(api, "onTaskEvent").mockReturnValue(() => undefined);
    const respondSpy = vi
      .spyOn(api, "approvalRespond")
      .mockRejectedValueOnce(new Error("bridge disconnected"));

    useTasksStore.setState({
      tasks: [makeTask({ id: "task-1", title: "初始标题" })],
      ready: true,
    });

    const disconnect = useApprovalsStore.getState().connect();
    await waitFor(() =>
      expect(useApprovalsStore.getState().pending).toHaveLength(1),
    );

    await expect(
      useApprovalsStore.getState().respond("task-1", "r1", "allow"),
    ).rejects.toThrow("bridge disconnected");
    expect(respondSpy).toHaveBeenCalledWith("task-1", "r1", "allow");
    expect(useApprovalsStore.getState().responding).toEqual({});

    // Title updates sync into pending items.
    useTasksStore.setState({
      tasks: [makeTask({ id: "task-1", title: "更新后的标题" })],
    });
    expect(useApprovalsStore.getState().pending[0].taskTitle).toBe(
      "更新后的标题",
    );

    // Deleting the task removes its stale pending approval.
    useTasksStore.setState({ tasks: [] });
    expect(useApprovalsStore.getState().pending).toEqual([]);

    disconnect();
  });
});
