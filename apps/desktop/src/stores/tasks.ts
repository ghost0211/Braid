import type { Task, TaskPatch } from "@braid/protocol-ts";
import { create } from "zustand";
import { api } from "../lib/ipc";

interface TasksState {
  tasks: Task[];
  ready: boolean;
  demo: boolean;
  load: () => Promise<void>;
  connect: () => () => void;
  upsert: (task: Task) => void;
  update: (id: string, patch: TaskPatch) => Promise<Task>;
  remove: (id: string) => Promise<void>;
  cancel: (id: string) => Promise<void>;
}

const writes = new Map<string, Promise<unknown>>();

function enqueue<T>(id: string, write: () => Promise<T>): Promise<T> {
  const operation = (writes.get(id) ?? Promise.resolve())
    .catch(() => undefined)
    .then(write);
  writes.set(id, operation);
  const release = () => {
    if (writes.get(id) === operation) writes.delete(id);
  };
  void operation.then(release, release);
  return operation;
}

/** Task metadata and live updates. Selection is owned by useUiStore. */
export const useTasksStore = create<TasksState>((set, get) => ({
  tasks: [],
  ready: false,
  demo: false,
  load: async () => {
    const before = new Map(get().tasks.map((task) => [task.id, task]));
    const loaded = await api.taskList();
    set(({ tasks }) => {
      const merged = new Map(loaded.map((task) => [task.id, task]));
      const current = new Set(tasks.map((task) => task.id));
      for (const id of before.keys()) if (!current.has(id)) merged.delete(id);
      for (const task of tasks)
        if (task !== before.get(task.id)) merged.set(task.id, task);
      return { tasks: [...merged.values()], ready: true };
    });
  },
  connect: () => api.onTaskUpdated((task) => get().upsert(task)),
  upsert: (task) =>
    set(({ tasks }) => {
      const previous = tasks.find((item) => item.id === task.id);
      if (
        previous &&
        (previous.lastEventSeq > task.lastEventSeq ||
          previous.updatedAt > task.updatedAt)
      )
        return {};
      return {
        tasks: previous
          ? tasks.map((item) => (item.id === task.id ? task : item))
          : [...tasks, task],
      };
    }),
  update: (id, patch) =>
    enqueue(id, async () => {
      const current = get().tasks.find((task) => task.id === id);
      const task =
        current && get().demo && id.startsWith("demo-")
          ? {
              ...current,
              title: patch.title ?? current.title,
              pinned: patch.pinned ?? current.pinned,
              archived: patch.archived ?? current.archived,
              unread: patch.unread ?? current.unread,
              updatedAt: Date.now(),
            }
          : await api.taskUpdate(id, patch);
      get().upsert(task);
      return task;
    }),
  remove: (id) =>
    enqueue(id, async () => {
      if (!get().demo || !id.startsWith("demo-")) await api.taskDelete(id);
      set(({ tasks }) => ({ tasks: tasks.filter((task) => task.id !== id) }));
    }),
  cancel: (id) =>
    enqueue(id, async () => {
      const current = get().tasks.find((task) => task.id === id);
      if (current && get().demo && id.startsWith("demo-"))
        get().upsert({
          ...current,
          status: "cancelled",
          updatedAt: Date.now(),
        });
      else await api.taskCancel(id);
    }),
}));
