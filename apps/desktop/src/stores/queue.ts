import type { Task, TaskId } from "@braid/protocol-ts";
import { ulid } from "ulid";
import { create } from "zustand";
import {
  buildPrompt,
  hasPrompt,
  type PromptDraft,
  promptError,
} from "../features/composer/prompt";
import { api } from "../lib/ipc";
import { useTasksStore } from "./tasks";

export interface QueuedPrompt {
  id: string;
  draft: PromptDraft;
}

interface TaskQueue {
  items: readonly QueuedPrompt[];
  editingId?: string;
  sendingId?: string;
  error?: string;
}

interface QueueState {
  queues: Partial<Record<TaskId, TaskQueue>>;
  direct: Partial<Record<TaskId, boolean>>;
  sendDirect: (taskId: TaskId, draft: PromptDraft) => Promise<boolean>;
  enqueue: (taskId: TaskId, draft: PromptDraft) => boolean;
  beginEdit: (taskId: TaskId, id: string) => void;
  endEdit: (taskId: TaskId, draft?: PromptDraft) => void;
  remove: (taskId: TaskId, id: string) => void;
  retry: (taskId: TaskId) => void;
}

function currentTask(taskId: TaskId) {
  return useTasksStore.getState().tasks.find((task) => task.id === taskId);
}

/** Whether the current task can accept a prompt immediately. */
export function canPrompt(status: Task["status"]): boolean {
  return (
    status === "idle" ||
    status === "cancelled" ||
    status === "disconnected" ||
    status === "failed"
  );
}

/** Pending prompts, shared by all task views for the lifetime of the shell. */
export const useQueueStore = create<QueueState>((set, get) => {
  const acceptedAfter = new Map<TaskId, number>();

  function write(taskId: TaskId, queue?: TaskQueue) {
    set(({ queues }) => {
      const next = { ...queues };
      if (queue?.items.length) next[taskId] = queue;
      else delete next[taskId];
      return { queues: next };
    });
  }

  async function dispatch(taskId: TaskId, manual = false) {
    const task = currentTask(taskId);
    const queue = get().queues[taskId];
    const head = queue?.items[0];
    if (
      !task ||
      task.archived ||
      !queue ||
      !head ||
      queue.error ||
      queue.sendingId ||
      get().direct[taskId] ||
      queue.editingId === head.id ||
      !(manual ? canPrompt(task.status) : task.status === "idle") ||
      task.lastEventSeq <= (acceptedAfter.get(taskId) ?? -1)
    )
      return;

    write(taskId, { ...queue, sendingId: head.id });
    let error: string | undefined;
    try {
      await api.taskPrompt(taskId, buildPrompt(head.draft));
    } catch (failure) {
      error = promptError(failure);
    }

    const latest = get().queues[taskId];
    if (latest?.sendingId !== head.id) return;
    // The IPC response may arrive before the task update. Hold the next send
    // until the task is eligible and its event sequence has advanced.
    if (error === undefined) acceptedAfter.set(taskId, task.lastEventSeq);
    write(taskId, {
      ...latest,
      items: error === undefined ? latest.items.slice(1) : latest.items,
      sendingId: undefined,
      error,
    });
    if (error === undefined) void dispatch(taskId);
  }

  useTasksStore.subscribe(({ tasks }, previous) => {
    if (tasks === previous.tasks) return;
    const live = new Map(tasks.map((task) => [task.id, task]));
    for (const [taskId, seq] of acceptedAfter) {
      const task = live.get(taskId);
      if (
        !task ||
        (canPrompt(task.status) && task.lastEventSeq > seq) ||
        task.lastEventSeq <
          (previous.tasks.find(({ id }) => id === taskId)?.lastEventSeq ?? 0)
      )
        acceptedAfter.delete(taskId);
    }
    for (const taskId of Object.keys(get().queues)) {
      const task = live.get(taskId);
      if (!task) write(taskId);
      else if (task.status === "idle") void dispatch(task.id);
    }
  });

  return {
    queues: {},
    direct: {},
    sendDirect: async (taskId, draft) => {
      const task = currentTask(taskId);
      if (
        !task ||
        task.archived ||
        !canPrompt(task.status) ||
        get().queues[taskId] ||
        get().direct[taskId] ||
        !hasPrompt(draft) ||
        task.lastEventSeq <= (acceptedAfter.get(taskId) ?? -1)
      )
        return false;
      set(({ direct }) => ({ direct: { ...direct, [taskId]: true } }));
      try {
        await api.taskPrompt(taskId, buildPrompt(draft));
        acceptedAfter.set(taskId, task.lastEventSeq);
        return true;
      } finally {
        set(({ direct }) => {
          const next = { ...direct };
          delete next[taskId];
          return { direct: next };
        });
        void dispatch(taskId);
      }
    },
    enqueue: (taskId, draft) => {
      const task = currentTask(taskId);
      if (!task || task.archived || !hasPrompt(draft)) return false;
      const queue = get().queues[taskId];
      const item = { id: ulid(), draft };
      const pending = queue?.items ?? [];
      const resume = task.status === "failed" && !queue?.sendingId;
      write(taskId, {
        ...queue,
        error: resume ? undefined : queue?.error,
        items: resume ? [item, ...pending] : [...pending, item],
      });
      void dispatch(taskId, true);
      return true;
    },
    beginEdit: (taskId, id) => {
      const queue = get().queues[taskId];
      if (
        !queue?.editingId &&
        queue?.sendingId !== id &&
        queue?.items.some((item) => item.id === id)
      )
        write(taskId, { ...queue, editingId: id });
    },
    endEdit: (taskId, draft) => {
      const queue = get().queues[taskId];
      if (!queue?.editingId || (draft && !hasPrompt(draft))) return;
      write(taskId, {
        ...queue,
        editingId: undefined,
        items: draft
          ? queue.items.map((item) =>
              item.id === queue.editingId ? { ...item, draft } : item,
            )
          : queue.items,
        error:
          draft && queue.items[0]?.id === queue.editingId
            ? undefined
            : queue.error,
      });
      void dispatch(taskId);
    },
    remove: (taskId, id) => {
      const queue = get().queues[taskId];
      if (!queue || queue.sendingId === id) return;
      write(taskId, {
        ...queue,
        items: queue.items.filter((item) => item.id !== id),
        editingId: queue.editingId === id ? undefined : queue.editingId,
        error: queue.items[0]?.id === id ? undefined : queue.error,
      });
      void dispatch(taskId);
    },
    retry: (taskId) => {
      const queue = get().queues[taskId];
      const task = currentTask(taskId);
      if (!queue?.error || !task || !canPrompt(task.status)) return;
      write(taskId, { ...queue, error: undefined });
      void dispatch(taskId, true);
    },
  };
});
