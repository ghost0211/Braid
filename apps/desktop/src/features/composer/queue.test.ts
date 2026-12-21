import type { TaskStatus } from "@braid/protocol-ts";
import { afterEach, expect, test, vi } from "vitest";
import { api } from "../../lib/ipc";
import { useQueueStore } from "../../stores/queue";
import {
  MAX_PERSISTED_ITEM_BYTES,
  restoreQueues,
} from "../../stores/queue-storage";
import { useTasksStore } from "../../stores/tasks";
import { emptyDraft } from "./prompt";

afterEach(() => {
  useTasksStore.setState({ tasks: [], ready: true });
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

async function seed(status: TaskStatus) {
  const task = await api.taskGet("task-idle-unread");
  useTasksStore.setState({ tasks: [{ ...task, status }], ready: true });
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

test("restores edits and attachments paused, even during partial task loading", async () => {
  const id = await seed("running");
  const send = vi.spyOn(api, "taskPrompt").mockResolvedValue("turn");
  const { enqueue, beginEdit, endEdit, resume } = useQueueStore.getState();
  const draft = {
    text: "编辑后的正文",
    files: [{ id: "file", path: "D:/工作区/文件 A.txt", name: "文件 A.txt" }],
    images: [
      {
        id: "image",
        name: "截图.png",
        mimeType: "image/png",
        dataBase64: "YWJj",
      },
    ],
  };
  enqueue(id, { ...emptyDraft, text: "初稿" });
  enqueue(id, { ...emptyDraft, text: "第二条" });
  const queue = useQueueStore.getState().queues[id];
  beginEdit(id, queue?.items[0].id ?? "");
  endEdit(id, draft);
  beginEdit(id, queue?.items[1].id ?? "");
  const [task] = useTasksStore.getState().tasks;
  useQueueStore.setState({ queues: restoreQueues() });
  useTasksStore.setState({ tasks: [], ready: false });
  useTasksStore.getState().upsert({ ...task, id: "other" });
  expect(restoreQueues()[id]?.items).toHaveLength(2);
  useTasksStore.setState({ tasks: [{ ...task, status: "idle" }], ready: true });
  expect(useQueueStore.getState().queues[id]?.editingId).toBeUndefined();
  expect(useQueueStore.getState().queues[id]?.paused).toBe("restored");
  expect(useQueueStore.getState().queues[id]?.items[0].draft).toEqual(draft);
  enqueue(id, { ...emptyDraft, text: "新输入" });
  status(id, "idle");
  expect(send).not.toHaveBeenCalled();
  resume(id);
  await vi.waitFor(() =>
    expect(restoreQueues()[id]?.items.map((item) => item.draft.text)).toEqual([
      "第二条",
      "新输入",
    ]),
  );
  expect(send).toHaveBeenCalledExactlyOnceWith(id, [
    { text: { text: draft.text } },
    { fileRef: { path: draft.files[0].path, range: null } },
    { image: { mimeType: "image/png", dataBase64: "YWJj" } },
  ]);
});

test("restored in-flight messages require confirmation and removal never sends the next item", async () => {
  const id = await seed("running");
  let resolve!: (turn: string) => void;
  const send = vi.spyOn(api, "taskPrompt").mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const { enqueue, remove, discard } = useQueueStore.getState();
  enqueue(id, { ...emptyDraft, text: "可能已送达" });
  enqueue(id, { ...emptyDraft, text: "待发送" });
  status(id, "idle");
  expect(send).toHaveBeenCalledTimes(1);
  const queues = restoreQueues();
  expect(queues[id]?.paused).toBe("unconfirmed");
  useQueueStore.setState({ queues });
  resolve("late-turn");
  await vi.waitFor(() =>
    expect(useQueueStore.getState().queues[id]?.items).toHaveLength(2),
  );
  status(id, "idle");
  remove(id, queues[id]?.items[0].id ?? "");
  status(id, "idle");
  expect(restoreQueues()[id]?.items).toHaveLength(1);
  expect(send).toHaveBeenCalledTimes(1);
  discard(id);
  expect(restoreQueues()[id]).toBeUndefined();
  expect(useQueueStore.getState().queues[id]).toBeUndefined();
});

test("timeout pauses without automatic replay and a late receipt cannot affect a retry", async () => {
  const id = await seed("idle");
  vi.useFakeTimers();
  let late!: (id: string) => void;
  let current!: (id: string) => void;
  const send = vi
    .spyOn(api, "taskPrompt")
    .mockReturnValueOnce(
      new Promise((done) => {
        late = done;
      }),
    )
    .mockReturnValueOnce(
      new Promise((done) => {
        current = done;
      }),
    );
  const { enqueue, resume } = useQueueStore.getState();
  enqueue(id, { ...emptyDraft, text: "慢请求" });
  await vi.advanceTimersByTimeAsync(60_000);
  status(id, "idle");
  expect(useQueueStore.getState().queues[id]?.paused).toBe("unconfirmed");
  expect(restoreQueues()[id]?.paused).toBe("unconfirmed");
  expect(send).toHaveBeenCalledTimes(1);
  resume(id);
  late("late");
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledTimes(2);
  expect(useQueueStore.getState().queues[id]?.sendingId).toBeTruthy();
  current("now");
  await vi.advanceTimersByTimeAsync(0);
  expect(restoreQueues()[id]).toBeUndefined();
});

test("does not let a new prompt jump the queue after a failed or cancelled turn", async () => {
  const id = await seed("running");
  const send = vi.spyOn(api, "taskPrompt").mockResolvedValue("next");
  const { enqueue, resume } = useQueueStore.getState();
  enqueue(id, { ...emptyDraft, text: "队首" });
  status(id, "failed");
  enqueue(id, { ...emptyDraft, text: "队尾" });
  status(id, "cancelled");
  status(id, "idle");
  expect(send).not.toHaveBeenCalled();
  resume(id);
  expect(send).toHaveBeenCalledExactlyOnceWith(id, [
    { text: { text: "队首" } },
  ]);
  await vi.waitFor(() =>
    expect(restoreQueues()[id]?.items[0].draft.text).toBe("队尾"),
  );
});

test("only prunes deleted tasks once ready, and ignores corrupt local records", async () => {
  const id = await seed("running");
  const [task] = useTasksStore.getState().tasks;
  useTasksStore.getState().upsert({ ...task, id: "other" });
  const { enqueue } = useQueueStore.getState();
  enqueue(id, { ...emptyDraft, text: "有效" });
  enqueue("other", { ...emptyDraft, text: "任务已删" });
  localStorage.setItem("braid-prompt-queue-v1:broken", "{");
  localStorage.setItem(
    "braid-prompt-queue-v1:invalid",
    JSON.stringify({ taskId: id, order: 3, draft: { text: "", images: [{}] } }),
  );
  localStorage.setItem("unrelated", "raw");
  useQueueStore.setState({ queues: restoreQueues() });
  useTasksStore.setState({ tasks: [task], ready: false });
  expect(restoreQueues().other?.items).toHaveLength(1);
  useTasksStore.setState({ ready: true });
  expect(restoreQueues().other).toBeUndefined();
  expect(restoreQueues()[id]?.items).toHaveLength(1);
  expect(localStorage.getItem("unrelated")).toBe("raw");
});

test("quota fallback retains entire unsaved messages without evicting existing ones", async () => {
  const id = await seed("running");
  const { enqueue, beginEdit, endEdit } = useQueueStore.getState();
  enqueue(id, { ...emptyDraft, text: "已保存" });
  const write = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
  const draft = {
    text: "大图片",
    images: [
      { id: "1", name: "附件.png", mimeType: "image/png", dataBase64: "aW1n" },
    ],
  };
  expect(enqueue(id, draft)).toBe(true);
  await Promise.resolve();
  const queue = useQueueStore.getState().queues[id];
  expect(queue?.items[1]).toMatchObject({ memoryOnly: true, draft });
  expect(restoreQueues()[id]?.items.map((item) => item.draft.text)).toEqual([
    "已保存",
  ]);
  write.mockRestore();
  beginEdit(id, queue?.items[1].id ?? "");
  endEdit(id, draft);
  expect(restoreQueues()[id]?.items[1].draft).toEqual(draft);
});

test("retries transient storage failures after the accepted draft is cleared", async () => {
  const id = await seed("running");
  vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  useQueueStore.getState().enqueue(id, { ...emptyDraft, text: "双份草稿" });
  await Promise.resolve();
  expect(restoreQueues()[id]?.items).toHaveLength(1);
  expect(useQueueStore.getState().queues[id]?.items[0].memoryOnly).toBeFalsy();
});

test("prunes archived tasks on load, live archive, and after an in-flight request completes", async () => {
  const id = await seed("running");
  const [base] = useTasksStore.getState().tasks;
  useTasksStore.setState({
    tasks: [
      base,
      { ...base, id: "arch-boot", status: "running", archived: false },
      { ...base, id: "arch-live", status: "running", archived: false },
      { ...base, id: "arch-inflight", status: "idle", archived: false },
    ],
    ready: true,
  });

  const { enqueue } = useQueueStore.getState();
  enqueue("arch-boot", { ...emptyDraft, text: "启动时已归档" });
  enqueue("arch-live", { ...emptyDraft, text: "运行中归档" });

  // Cold start: ready=false keeps restored queue until task list finishes loading.
  useQueueStore.setState({ queues: restoreQueues() });
  useTasksStore.setState({
    tasks: [{ ...base, id: "arch-boot", archived: true }],
    ready: false,
  });
  // Task already known to be archived is cleaned up cleanly.
  expect(useQueueStore.getState().queues["arch-boot"]).toBeUndefined();
  expect(restoreQueues()["arch-boot"]).toBeUndefined();
  // Task not yet in partial list stays intact until ready=true.
  expect(restoreQueues()["arch-live"]?.items).toHaveLength(1);

  // Finish loading with arch-live still active, then archive it live.
  useTasksStore.setState({
    tasks: [
      base,
      { ...base, id: "arch-live", status: "running", archived: false },
      { ...base, id: "arch-inflight", status: "idle", archived: false },
    ],
    ready: true,
  });
  expect(useQueueStore.getState().queues["arch-live"]?.items).toHaveLength(1);
  useTasksStore.setState(({ tasks }) => ({
    tasks: tasks.map((task) =>
      task.id === "arch-live" ? { ...task, archived: true } : task,
    ),
  }));
  expect(useQueueStore.getState().queues["arch-live"]).toBeUndefined();
  expect(restoreQueues()["arch-live"]).toBeUndefined();

  // Archiving a task while a message is in-flight waits for settlement, then prunes remaining items.
  let finish!: (turnId: string) => void;
  vi.spyOn(api, "taskPrompt").mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  enqueue("arch-inflight", { ...emptyDraft, text: "发送中" });
  enqueue("arch-inflight", { ...emptyDraft, text: "后续丢弃" });
  expect(
    useQueueStore.getState().queues["arch-inflight"]?.sendingId,
  ).toBeTruthy();
  useTasksStore.setState(({ tasks }) => ({
    tasks: tasks.map((task) =>
      task.id === "arch-inflight" ? { ...task, archived: true } : task,
    ),
  }));
  expect(
    useQueueStore.getState().queues["arch-inflight"]?.sendingId,
  ).toBeTruthy();
  finish("turn-done");
  await vi.waitFor(() =>
    expect(useQueueStore.getState().queues["arch-inflight"]).toBeUndefined(),
  );
  expect(restoreQueues()["arch-inflight"]).toBeUndefined();
  expect(useQueueStore.getState().queues[id]).toBeUndefined();
});

test("keeps oversized attachments memory-only without evicting sibling items and persists again after shrinking", async () => {
  const id = await seed("running");
  const { enqueue, beginEdit, endEdit } = useQueueStore.getState();
  enqueue(id, { ...emptyDraft, text: "保留的小消息" });

  const hugeBase64 = "A".repeat(MAX_PERSISTED_ITEM_BYTES + 64);
  const oversizedDraft = {
    text: "超大截图消息",
    images: [
      {
        id: "huge-img",
        name: "huge.png",
        mimeType: "image/png",
        dataBase64: hugeBase64,
      },
    ],
  };

  expect(enqueue(id, oversizedDraft)).toBe(true);
  await Promise.resolve();

  const queue = useQueueStore.getState().queues[id];
  expect(queue?.items).toHaveLength(2);
  expect(queue?.items[0].memoryOnly).toBeUndefined();
  expect(queue?.items[1]).toMatchObject({
    memoryOnly: true,
    draft: oversizedDraft,
  });
  // Existing small item remains persisted; oversized item is not written.
  expect(restoreQueues()[id]?.items.map((item) => item.draft.text)).toEqual([
    "保留的小消息",
  ]);

  // Editing an already-persisted item to exceed the cap removes its stale copy so restart won't resurrect old text.
  const firstId = queue?.items[0].id ?? "";
  beginEdit(id, firstId);
  endEdit(id, oversizedDraft);
  expect(useQueueStore.getState().queues[id]?.items[0].memoryOnly).toBe(true);
  expect(restoreQueues()[id]).toBeUndefined();

  // Shrinking the item back below the cap persists it cleanly and clears memoryOnly.
  beginEdit(id, firstId);
  endEdit(id, { ...emptyDraft, text: "已移除大图的正文" });
  expect(
    useQueueStore.getState().queues[id]?.items[0].memoryOnly,
  ).toBeUndefined();
  expect(restoreQueues()[id]?.items.map((item) => item.draft.text)).toEqual([
    "已移除大图的正文",
  ]);
});

test("removes corrupt/empty/invalid-attachment records safely without skipping valid siblings or crashing on storage denial", async () => {
  const id = await seed("running");
  localStorage.setItem("braid-prompt-queue-v1:", '{"taskId":"x","order":0}');
  localStorage.setItem("braid-prompt-queue-v1:empty", "");
  localStorage.setItem("braid-prompt-queue-v1:null-json", "null");
  localStorage.setItem("braid-prompt-queue-v1:array-json", "[1,2]");
  localStorage.setItem(
    "braid-prompt-queue-v1:bad-image",
    JSON.stringify({
      taskId: id,
      order: 0,
      draft: {
        text: "",
        images: [
          { id: "1", name: "a.png", mimeType: "image/png", dataBase64: "" },
        ],
      },
    }),
  );
  localStorage.setItem(
    "braid-prompt-queue-v1:bad-file",
    JSON.stringify({
      taskId: id,
      order: 1,
      draft: {
        text: "",
        images: [],
        files: [{ id: "f1", name: "a.txt", path: "" }],
      },
    }),
  );
  localStorage.setItem(
    "braid-prompt-queue-v1:valid-2",
    JSON.stringify({
      taskId: id,
      order: 2,
      createdAt: 200,
      draft: { text: "有效第二条", images: [] },
      sending: 0,
    }),
  );
  localStorage.setItem(
    "braid-prompt-queue-v1:valid-1",
    JSON.stringify({
      taskId: id,
      order: 1,
      createdAt: 100,
      draft: { text: "有效第一条", images: [] },
      sending: 0,
    }),
  );
  localStorage.setItem("braid-appearance", '{"theme":"dark"}');

  const restored = restoreQueues();
  expect(restored[id]?.paused).toBe("restored");
  expect(restored[id]?.items.map((item) => item.draft.text)).toEqual([
    "有效第一条",
    "有效第二条",
  ]);
  expect(restored[id]?.items.map((item) => item.createdAt)).toEqual([100, 200]);
  expect(localStorage.getItem("braid-prompt-queue-v1:empty")).toBeNull();
  expect(localStorage.getItem("braid-prompt-queue-v1:null-json")).toBeNull();
  expect(localStorage.getItem("braid-prompt-queue-v1:array-json")).toBeNull();
  expect(localStorage.getItem("braid-prompt-queue-v1:bad-image")).toBeNull();
  expect(localStorage.getItem("braid-prompt-queue-v1:bad-file")).toBeNull();
  expect(localStorage.getItem("braid-appearance")).toBe('{"theme":"dark"}');

  // Complete storage denial never throws on restore or enqueue.
  vi.spyOn(Storage.prototype, "key").mockImplementation(() => {
    throw new DOMException("denied", "SecurityError");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("denied", "SecurityError");
  });
  expect(restoreQueues()).toEqual({});
  expect(
    useQueueStore.getState().enqueue(id, { ...emptyDraft, text: "无存储降级" }),
  ).toBe(true);
  expect(useQueueStore.getState().queues[id]?.items[0].memoryOnly).toBe(true);
});

test("unrelated task updates do not re-pause a manually resumed failed task, and discarding a failed head continues FIFO", async () => {
  const id = await seed("running");
  const [base] = useTasksStore.getState().tasks;
  useTasksStore.setState({
    tasks: [base, { ...base, id: "other-task", status: "running" }],
    ready: true,
  });

  let finishFirst!: (turnId: string) => void;
  const send = vi
    .spyOn(api, "taskPrompt")
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finishFirst = resolve;
      }),
    )
    .mockRejectedValueOnce(new Error("发送报错"))
    .mockResolvedValueOnce("turn-3");

  const { enqueue, resume, remove } = useQueueStore.getState();
  enqueue(id, { ...emptyDraft, text: "第一条" });
  enqueue(id, { ...emptyDraft, text: "第二条会失败" });
  enqueue(id, { ...emptyDraft, text: "第三条顺序继续" });

  status(id, "failed");
  expect(useQueueStore.getState().queues[id]?.paused).toBe("interrupted");

  // User manually resumes on failed task; while taskPrompt is in-flight, another task updates.
  resume(id);
  expect(useQueueStore.getState().queues[id]?.paused).toBeUndefined();
  expect(useQueueStore.getState().queues[id]?.sendingId).toBeTruthy();

  status("other-task", "idle");
  expect(useQueueStore.getState().queues[id]?.paused).toBeUndefined();

  finishFirst("turn-1");
  await vi.waitFor(() =>
    expect(useQueueStore.getState().queues[id]?.items).toHaveLength(2),
  );
  expect(useQueueStore.getState().queues[id]?.paused).toBeUndefined();

  // Advancing to idle dispatches item #2 which fails.
  status(id, "running");
  status(id, "idle");
  await vi.waitFor(() =>
    expect(useQueueStore.getState().queues[id]?.error).toBe("发送报错"),
  );
  expect(send).toHaveBeenCalledTimes(2);

  // Discarding the failed head item cleanly removes it and continues FIFO with item #3.
  const failedHead = useQueueStore.getState().queues[id]?.items[0];
  if (!failedHead) throw new Error("Expected failed head item");
  remove(id, failedHead.id);
  await vi.waitFor(() =>
    expect(useQueueStore.getState().queues[id]).toBeUndefined(),
  );
  expect(send).toHaveBeenNthCalledWith(3, id, [
    { text: { text: "第三条顺序继续" } },
  ]);
});
