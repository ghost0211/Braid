import type { PendingApproval, TaskEventEnvelope } from "@braid/protocol-ts";
import { create } from "zustand";
import { toast } from "../components/ui";
import { t } from "../i18n";
import { api } from "../lib/ipc";
import { useTasksStore } from "./tasks";
import { useUiStore } from "./ui";

export interface ApprovalTaskMeta {
  title?: string;
  provider?: string;
}

export interface ApprovalEventResult {
  pending: PendingApproval[];
  added: PendingApproval | null;
  resolvedKeys: string[];
  clearedTaskId: string | null;
}

/** Builds a unique composite key for one pending approval request. */
export function approvalKey(taskId: string, requestId: string): string {
  return `${taskId}:${requestId}`;
}

/** Sorts pending approvals oldest-first to match ApprovalBroker ordering. */
export function sortPendingApprovals(
  items: readonly PendingApproval[],
): PendingApproval[] {
  return [...items].sort((left, right) => {
    if (left.requestedAt !== right.requestedAt) {
      return left.requestedAt - right.requestedAt;
    }
    if (left.taskId !== right.taskId) {
      return left.taskId.localeCompare(right.taskId);
    }
    return left.requestId.localeCompare(right.requestId);
  });
}

/** Pure incremental reducer for global pending approvals from a task event. */
export function applyApprovalEvent(
  pending: readonly PendingApproval[],
  envelope: TaskEventEnvelope,
  taskMeta?: ApprovalTaskMeta,
): ApprovalEventResult {
  const { event, taskId, ts } = envelope;

  if (event.type === "permissionRequested") {
    const key = approvalKey(taskId, event.requestId);
    const existing = pending.find(
      (item) => approvalKey(item.taskId, item.requestId) === key,
    );
    const nextItem: PendingApproval = {
      taskId,
      taskTitle: taskMeta?.title || existing?.taskTitle || taskId,
      provider: taskMeta?.provider || existing?.provider || "mock",
      requestId: event.requestId,
      title: event.title,
      detail: event.detail,
      options: event.options,
      requestedAt: existing?.requestedAt ?? ts,
    };
    const nextList = sortPendingApprovals([
      ...pending.filter(
        (item) => approvalKey(item.taskId, item.requestId) !== key,
      ),
      nextItem,
    ]);
    return {
      pending: nextList,
      added: existing ? null : nextItem,
      resolvedKeys: [],
      clearedTaskId: null,
    };
  }

  if (event.type === "permissionResolved") {
    const key = approvalKey(taskId, event.requestId);
    const nextList = pending.filter(
      (item) => approvalKey(item.taskId, item.requestId) !== key,
    );
    return {
      pending: nextList.length === pending.length ? [...pending] : nextList,
      added: null,
      resolvedKeys: [key],
      clearedTaskId: null,
    };
  }

  if (event.type === "turnCompleted" || event.type === "error") {
    const removedKeys: string[] = [];
    const remaining: PendingApproval[] = [];
    for (const item of pending) {
      if (item.taskId === taskId) {
        removedKeys.push(approvalKey(item.taskId, item.requestId));
      } else {
        remaining.push(item);
      }
    }
    return {
      pending: removedKeys.length > 0 ? remaining : [...pending],
      added: null,
      resolvedKeys: removedKeys,
      clearedTaskId: taskId,
    };
  }

  return {
    pending: [...pending],
    added: null,
    resolvedKeys: [],
    clearedTaskId: null,
  };
}

interface PendingLoadTracker {
  id: number;
  added: Map<string, PendingApproval>;
  resolved: Set<string>;
  clearedTasks: Set<string>;
}

interface ApprovalsState {
  pending: PendingApproval[];
  ready: boolean;
  inboxOpen: boolean;
  responding: Record<string, string>;
  load: () => Promise<void>;
  connect: () => () => void;
  applyEvent: (envelope: TaskEventEnvelope) => void;
  respond: (
    taskId: string,
    requestId: string,
    optionId: string,
  ) => Promise<void>;
  setInboxOpen: (open: boolean) => void;
  reset: () => void;
}

const toastDismissers = new Map<string, () => void>();
const activeLoads = new Set<PendingLoadTracker>();
let nextLoadId = 0;
let connectionEpoch = 0;
let connectionRefs = 0;
let disconnectActive: (() => void) | null = null;

function dismissApprovalToast(key: string): void {
  const dismiss = toastDismissers.get(key);
  if (!dismiss) return;
  toastDismissers.delete(key);
  dismiss();
}

function dismissAllApprovalToasts(): void {
  for (const dismiss of toastDismissers.values()) {
    dismiss();
  }
  toastDismissers.clear();
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message;
  }
  return String(error);
}

function errorCode(error: unknown): string | null {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  return null;
}

function lookupTaskMeta(taskId: string): ApprovalTaskMeta | undefined {
  const task = useTasksStore
    .getState()
    .tasks.find((item) => item.id === taskId);
  if (!task) return undefined;
  return { title: task.title, provider: task.provider };
}

function isViewingTask(taskId: string): boolean {
  const { view, selectedTaskId } = useUiStore.getState();
  return view === "main" && selectedTaskId === taskId;
}

/** Global pending approval queue maintained from IPC snapshots and task events. */
export const useApprovalsStore = create<ApprovalsState>((set, get) => ({
  pending: [],
  ready: false,
  inboxOpen: false,
  responding: {},

  load: async () => {
    const epoch = connectionEpoch;
    const tracker: PendingLoadTracker = {
      id: ++nextLoadId,
      added: new Map(),
      resolved: new Set(),
      clearedTasks: new Set(),
    };
    activeLoads.add(tracker);

    try {
      const loaded = await api.approvalListPending();
      if (epoch !== connectionEpoch) return;

      const merged = new Map<string, PendingApproval>();
      for (const item of loaded) {
        const key = approvalKey(item.taskId, item.requestId);
        if (
          tracker.resolved.has(key) ||
          tracker.clearedTasks.has(item.taskId)
        ) {
          continue;
        }
        const meta = lookupTaskMeta(item.taskId);
        merged.set(key, {
          ...item,
          taskTitle: meta?.title || item.taskTitle,
          provider: meta?.provider || item.provider,
        });
      }
      for (const [key, item] of tracker.added.entries()) {
        if (
          tracker.resolved.has(key) ||
          tracker.clearedTasks.has(item.taskId)
        ) {
          continue;
        }
        merged.set(key, item);
      }

      set((state) => {
        const nextPending = sortPendingApprovals([...merged.values()]);
        const nextResponding: Record<string, string> = {};
        for (const item of nextPending) {
          const key = approvalKey(item.taskId, item.requestId);
          if (state.responding[key]) {
            nextResponding[key] = state.responding[key];
          }
        }
        return {
          pending: nextPending,
          responding: nextResponding,
          ready: true,
        };
      });
    } finally {
      activeLoads.delete(tracker);
    }
  },

  applyEvent: (envelope) => {
    const meta = lookupTaskMeta(envelope.taskId);
    const result = applyApprovalEvent(get().pending, envelope, meta);

    for (const tracker of activeLoads) {
      if (result.added) {
        const key = approvalKey(result.added.taskId, result.added.requestId);
        tracker.resolved.delete(key);
        tracker.added.set(key, result.added);
      }
      for (const key of result.resolvedKeys) {
        tracker.added.delete(key);
        tracker.resolved.add(key);
      }
      if (result.clearedTaskId) {
        tracker.clearedTasks.add(result.clearedTaskId);
        for (const [key, item] of tracker.added.entries()) {
          if (item.taskId === result.clearedTaskId) {
            tracker.added.delete(key);
          }
        }
      }
    }

    if (result.resolvedKeys.length > 0) {
      for (const key of result.resolvedKeys) {
        dismissApprovalToast(key);
      }
    }

    set((state) => {
      let nextResponding = state.responding;
      if (result.resolvedKeys.length > 0) {
        let changed = false;
        const copy = { ...state.responding };
        for (const key of result.resolvedKeys) {
          if (key in copy) {
            delete copy[key];
            changed = true;
          }
        }
        if (changed) nextResponding = copy;
      }
      return {
        pending: result.pending,
        responding: nextResponding,
      };
    });

    if (result.added && !isViewingTask(result.added.taskId)) {
      const key = approvalKey(result.added.taskId, result.added.requestId);
      dismissApprovalToast(key);
      const dismiss = toast(
        t("store.approval.toast", {
          taskTitle: result.added.taskTitle,
          title: result.added.title,
        }),
        "approval",
      );
      toastDismissers.set(key, dismiss);
    }
  },

  connect: () => {
    connectionRefs += 1;
    if (connectionRefs === 1) {
      const epoch = ++connectionEpoch;
      const unsubEvents = api.onTaskEvent((envelope) => {
        get().applyEvent(envelope);
      });
      const unsubTasks = useTasksStore.subscribe((state, previous) => {
        if (state.tasks === previous.tasks) return;
        const byId = new Map(state.tasks.map((task) => [task.id, task]));
        const removedTaskIds = new Set(
          previous.tasks
            .filter((task) => !byId.has(task.id))
            .map((task) => task.id),
        );

        const current = get().pending;
        if (current.length === 0) return;

        let changed = false;
        const nextPending: PendingApproval[] = [];
        for (const item of current) {
          if (removedTaskIds.has(item.taskId)) {
            changed = true;
            dismissApprovalToast(approvalKey(item.taskId, item.requestId));
            continue;
          }
          const task = byId.get(item.taskId);
          if (
            task &&
            (task.title !== item.taskTitle || task.provider !== item.provider)
          ) {
            changed = true;
            nextPending.push({
              ...item,
              taskTitle: task.title,
              provider: task.provider,
            });
          } else {
            nextPending.push(item);
          }
        }
        if (changed) {
          set({ pending: nextPending });
        }
      });

      disconnectActive = () => {
        if (connectionEpoch === epoch) {
          connectionEpoch += 1;
        }
        unsubEvents();
        unsubTasks();
        activeLoads.clear();
        dismissAllApprovalToasts();
      };

      void get()
        .load()
        .catch(() => {
          if (connectionEpoch === epoch) {
            set({ ready: true });
          }
        });
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      connectionRefs = Math.max(0, connectionRefs - 1);
      if (connectionRefs === 0 && disconnectActive) {
        const teardown = disconnectActive;
        disconnectActive = null;
        teardown();
      }
    };
  },

  respond: async (taskId, requestId, optionId) => {
    const key = approvalKey(taskId, requestId);
    if (get().responding[key]) return;

    set((state) => ({
      responding: { ...state.responding, [key]: optionId },
    }));

    try {
      await api.approvalRespond(taskId, requestId, optionId);
    } catch (error) {
      set((state) => {
        if (!(key in state.responding)) return {};
        const next = { ...state.responding };
        delete next[key];
        return { responding: next };
      });
      if (errorCode(error) === "not_found") {
        void get()
          .load()
          .catch(() => undefined);
      }
      toast(t("store.approval.failed", { error: errorText(error) }), "error");
      throw error;
    }
  },

  setInboxOpen: (inboxOpen) => set({ inboxOpen }),

  reset: () => {
    connectionEpoch += 1;
    connectionRefs = 0;
    if (disconnectActive) {
      const teardown = disconnectActive;
      disconnectActive = null;
      teardown();
    }
    activeLoads.clear();
    dismissAllApprovalToasts();
    set({
      pending: [],
      ready: false,
      inboxOpen: false,
      responding: {},
    });
  },
}));
