import type {
  CreateScheduleInput,
  ScheduledTask,
  ScheduledTaskRun,
  UpdateSchedulePatch,
} from "@braid/protocol-ts";
import { create } from "zustand";
import { api } from "../lib/ipc";
import { useUiStore } from "./ui";

function sortSchedules(list: ScheduledTask[]): ScheduledTask[] {
  return [...list].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if ((a.nextRunAt === null) !== (b.nextRunAt === null)) {
      return a.nextRunAt === null ? 1 : -1;
    }
    if (
      a.nextRunAt !== null &&
      b.nextRunAt !== null &&
      a.nextRunAt !== b.nextRunAt
    ) {
      return a.nextRunAt - b.nextRunAt;
    }
    return b.updatedAt - a.updatedAt;
  });
}

interface SchedulesState {
  schedules: ScheduledTask[];
  runsBySchedule: Record<string, ScheduledTaskRun[]>;
  loading: boolean;
  ready: boolean;
  runningIds: Record<string, boolean>;
  load: () => Promise<void>;
  loadRuns: (scheduleId: string, limit?: number) => Promise<ScheduledTaskRun[]>;
  create: (input: CreateScheduleInput) => Promise<ScheduledTask>;
  update: (
    scheduleId: string,
    patch: UpdateSchedulePatch,
  ) => Promise<ScheduledTask>;
  remove: (scheduleId: string) => Promise<void>;
  runNow: (scheduleId: string) => Promise<ScheduledTaskRun>;
  upsert: (schedule: ScheduledTask) => void;
  connect: () => () => void;
}

/** Scheduled tasks list, run histories, and live IPC updates. */
export const useSchedulesStore = create<SchedulesState>((set, get) => {
  const upsert = (schedule: ScheduledTask) =>
    set(({ schedules }) => ({
      schedules: sortSchedules(
        schedules.some((item) => item.id === schedule.id)
          ? schedules.map((item) => (item.id === schedule.id ? schedule : item))
          : [schedule, ...schedules],
      ),
    }));

  const removeLocal = (scheduleId: string) => {
    set((state) => {
      const { [scheduleId]: _removedRuns, ...runsBySchedule } =
        state.runsBySchedule;
      const { [scheduleId]: _removedRunning, ...runningIds } = state.runningIds;
      return {
        schedules: state.schedules.filter((item) => item.id !== scheduleId),
        runsBySchedule,
        runningIds,
      };
    });
    if (useUiStore.getState().selectedScheduleId === scheduleId) {
      useUiStore.getState().selectSchedule(null);
    }
  };

  return {
    schedules: [],
    runsBySchedule: {},
    loading: false,
    ready: false,
    runningIds: {},
    load: async () => {
      set({ loading: true });
      try {
        const list = await api.scheduleList();
        set({ schedules: sortSchedules(list), ready: true });
      } finally {
        set({ loading: false });
      }
    },
    loadRuns: async (scheduleId, limit = 50) => {
      const runs = await api.scheduleRuns(scheduleId, limit);
      set((state) => ({
        runsBySchedule: {
          ...state.runsBySchedule,
          [scheduleId]: runs,
        },
      }));
      return runs;
    },
    create: async (input) => {
      const created = await api.scheduleCreate(input);
      upsert(created);
      return created;
    },
    update: async (scheduleId, patch) => {
      const updated = await api.scheduleUpdate(scheduleId, patch);
      upsert(updated);
      return updated;
    },
    remove: async (scheduleId) => {
      await api.scheduleDelete(scheduleId);
      removeLocal(scheduleId);
    },
    runNow: async (scheduleId) => {
      set((state) => ({
        runningIds: { ...state.runningIds, [scheduleId]: true },
      }));
      try {
        const run = await api.scheduleRunNow(scheduleId);
        set((state) => {
          const existing = state.runsBySchedule[scheduleId] ?? [];
          const next = [run, ...existing.filter((item) => item.id !== run.id)];
          return {
            runsBySchedule: {
              ...state.runsBySchedule,
              [scheduleId]: next,
            },
          };
        });
        void get()
          .loadRuns(scheduleId)
          .catch(() => undefined);
        return run;
      } finally {
        set((state) => {
          const { [scheduleId]: _done, ...runningIds } = state.runningIds;
          return { runningIds };
        });
      }
    },
    upsert,
    connect: () => {
      const stopUpdated = api.onScheduleUpdated((schedule) => {
        upsert(schedule);
        const state = get();
        const isWatched =
          useUiStore.getState().selectedScheduleId === schedule.id ||
          schedule.id in state.runsBySchedule;
        if (isWatched) {
          void state.loadRuns(schedule.id).catch(() => undefined);
        }
      });
      const stopDeleted = api.onScheduleDeleted(removeLocal);
      return () => {
        stopUpdated();
        stopDeleted();
      };
    },
  };
});
