import type {
  AdvanceWorkflowStageInput,
  CreateWorkflowRunInput,
  CustomWorkflowTemplate,
  SaveCustomWorkflowTemplateInput,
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

function sortCustomTemplates(
  list: readonly CustomWorkflowTemplate[],
): CustomWorkflowTemplate[] {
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
  templates: CustomWorkflowTemplate[];
  loading: boolean;
  ready: boolean;
  templatesReady: boolean;
  /** Optional existing idle task prefilled for Stage 1 reuse when promoted from TaskRow. */
  pendingSourceTaskId: string | null;
  load: () => Promise<WorkflowRun[]>;
  loadTemplates: () => Promise<CustomWorkflowTemplate[]>;
  saveTemplate: (
    input: SaveCustomWorkflowTemplateInput,
  ) => Promise<CustomWorkflowTemplate>;
  removeTemplate: (templateId: string) => Promise<void>;
  exportTemplate: (templateId: string) => Promise<string>;
  importTemplate: (json: string) => Promise<CustomWorkflowTemplate>;
  create: (input: CreateWorkflowRunInput) => Promise<WorkflowRun>;
  advance: (input: AdvanceWorkflowStageInput) => Promise<WorkflowRun>;
  runStageCheck: (workflowId: string, stageId: string) => Promise<WorkflowRun>;
  remove: (workflowId: string) => Promise<void>;
  setPendingSourceTaskId: (taskId: string | null) => void;
  upsert: (workflow: WorkflowRun) => void;
}

/** Cross-agent collaboration workflows list, custom templates CRUD, and manual stage-advance actions. */
export const useWorkflowsStore = create<WorkflowsState>((set) => {
  const upsert = (workflow: WorkflowRun) =>
    set(({ workflows }) => ({
      workflows: sortWorkflows(
        workflows.some((item) => item.id === workflow.id)
          ? workflows.map((item) => (item.id === workflow.id ? workflow : item))
          : [workflow, ...workflows],
      ),
    }));

  const upsertTemplate = (template: CustomWorkflowTemplate) =>
    set(({ templates }) => ({
      templates: sortCustomTemplates(
        templates.some((item) => item.id === template.id)
          ? templates.map((item) => (item.id === template.id ? template : item))
          : [template, ...templates],
      ),
    }));

  return {
    workflows: [],
    templates: [],
    loading: false,
    ready: false,
    templatesReady: false,
    pendingSourceTaskId: null,

    load: async () => {
      set({ loading: true });
      try {
        const [rawRuns, rawTemplates] = await Promise.all([
          api.workflowList(),
          api.workflowTemplateList(),
        ]);
        const list = sortWorkflows(rawRuns);
        const templates = sortCustomTemplates(rawTemplates);
        set({
          workflows: list,
          templates,
          ready: true,
          templatesReady: true,
        });
        return list;
      } finally {
        set({ loading: false });
      }
    },

    loadTemplates: async () => {
      const templates = sortCustomTemplates(await api.workflowTemplateList());
      set({ templates, templatesReady: true });
      return templates;
    },

    saveTemplate: async (input) => {
      const saved = await api.workflowTemplateSave(input);
      upsertTemplate(saved);
      return saved;
    },

    removeTemplate: async (templateId) => {
      await api.workflowTemplateDelete(templateId);
      set((state) => ({
        templates: state.templates.filter((item) => item.id !== templateId),
      }));
    },

    exportTemplate: async (templateId) =>
      api.workflowTemplateExport(templateId),

    importTemplate: async (json) => {
      const imported = await api.workflowTemplateImport(json);
      upsertTemplate(imported);
      return imported;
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

    runStageCheck: async (workflowId, stageId) => {
      const updated = await api.workflowRunStageCheck(workflowId, stageId);
      upsert(updated);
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

    setPendingSourceTaskId: (pendingSourceTaskId) =>
      set({ pendingSourceTaskId }),

    upsert,
  };
});
