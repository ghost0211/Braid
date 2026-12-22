import type {
  AdoptComparisonInput,
  AdoptComparisonResult,
  Comparison,
  ComparisonId,
  CreateComparisonInput,
  DiscardComparisonInput,
} from "@braid/protocol-ts";
import { create } from "zustand";
import { clearCompareArenaPrefs } from "../features/compare/compare-layout";
import { clearCompareNotes } from "../features/compare/compare-notes";
import { api } from "../lib/ipc";
import { useTasksStore } from "./tasks";
import { useUiStore } from "./ui";

function sortComparisons(list: readonly Comparison[]): Comparison[] {
  return [...list].sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return a.id.localeCompare(b.id);
  });
}

async function syncComparisonTasks(comparison: Comparison): Promise<void> {
  const tasksStore = useTasksStore.getState();
  await Promise.allSettled(
    comparison.entries.map(async (entry) => {
      const task = await api.taskGet(entry.taskId);
      tasksStore.upsert(task);
    }),
  );
}

interface CompareState {
  comparisons: Comparison[];
  loading: boolean;
  ready: boolean;
  load: () => Promise<Comparison[]>;
  refresh: (comparisonId: ComparisonId) => Promise<Comparison>;
  create: (input: CreateComparisonInput) => Promise<Comparison>;
  adopt: (input: AdoptComparisonInput) => Promise<AdoptComparisonResult>;
  discard: (input: DiscardComparisonInput) => Promise<AdoptComparisonResult>;
  remove: (comparisonId: ComparisonId, deleteTasks?: boolean) => Promise<void>;
  upsert: (comparison: Comparison) => void;
}

/** Multi-agent comparison list and lifecycle actions. */
export const useCompareStore = create<CompareState>((set) => {
  const upsert = (comparison: Comparison) =>
    set(({ comparisons }) => ({
      comparisons: sortComparisons(
        comparisons.some((item) => item.id === comparison.id)
          ? comparisons.map((item) =>
              item.id === comparison.id ? comparison : item,
            )
          : [comparison, ...comparisons],
      ),
    }));

  return {
    comparisons: [],
    loading: false,
    ready: false,

    load: async () => {
      set({ loading: true });
      try {
        const list = sortComparisons(await api.compareList());
        set({ comparisons: list, ready: true });
        return list;
      } finally {
        set({ loading: false });
      }
    },

    refresh: async (comparisonId) => {
      const comparison = await api.compareGet(comparisonId);
      upsert(comparison);
      return comparison;
    },

    create: async (input) => {
      const created = await api.compareCreate(input);
      upsert(created);
      await syncComparisonTasks(created);
      return created;
    },

    adopt: async (input) => {
      const result = await api.compareAdopt(input);
      upsert(result.comparison);
      await syncComparisonTasks(result.comparison);
      return result;
    },

    discard: async (input) => {
      const result = await api.compareDiscard(input);
      upsert(result.comparison);
      await syncComparisonTasks(result.comparison);
      return result;
    },

    remove: async (comparisonId, deleteTasks = false) => {
      await api.compareDelete(comparisonId, deleteTasks);
      clearCompareNotes(comparisonId);
      clearCompareArenaPrefs(comparisonId);
      set((state) => ({
        comparisons: state.comparisons.filter(
          (item) => item.id !== comparisonId,
        ),
      }));
      if (useUiStore.getState().selectedComparisonId === comparisonId) {
        useUiStore.getState().selectComparison(null);
      }
      if (deleteTasks) {
        await useTasksStore
          .getState()
          .load()
          .catch(() => undefined);
      }
    },

    upsert,
  };
});
