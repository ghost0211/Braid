import type { TaskStatus } from "@braid/protocol-ts";
import { afterEach, expect, test, vi } from "vitest";
import { api } from "../../lib/ipc";
import { useQueueStore } from "../../stores/queue";
import { useTasksStore } from "../../stores/tasks";
import { emptyDraft } from "./prompt";

afterEach(() => {
  useTasksStore.setState({ tasks: [] });
  vi.restoreAllMocks();
});

async function seed(status: TaskStatus) {
  const task = await api.taskGet("task-idle-unread");
  useTasksStore.setState({ tasks: [{ ...task, status }] });
  return task.id;
}

function status(id: string, next: TaskStatus, advance = 1) {
  useTasksStore.setState(({ tasks }) => ({
    tasks: tasks.map((task) =>
      task.id === id
        ? { ...task, status: next, lastEventSeq: task.lastEventSeq + advance }
        : task,
    ),
  }));
}

test("queues during active turns, pauses for head edits, and drains FIFO on idle", async () => {
  const id = await seed("running");
  const send = vi.spyOn(api, "taskPrompt").mockResolvedValue("turn-1");
  const { enqueue, beginEdit, endEdit, remove } = useQueueStore.getState();
  expect(enqueue(id, { ...emptyDraft, text: "第一条" })).toBe(true);
  enqueue(id, { ...emptyDraft, text: "第二条" });
  enqueue(id, { ...emptyDraft, text: "删除" });
  const items = useQueueStore.getState().queues[id]?.items ?? [];
  const [first, , last] = items;
  beginEdit(id, first.id);
  remove(id, last.id);
  status(id, "awaitingApproval");
  status(id, "idle");
  expect(send).not.toHaveBeenCalled();
  endEdit(id, { ...emptyDraft, text: "编辑后" });
  await vi.waitFor(() =>
    expect(useQueueStore.getState().queues[id]?.items).toHaveLength(1),
  );
  expect(send).toHaveBeenCalledExactlyOnceWith(id, [
    { text: { text: "编辑后" } },
  ]);
  status(id, "idle", 0);
  expect(send).toHaveBeenCalledTimes(1);
  status(id, "running");
  status(id, "idle");
  await vi.waitFor(() =>
    expect(useQueueStore.getState().queues[id]).toBeUndefined(),
  );
  expect(send).toHaveBeenNthCalledWith(2, id, [{ text: { text: "第二条" } }]);
});

test("retains a failed send for retry and never starts two sends for the same task", async () => {
  const id = await seed("idle");
  let reject!: (reason: Error) => void;
  const send = vi
    .spyOn(api, "taskPrompt")
    .mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    )
    .mockResolvedValue("turn-2");
  const { enqueue, retry } = useQueueStore.getState();
  enqueue(id, { ...emptyDraft, text: "要重试" });
  enqueue(id, { ...emptyDraft, text: "之后发送" });
  expect(send).toHaveBeenCalledTimes(1);
  reject(new Error("暂时无法发送"));
  await vi.waitFor(() =>
    expect(useQueueStore.getState().queues[id]?.error).toBe("暂时无法发送"),
  );
  status(id, "idle");
  expect(send).toHaveBeenCalledTimes(1);
  retry(id);
  await vi.waitFor(() =>
    expect(useQueueStore.getState().queues[id]?.items).toHaveLength(1),
  );
  expect(send).toHaveBeenNthCalledWith(2, id, [{ text: { text: "要重试" } }]);
});

test("directly sends an idle prompt without creating a queue entry", async () => {
  const id = await seed("idle");
  let finish!: (turnId: string) => void;
  const send = vi.spyOn(api, "taskPrompt").mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const draft = { ...emptyDraft, text: "空闲直发" };
  const pending = useQueueStore.getState().sendDirect(id, draft);
  expect(useQueueStore.getState().direct[id]).toBe(true);
  expect(useQueueStore.getState().queues[id]).toBeUndefined();
  expect(await useQueueStore.getState().sendDirect(id, draft)).toBe(false);
  expect(send).toHaveBeenCalledExactlyOnceWith(id, [
    { text: { text: draft.text } },
  ]);
  finish("turn-direct");
  expect(await pending).toBe(true);
  expect(useQueueStore.getState().direct[id]).toBeUndefined();
  expect(useQueueStore.getState().queues[id]).toBeUndefined();
});
