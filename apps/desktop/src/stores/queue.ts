import type { Task, TaskId } from "@braid/protocol-ts";
import { ulid } from "ulid";
import { create } from "zustand";
import {
  buildPrompt,
  hasPrompt,
  type PromptDraft,
  promptError,
} from "../features/composer/prompt";
import {
  hasPendingSshLocalAttachments,
  mergeUploadedFileCache,
  prepareDraftForSshHost,
  resolveDraftPathsSync,
  resolveTaskSshHostId,
} from "../features/composer/ssh-attachments";
import { api } from "../lib/ipc";
import { useDraftsStore } from "./drafts";
import {
  type QueuedPrompt,
  restoreQueues,
  syncQueue,
  type TaskQueue,
} from "./queue-storage";
import { useTasksStore } from "./tasks";
import { useWorkspacesStore } from "./workspaces";

export type { QueuedPrompt } from "./queue-storage";

const RECEIPT_TIMEOUT_MS = 60_000;
const RECEIPT_TIMEOUT = Symbol("queue-receipt-timeout");

interface QueueState {
  queues: Partial<Record<TaskId, TaskQueue>>;
  direct: Partial<Record<TaskId, boolean>>;
  sendDirect: (taskId: TaskId, draft: PromptDraft) => Promise<boolean>;
  enqueue: (taskId: TaskId, draft: PromptDraft) => boolean;
  beginEdit: (taskId: TaskId, id: string) => void;
  endEdit: (taskId: TaskId, draft?: PromptDraft) => void;
  remove: (taskId: TaskId, id: string) => void;
  retry: (taskId: TaskId) => void;
  resume: (taskId: TaskId) => void;
  discard: (taskId: TaskId) => void;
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

/** Durable pending prompts shared by task views. A restored queue starts paused. */
export const useQueueStore = create<QueueState>((set, get) => {
  const acceptedAfter = new Map<TaskId, number>();

  function write(taskId: TaskId, queue?: TaskQueue) {
    set(({ queues }) => {
      const next = { ...queues };
      const updated = syncQueue(taskId, queues[taskId], queue);
      if (updated) next[taskId] = updated;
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
      queue.error !== undefined ||
      queue.paused ||
      queue.sendingId ||
      get().direct[taskId] ||
      queue.editingId === head.id ||
      !(manual ? canPrompt(task.status) : task.status === "idle") ||
      task.lastEventSeq <= (acceptedAfter.get(taskId) ?? -1)
    )
      return;

    write(taskId, { ...queue, sendingId: head.id });
    let error: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let preparedDraft = head.draft;
    let draftChanged = false;
    try {
      const sshHostId = resolveTaskSshHostId(
        task.workspaceId,
        task.provider,
        useWorkspacesStore.getState().workspaces,
      );
      if (hasPendingSshLocalAttachments(head.draft, sshHostId)) {
        preparedDraft = await prepareDraftForSshHost(head.draft, sshHostId, {
          onProgress: (updated) => {
            preparedDraft = updated;
            draftChanged = true;
            const current = get().queues[taskId];
            if (current?.sendingId === head.id) {
              write(taskId, {
                ...current,
                items: current.items.map((item) =>
                  item.id === head.id ? { ...item, draft: updated } : item,
                ),
              });
            }
          },
        });
        const afterUpload = get().queues[taskId];
        if (
          afterUpload?.sendingId !== head.id ||
          currentTask(taskId)?.archived
        ) {
          if (currentTask(taskId)?.archived) write(taskId);
          return;
        }
      } else {
        preparedDraft = resolveDraftPathsSync(head.draft, sshHostId);
      }
      const timeout = new Promise<typeof RECEIPT_TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(RECEIPT_TIMEOUT), RECEIPT_TIMEOUT_MS);
      });
      const receipt = await Promise.race([
        api.taskPrompt(taskId, buildPrompt(preparedDraft)),
        timeout,
      ]);
      if (receipt === RECEIPT_TIMEOUT) {
        // A late response must not consume a newer attempt or unlock the next message.
        const latest = get().queues[taskId];
        if (latest?.sendingId === head.id) {
          if (currentTask(taskId)?.archived) write(taskId);
          else
            write(taskId, {
              ...latest,
              sendingId: undefined,
              paused: "unconfirmed",
            });
        }
        return;
      }
    } catch (failure) {
      error = promptError(failure);
    } finally {
      clearTimeout(timer);
    }

    const latest = get().queues[taskId];
    if (latest?.sendingId !== head.id) return;
    if (currentTask(taskId)?.archived) {
      write(taskId);
      return;
    }
    // The IPC response may arrive before the task update. Hold the next send
    // until the task is eligible and its event sequence has advanced.
    if (error === undefined) acceptedAfter.set(taskId, task.lastEventSeq);
    const updatedItems =
      error === undefined
        ? latest.items.slice(1)
        : draftChanged
          ? latest.items.map((item) =>
              item.id === head.id ? { ...item, draft: preparedDraft } : item,
            )
          : latest.items;
    write(taskId, {
      ...latest,
      items: updatedItems,
      sendingId: undefined,
      error,
    });
    if (error === undefined) void dispatch(taskId);
  }

  useTasksStore.subscribe(({ tasks, ready }, previous) => {
    if (tasks === previous.tasks && ready === previous.ready) return;
    const live = new Map(tasks.map((task) => [task.id, task]));
    const previousById = new Map(previous.tasks.map((task) => [task.id, task]));
    for (const [taskId, seq] of acceptedAfter) {
      const task = live.get(taskId);
      if (
        !task ||
        task.archived ||
        (canPrompt(task.status) && task.lastEventSeq > seq) ||
        task.lastEventSeq < (previousById.get(taskId)?.lastEventSeq ?? 0)
      )
        acceptedAfter.delete(taskId);
    }
    for (const taskId of Object.keys(get().queues)) {
      const task = live.get(taskId);
      if (!task) {
        // Startup events can upsert one task before taskList has returned the others.
        if (ready) write(taskId);
        continue;
      }
      const queue = get().queues[taskId];
      if (!queue) continue;
      if (task.archived) {
        if (!queue.sendingId) write(taskId);
        continue;
      }
      const previousTask = previousById.get(taskId);
      if (
        !queue.paused &&
        canPrompt(task.status) &&
        task.status !== "idle" &&
        previousTask?.status !== task.status
      ) {
        write(taskId, { ...queue, paused: "interrupted" });
      } else if (task.status === "idle") {
        void dispatch(task.id);
      }
    }
  });

  const queues = restoreQueues();
  const { tasks, ready } = useTasksStore.getState();
  if (ready) {
    const active = new Set(
      tasks.filter((task) => !task.archived).map((task) => task.id),
    );
    for (const id of Object.keys(queues)) {
      if (!active.has(id)) {
        syncQueue(id, queues[id]);
        delete queues[id];
      }
    }
  }
  return {
    queues,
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
      let prepared = draft;
      try {
        const sshHostId = resolveTaskSshHostId(
          task.workspaceId,
          task.provider,
          useWorkspacesStore.getState().workspaces,
        );
        if (hasPendingSshLocalAttachments(draft, sshHostId)) {
          prepared = await prepareDraftForSshHost(draft, sshHostId, {
            onProgress: (updated) => {
              prepared = updated;
            },
          });
        } else {
          prepared = resolveDraftPathsSync(draft, sshHostId);
        }
        await api.taskPrompt(taskId, buildPrompt(prepared));
        acceptedAfter.set(taskId, task.lastEventSeq);
        return true;
      } catch (failure) {
        if (prepared !== draft) {
          useDraftsStore
            .getState()
            .update(taskId, (current) =>
              mergeUploadedFileCache(current, prepared),
            );
        }
        throw failure;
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
      const pending = queue?.items ?? [];
      const item: QueuedPrompt = {
        id: ulid(),
        draft,
        order: (pending.at(-1)?.order ?? -1) + 1,
        createdAt: Date.now(),
      };
      write(taskId, { ...queue, items: [...pending, item] });
      // A draft and its queued copy can temporarily exceed the WebView's quota.
      // Retry once after the composer has cleared the accepted draft.
      if (get().queues[taskId]?.items.at(-1)?.memoryOnly) {
        queueMicrotask(() => {
          const current = get().queues[taskId];
          if (current?.items.some((i) => i.id === item.id && i.memoryOnly))
            write(taskId, current);
        });
      }
      void dispatch(taskId, true);
      return true;
    },
    beginEdit: (taskId, id) => {
      const queue = get().queues[taskId];
      const task = currentTask(taskId);
      if (
        !task ||
        task.archived ||
        queue?.editingId ||
        queue?.sendingId === id ||
        !queue?.items.some((item) => item.id === id)
      )
        return;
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
        paused:
          queue.paused === "unconfirmed" && queue.items[0]?.id === id
            ? "restored"
            : queue.paused,
      });
      void dispatch(taskId);
    },
    retry: (taskId) => {
      const queue = get().queues[taskId];
      const task = currentTask(taskId);
      if (
        queue?.error === undefined ||
        !task ||
        task.archived ||
        !canPrompt(task.status) ||
        queue.editingId ||
        queue.sendingId
      )
        return;
      write(taskId, { ...queue, error: undefined, paused: undefined });
      void dispatch(taskId, true);
    },
    resume: (taskId) => {
      const queue = get().queues[taskId];
      const task = currentTask(taskId);
      if (
        !queue?.paused ||
        !task ||
        task.archived ||
        queue.editingId ||
        queue.sendingId
      )
        return;
      write(taskId, { ...queue, paused: undefined });
      void dispatch(taskId, true);
    },
    discard: (taskId) => {
      const queue = get().queues[taskId];
      if (queue?.paused && !queue.sendingId) write(taskId);
    },
  };
});
