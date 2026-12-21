import type {
  AdvanceWorkflowStageInput,
  CreateWorkflowRunInput,
  WorkflowRun,
} from "@braid/protocol-ts";
import { create } from "zustand";
import { api } from "../lib/ipc";
import { useTasksStore } from "./tasks";
import { useUiStore } from "./ui";

function sortWorkflows(list: readonly WorkflowRun[]): WorkflowRun[] {
  return [...list].sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    return b.id.localeCompare(a.id);
  });
}

async function syncWorkflowTasks(workflow: WorkflowRun): Promise<void> {
  const tasksStore = useTasksStore.getState();
  const taskIds = workflow.stages
    .map((stage) => stage.taskId)
    .filter((id): id is string => Boolean(id));
  await Promise.allSettled(
    taskIds.map(async (taskId) => {
      const task = await api.taskGet(taskId);
      tasksStore.upsert(task);
    }),
  );
}

interface WorkflowsState {
  workflows: WorkflowRun[];
  loading: boolean;
  ready: boolean;
  load: () => Promise<WorkflowRun[]>;
  create: (input: CreateWorkflowRunInput) => Promise<WorkflowRun>;
  advance: (input: AdvanceWorkflowStageInput) => Promise<WorkflowRun>;
  remove: (workflowId: string) => Promise<void>;
  upsert: (workflow: WorkflowRun) => void;
}

/** Cross-agent collaboration workflows list and manual stage-advance actions. */
export const useWorkflowsStore = create<WorkflowsState>((set) => {
  const upsert = (workflow: WorkflowRun) =>
    set(({ workflows }) => ({
      workflows: sortWorkflows(
        workflows.some((item) => item.id === workflow.id)
          ? workflows.map((item) => (item.id === workflow.id ? workflow : item))
          : [workflow, ...workflows],
      ),
    }));

  return {
    workflows: [],
    loading: false,
    ready: false,

    load: async () => {
      set({ loading: true });
      try {
        const list = sortWorkflows(await api.workflowList());
        set({ workflows: list, ready: true });
        return list;
      } finally {
        set({ loading: false });
      }
    },

    create: async (input) => {
      const created = await api.workflowCreate(input);
      upsert(created);
      await syncWorkflowTasks(created);
      return created;
    },

    advance: async (input) => {
      const updated = await api.workflowAdvance(input);
      upsert(updated);
      await syncWorkflowTasks(updated);
      return updated;
    },

    remove: async (workflowId) => {
      await api.workflowDelete(workflowId);
      set((state) => ({
        workflows: state.workflows.filter((item) => item.id !== workflowId),
      }));
      if (useUiStore.getState().selectedWorkflowId === workflowId) {
        useUiStore.getState().selectWorkflow(null);
      }
    },

    upsert,
  };
});
