import type { TerminalId } from "@braid/protocol-ts";
import { create } from "zustand";
import { t } from "../../i18n";
import { useTasksStore } from "../../stores/tasks";
import { disposeTerminal, openTerminal, resetTerminalRuntime } from "./runtime";

export interface TerminalTab {
  id: TerminalId;
  title: string;
}

export interface TaskTerminals {
  tabs: TerminalTab[];
  activeId: TerminalId | null;
  nextIndex: number;
  error: string | null;
}

interface TerminalStore {
  byTask: Record<string, TaskTerminals>;
  pending: Record<string, boolean>;
  ensureTask(taskId: string): Promise<void>;
  addTab(taskId: string): Promise<TerminalId | null>;
  selectTab(taskId: string, terminalId: TerminalId): void;
  closeTab(taskId: string, terminalId: TerminalId): Promise<void>;
  closeTask(taskId: string): Promise<void>;
}

const closedTasks = new Set<string>();

function errorMessage(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    const message = (error as { message: string }).message.trim();
    if (message) return message;
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return t("terminal.openFailed");
}

function taskStillExists(taskId: string): boolean {
  const tasks = useTasksStore.getState();
  if (!tasks.ready) return true;
  return tasks.tasks.some((task) => task.id === taskId);
}

/** Per-task terminal tabs. Runtime xterm instances live outside this store. */
export const useTerminalStore = create<TerminalStore>((set, get) => ({
  byTask: {},
  pending: {},

  ensureTask: async (taskId) => {
    const state = get();
    if (
      state.byTask[taskId] ||
      state.pending[taskId] ||
      closedTasks.has(taskId)
    )
      return;
    await state.addTab(taskId);
  },

  addTab: async (taskId) => {
    if (get().pending[taskId] || closedTasks.has(taskId)) return null;

    set((state) => ({
      pending: { ...state.pending, [taskId]: true },
      byTask: state.byTask[taskId]
        ? {
            ...state.byTask,
            [taskId]: { ...state.byTask[taskId], error: null },
          }
        : state.byTask,
    }));

    try {
      const terminalId = await openTerminal(taskId);
      if (!taskStillExists(taskId) || closedTasks.has(taskId)) {
        await disposeTerminal(terminalId);
        return null;
      }

      let added = false;
      set((state) => {
        const current = state.byTask[taskId] ?? {
          tabs: [],
          activeId: null,
          nextIndex: 0,
          error: null,
        };
        if (current.tabs.some((tab) => tab.id === terminalId)) return {};
        const nextIndex = current.nextIndex + 1;
        added = true;
        return {
          byTask: {
            ...state.byTask,
            [taskId]: {
              tabs: [
                ...current.tabs,
                {
                  id: terminalId,
                  title: t("terminal.tabTitle", { index: nextIndex }),
                },
              ],
              activeId: terminalId,
              nextIndex,
              error: null,
            },
          },
        };
      });
      return added ? terminalId : null;
    } catch (error) {
      set((state) => {
        const current = state.byTask[taskId] ?? {
          tabs: [],
          activeId: null,
          nextIndex: 0,
          error: null,
        };
        return {
          byTask: {
            ...state.byTask,
            [taskId]: { ...current, error: errorMessage(error) },
          },
        };
      });
      return null;
    } finally {
      set((state) => ({
        pending: { ...state.pending, [taskId]: false },
      }));
    }
  },

  selectTab: (taskId, terminalId) => {
    set((state) => {
      const current = state.byTask[taskId];
      if (!current?.tabs.some((tab) => tab.id === terminalId)) return {};
      return {
        byTask: {
          ...state.byTask,
          [taskId]: { ...current, activeId: terminalId },
        },
      };
    });
  },

  closeTab: async (taskId, terminalId) => {
    const current = get().byTask[taskId];
    if (!current) return;
    const index = current.tabs.findIndex((tab) => tab.id === terminalId);
    if (index < 0) return;

    const tabs = current.tabs.filter((tab) => tab.id !== terminalId);
    const activeId =
      current.activeId === terminalId
        ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null)
        : current.activeId;

    set((state) => ({
      byTask: {
        ...state.byTask,
        [taskId]: { ...current, tabs, activeId },
      },
    }));
    await disposeTerminal(terminalId);
  },

  closeTask: async (taskId) => {
    closedTasks.add(taskId);
    const current = get().byTask[taskId];
    const terminalIds = current?.tabs.map((tab) => tab.id) ?? [];
    set((state) => {
      if (!state.byTask[taskId]) return {};
      const byTask = { ...state.byTask };
      delete byTask[taskId];
      return { byTask };
    });
    await Promise.all(terminalIds.map((id) => disposeTerminal(id)));
  },
}));

// Task deletion removes rows from the shared tasks store. Clean up any PTY
// attached to a task that no longer exists, even while the panel is unmounted.
useTasksStore.subscribe((state) => {
  if (!state.ready) return;
  const liveTasks = new Set(state.tasks.map((task) => task.id));
  const terminalState = useTerminalStore.getState();
  for (const taskId of Object.keys(terminalState.byTask)) {
    if (!liveTasks.has(taskId)) void terminalState.closeTask(taskId);
  }
  for (const taskId of Object.keys(terminalState.pending)) {
    if (terminalState.pending[taskId] && !liveTasks.has(taskId)) {
      void terminalState.closeTask(taskId);
    }
  }
});

/** Test helper: clears sessions and per-task metadata. */
export function resetTerminalStore(): void {
  closedTasks.clear();
  resetTerminalRuntime();
  useTerminalStore.setState({ byTask: {}, pending: {} });
}
