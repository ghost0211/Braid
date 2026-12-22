import type {
  ApprovalPolicy,
  CustomWorkflowTemplate,
  Effort,
  ProviderInfo,
  SaveCustomWorkflowTemplateInput,
  Task,
  WorkflowStageSpec,
} from "@braid/protocol-ts";
import {
  ArrowRight,
  ClipboardCopy,
  Copy,
  Download,
  GitBranch,
  Layers,
  Link2,
  Pencil,
  Play,
  Plus,
  ShieldCheck,
  Trash2,
  Upload,
  Workflow,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  DialogFooter,
  IconButton,
  Input,
  ProviderDot,
  ScrollArea,
  Select,
  Switch,
  Textarea,
  toast,
  WorkspaceHeader,
} from "../../components/ui";
import { useT } from "../../i18n";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkflowsStore } from "../../stores/workflows";
import {
  isScratchWorkspace,
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import {
  alignEffortForModel,
  approvalOptions,
  effortLabels,
  providerLabel,
  useProviderModels,
} from "../composer/options";
import { parseRemoteProviderId } from "../settings/provider-meta";
import {
  type BuiltinWorkflowTemplateKind,
  buildDefaultStageSpecs,
  buildStageSpecsFromCustomTemplate,
  cloneBuiltinToCustomTemplateDraft,
  createBlankCustomTemplateDraft,
  downloadWorkflowTemplateJson,
  getWorkflowRoleLabel,
  getWorkflowTemplate,
  isTaskEligibleForWorkflowPromote,
  WORKFLOW_TEMPLATES,
} from "./templates";
import { WorkflowTemplateEditorDialog } from "./WorkflowTemplateEditorDialog";
import { WorkflowTemplateImportDialog } from "./WorkflowTemplateImportDialog";
import "./workflows.css";

const DEFAULT_MODEL_VALUE = "__default__";
const DEFAULT_EFFORT_VALUE = "__default__";
const NONE_SOURCE_TASK_VALUE = "__none__";

type SelectedTemplateRef =
  | { kind: BuiltinWorkflowTemplateKind }
  | { kind: "custom"; id: string };

interface StageAssignmentRowProps {
  index: number;
  stage: WorkflowStageSpec;
  allStages: readonly WorkflowStageSpec[];
  roleLabel: string;
  readOnly: boolean;
  isGitWorkspace: boolean;
  reusedSourceTask: Task | null;
  reusedProviderName?: string;
  readyProviders: readonly ProviderInfo[];
  disabled: boolean;
  onChange: (next: WorkflowStageSpec) => void;
}

function StageAssignmentRow({
  index,
  stage,
  allStages,
  roleLabel,
  readOnly,
  isGitWorkspace,
  reusedSourceTask,
  reusedProviderName,
  readyProviders,
  disabled,
  onChange,
}: StageAssignmentRowProps) {
  const t = useT();
  const { models } = useProviderModels(stage.provider || undefined);

  const resolvedModel = useMemo(() => {
    if (stage.model) {
      const exact = models.find((item) => item.id === stage.model);
      if (exact) return exact;
    }
    return models.find((item) => item.isDefault) ?? models[0];
  }, [models, stage.model]);

  const alignedEffort = alignEffortForModel(stage.effort, resolvedModel);

  const depLabels = useMemo(
    () =>
      stage.dependsOn.map(
        (depId) => allStages.find((item) => item.id === depId)?.title ?? depId,
      ),
    [allStages, stage.dependsOn],
  );

  const providerOptions = useMemo(
    () =>
      readyProviders.map((provider) => ({
        value: provider.id,
        label: providerLabel(provider),
      })),
    [readyProviders],
  );

  const modelOptions = useMemo(() => {
    const base = [
      {
        value: DEFAULT_MODEL_VALUE,
        label: t("workflows.launcher.defaultModel"),
      },
    ];
    return [
      ...base,
      ...models.map((model) => ({
        value: model.id,
        label: model.displayName,
      })),
    ];
  }, [models, t]);

  const effortOptions = useMemo(() => {
    const efforts = resolvedModel?.efforts ?? [];
    if (efforts.length === 0) return [];
    return [
      {
        value: DEFAULT_EFFORT_VALUE,
        label: t("workflows.launcher.defaultEffort"),
      },
      ...efforts.map((effort) => ({
        value: effort,
        label: effortLabels[effort],
      })),
    ];
  }, [resolvedModel, t]);

  return (
    <div
      className="workflow-stage-assign"
      data-testid={`workflow-stage-assign-${stage.id}`}
    >
      <div className="workflow-stage-assign-meta">
        <span className="workflow-stage-step-index">{index + 1}</span>
        <div className="workflow-stage-assign-titles">
          <div className="workflow-stage-assign-head">
            <span className="workflow-stage-assign-name">{stage.title}</span>
            <span className="workflow-chip">{roleLabel}</span>
            {stage.parallelGroup && (
              <span className="workflow-chip workflow-chip--accent">
                {t("workflows.launcher.parallelTag")}
              </span>
            )}
            {readOnly && (
              <span className="workflow-chip">
                {t("workflows.launcher.readOnlyTag")}
              </span>
            )}
            {reusedSourceTask && (
              <span className="workflow-chip workflow-chip--accent">
                <Link2 size={11} aria-hidden="true" />
                <span>{t("workflows.launcher.reusedStageTag")}</span>
              </span>
            )}
            {!reusedSourceTask &&
              isGitWorkspace &&
              !readOnly &&
              Boolean(stage.useWorktree) && (
                <span className="workflow-chip workflow-chip--worktree">
                  <GitBranch size={11} aria-hidden="true" />
                  <span>{t("workflows.launcher.worktreeTag")}</span>
                </span>
              )}
          </div>
          {depLabels.length > 0 && (
            <span className="workflow-stage-assign-deps">
              {t("workflows.detail.dependsOn", {
                deps: depLabels.join(" + "),
              })}
            </span>
          )}
        </div>
      </div>

      {reusedSourceTask ? (
        <div
          className="workflow-stage-reused-row"
          data-testid={`workflow-stage-reused-${stage.id}`}
        >
          <span className="workflow-agent-pill">
            <ProviderDot provider={reusedSourceTask.provider} />
            <span>{reusedProviderName ?? reusedSourceTask.provider}</span>
          </span>
          {reusedSourceTask.worktree?.branch && (
            <span className="workflow-chip workflow-chip--worktree">
              <GitBranch size={11} aria-hidden="true" />
              <span>{reusedSourceTask.worktree.branch}</span>
            </span>
          )}
          <span className="workflow-stage-reused-hint">
            {t("workflows.launcher.reusedStageHint", {
              title: reusedSourceTask.title,
            })}
          </span>
        </div>
      ) : (
        <>
          <div className="workflow-stage-assign-controls">
            <div className="workflow-provider-select-wrap">
              {stage.provider && <ProviderDot provider={stage.provider} />}
              <Select
                label={t("workflows.launcher.providerAria", {
                  stage: stage.title,
                })}
                value={stage.provider}
                disabled={disabled || providerOptions.length === 0}
                options={providerOptions}
                onValueChange={(nextProvider) =>
                  onChange({
                    ...stage,
                    provider: nextProvider,
                    model: null,
                    effort: null,
                  })
                }
              />
            </div>

            <Select
              label={t("workflows.launcher.modelAria", { stage: stage.title })}
              value={stage.model ?? DEFAULT_MODEL_VALUE}
              disabled={disabled || providerOptions.length === 0}
              options={modelOptions}
              onValueChange={(nextModel) => {
                const picked =
                  nextModel === DEFAULT_MODEL_VALUE ? null : nextModel;
                const targetModel = picked
                  ? models.find((item) => item.id === picked)
                  : (models.find((item) => item.isDefault) ?? models[0]);
                onChange({
                  ...stage,
                  model: picked,
                  effort: alignEffortForModel(stage.effort, targetModel),
                });
              }}
            />

            {effortOptions.length > 0 && (
              <Select
                label={t("workflows.launcher.effortAria", {
                  stage: stage.title,
                })}
                value={alignedEffort ?? DEFAULT_EFFORT_VALUE}
                disabled={disabled}
                options={effortOptions}
                onValueChange={(nextEffort) =>
                  onChange({
                    ...stage,
                    effort:
                      nextEffort === DEFAULT_EFFORT_VALUE
                        ? null
                        : (nextEffort as Effort),
                  })
                }
              />
            )}
          </div>

          {isGitWorkspace && (
            <div
              className="workflow-stage-worktree-row"
              data-disabled={readOnly || undefined}
            >
              <div className="workflow-stage-worktree-label">
                <GitBranch size={12} aria-hidden="true" />
                <label htmlFor={`wf-launch-wt-${stage.id}`}>
                  {t("workflows.launcher.worktreeToggleLabel")}
                </label>
                {readOnly && (
                  <span className="workflow-stage-worktree-hint">
                    {t("workflows.launcher.worktreeReadOnlyDisabledHint")}
                  </span>
                )}
              </div>
              <Switch
                id={`wf-launch-wt-${stage.id}`}
                checked={Boolean(!readOnly && stage.useWorktree)}
                disabled={disabled || readOnly}
                aria-label={t("workflows.launcher.worktreeToggleAria", {
                  stage: stage.title,
                })}
                onCheckedChange={(checked) =>
                  onChange({
                    ...stage,
                    useWorktree: readOnly ? false : checked,
                  })
                }
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Launcher surface for choosing a built-in or custom workflow template and assigning per-stage agents. */
export function WorkflowLauncher() {
  const t = useT();
  const providers = useProvidersStore((state) => state.providers);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const activeWorkspaceId = useWorkspacesStore(
    (state) => state.activeWorkspaceId,
  );
  const tasks = useTasksStore((state) => state.tasks);
  const defaultApprovalPolicy = useSettingsStore(
    (state) => state.settings.defaultApprovalPolicy,
  );
  const customTemplates = useWorkflowsStore((state) => state.templates);
  const templatesReady = useWorkflowsStore((state) => state.templatesReady);
  const pendingSourceTaskId = useWorkflowsStore(
    (state) => state.pendingSourceTaskId,
  );
  const setPendingSourceTaskId = useWorkflowsStore(
    (state) => state.setPendingSourceTaskId,
  );
  const loadTemplates = useWorkflowsStore((state) => state.loadTemplates);
  const removeTemplate = useWorkflowsStore((state) => state.removeTemplate);
  const exportTemplate = useWorkflowsStore((state) => state.exportTemplate);
  const createWorkflow = useWorkflowsStore((state) => state.create);
  const selectWorkflow = useUiStore((state) => state.selectWorkflow);

  const visibleWorkspaces = useMemo(
    () => workspaces.filter((ws) => !ws.archived && !isScratchWorkspace(ws.id)),
    [workspaces],
  );

  const [selectedRef, setSelectedRef] = useState<SelectedTemplateRef>({
    kind: "implementReviewFix",
  });
  const [workspaceId, setWorkspaceId] = useState<string>(() => {
    if (pendingSourceTaskId) {
      const pendingTask = tasks.find((item) => item.id === pendingSourceTaskId);
      if (pendingTask && isTaskEligibleForWorkflowPromote(pendingTask)) {
        return isScratchWorkspace(pendingTask.workspaceId)
          ? SCRATCH_WORKSPACE_ID
          : pendingTask.workspaceId;
      }
    }
    if (
      activeWorkspaceId &&
      visibleWorkspaces.some((ws) => ws.id === activeWorkspaceId)
    ) {
      return activeWorkspaceId;
    }
    return visibleWorkspaces[0]?.id ?? SCRATCH_WORKSPACE_ID;
  });
  const [sourceTaskId, setSourceTaskId] = useState<string | null>(() => {
    if (pendingSourceTaskId) {
      const pendingTask = tasks.find((item) => item.id === pendingSourceTaskId);
      if (pendingTask && isTaskEligibleForWorkflowPromote(pendingTask)) {
        return pendingTask.id;
      }
    }
    return null;
  });
  const [title, setTitle] = useState("");
  const [autoFilledGoal, setAutoFilledGoal] = useState<string | null>(() => {
    if (pendingSourceTaskId) {
      const pendingTask = tasks.find((item) => item.id === pendingSourceTaskId);
      if (pendingTask && isTaskEligibleForWorkflowPromote(pendingTask)) {
        return pendingTask.title;
      }
    }
    return null;
  });
  const [goal, setGoal] = useState<string>(() => {
    if (pendingSourceTaskId) {
      const pendingTask = tasks.find((item) => item.id === pendingSourceTaskId);
      if (pendingTask && isTaskEligibleForWorkflowPromote(pendingTask)) {
        return pendingTask.title;
      }
    }
    return "";
  });
  const [approvalPolicy, setApprovalPolicy] = useState<ApprovalPolicy>(
    defaultApprovalPolicy,
  );
  const [submitting, setSubmitting] = useState(false);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editorDraft, setEditorDraft] =
    useState<SaveCustomWorkflowTemplateInput | null>(null);
  const [editorIsEditing, setEditorIsEditing] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] =
    useState<CustomWorkflowTemplate | null>(null);
  const [deletingTemplate, setDeletingTemplate] = useState(false);

  useEffect(() => {
    if (!templatesReady) {
      void loadTemplates().catch(() => undefined);
    }
  }, [templatesReady, loadTemplates]);

  // Consume one-shot promote request triggered from sidebar TaskRow context menu.
  useEffect(() => {
    if (!pendingSourceTaskId) return;
    const found = tasks.find((item) => item.id === pendingSourceTaskId);
    setPendingSourceTaskId(null);
    if (!found || !isTaskEligibleForWorkflowPromote(found)) return;
    const nextWsId = isScratchWorkspace(found.workspaceId)
      ? SCRATCH_WORKSPACE_ID
      : found.workspaceId;
    setWorkspaceId(nextWsId);
    setSourceTaskId(found.id);
    setGoal((prev) => {
      if (
        !prev.trim() ||
        (autoFilledGoal !== null && prev === autoFilledGoal)
      ) {
        setAutoFilledGoal(found.title);
        return found.title;
      }
      return prev;
    });
  }, [pendingSourceTaskId, tasks, setPendingSourceTaskId, autoFilledGoal]);

  const selectedWorkspace = useMemo(
    () => visibleWorkspaces.find((ws) => ws.id === workspaceId) ?? null,
    [visibleWorkspaces, workspaceId],
  );
  const targetHostId = selectedWorkspace?.sshHostId ?? null;
  const isScratch = isScratchWorkspace(workspaceId);
  const isGitWorkspace = Boolean(!isScratch && selectedWorkspace?.isGit);

  const providerNameById = useMemo(
    () =>
      new Map(
        providers.map((provider) => [provider.id, providerLabel(provider)]),
      ),
    [providers],
  );

  const eligibleSourceTasks = useMemo(
    () =>
      tasks
        .filter((task) => {
          if (!isTaskEligibleForWorkflowPromote(task)) return false;
          const taskWsId = isScratchWorkspace(task.workspaceId)
            ? SCRATCH_WORKSPACE_ID
            : task.workspaceId;
          return taskWsId === workspaceId;
        })
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [tasks, workspaceId],
  );

  const selectedSourceTask = useMemo(
    () =>
      sourceTaskId
        ? (eligibleSourceTasks.find((item) => item.id === sourceTaskId) ?? null)
        : null,
    [eligibleSourceTasks, sourceTaskId],
  );

  const readyProviders = useMemo(
    () =>
      providers.filter((provider) => {
        if (provider.status !== "ready") return false;
        if (isScratch) return true;
        const remote = parseRemoteProviderId(provider.id);
        return (remote?.hostId ?? null) === targetHostId;
      }),
    [providers, isScratch, targetHostId],
  );

  const readyProviderIds = useMemo(
    () => readyProviders.map((provider) => provider.id),
    [readyProviders],
  );

  const activeCustomTemplate = useMemo(
    () =>
      selectedRef.kind === "custom"
        ? (customTemplates.find((tpl) => tpl.id === selectedRef.id) ?? null)
        : null,
    [selectedRef, customTemplates],
  );

  // If the selected custom template was deleted, fall back cleanly to the default preset.
  useEffect(() => {
    if (selectedRef.kind === "custom" && !activeCustomTemplate) {
      setSelectedRef({ kind: "implementReviewFix" });
    }
  }, [selectedRef, activeCustomTemplate]);

  const [stages, setStages] = useState<WorkflowStageSpec[]>(() =>
    buildDefaultStageSpecs("implementReviewFix", readyProviderIds, t),
  );

  function handleSelectBuiltin(kind: BuiltinWorkflowTemplateKind) {
    setSelectedRef({ kind });
    setStages(buildDefaultStageSpecs(kind, readyProviderIds, t));
  }

  function handleSelectCustom(template: CustomWorkflowTemplate) {
    setSelectedRef({ kind: "custom", id: template.id });
    setStages(buildStageSpecsFromCustomTemplate(template, readyProviderIds));
  }

  function handleOpenCreateTemplate() {
    setEditorIsEditing(false);
    setEditorDraft(createBlankCustomTemplateDraft(t));
    setEditorOpen(true);
  }

  function handleCloneBuiltin(kind: BuiltinWorkflowTemplateKind) {
    setEditorIsEditing(false);
    setEditorDraft(cloneBuiltinToCustomTemplateDraft(kind, t));
    setEditorOpen(true);
  }

  function handleEditCustom(template: CustomWorkflowTemplate) {
    setEditorIsEditing(true);
    setEditorDraft({
      id: template.id,
      name: template.name,
      description: template.description,
      badge: template.badge ?? null,
      stages: structuredClone(template.stages),
    });
    setEditorOpen(true);
  }

  async function handleExportCustomTemplate(
    template: CustomWorkflowTemplate,
    mode: "copy" | "download",
  ) {
    try {
      const json = await exportTemplate(template.id);
      if (mode === "copy") {
        await navigator.clipboard.writeText(json);
        toast(t("workflows.customTemplate.copiedJsonToast"));
      } else {
        downloadWorkflowTemplateJson(template.name, json);
        toast(t("workflows.customTemplate.exportedJsonToast"));
      }
    } catch (error) {
      reportError(error);
    }
  }

  function handleSelectSourceTask(nextValue: string) {
    if (nextValue === NONE_SOURCE_TASK_VALUE) {
      setSourceTaskId(null);
      if (autoFilledGoal !== null && goal === autoFilledGoal) {
        setGoal("");
      }
      setAutoFilledGoal(null);
      return;
    }
    const picked = eligibleSourceTasks.find((item) => item.id === nextValue);
    if (!picked) {
      setSourceTaskId(null);
      return;
    }
    setSourceTaskId(picked.id);
    if (!goal.trim() || (autoFilledGoal !== null && goal === autoFilledGoal)) {
      setGoal(picked.title);
      setAutoFilledGoal(picked.title);
    }
  }

  async function handleConfirmDeleteTemplate() {
    if (!deleteTarget || deletingTemplate) return;
    setDeletingTemplate(true);
    try {
      const removedId = deleteTarget.id;
      await removeTemplate(removedId);
      if (selectedRef.kind === "custom" && selectedRef.id === removedId) {
        handleSelectBuiltin("implementReviewFix");
      }
      toast(t("workflows.customTemplate.deletedToast"));
      setDeleteTarget(null);
    } catch (error) {
      reportError(error);
    } finally {
      setDeletingTemplate(false);
    }
  }

  // Keep stage labels localized, custom template edits reflected, and provider assignments valid.
  useEffect(() => {
    const defaults =
      selectedRef.kind === "custom" && activeCustomTemplate
        ? buildStageSpecsFromCustomTemplate(
            activeCustomTemplate,
            readyProviderIds,
          )
        : buildDefaultStageSpecs(
            selectedRef.kind === "custom"
              ? "implementReviewFix"
              : selectedRef.kind,
            readyProviderIds,
            t,
          );
    const defaultsById = new Map(defaults.map((item) => [item.id, item]));
    const validSet = new Set(readyProviderIds);
    setStages((prev) => {
      if (
        prev.length !== defaults.length ||
        prev.some((stage, idx) => stage.id !== defaults[idx]?.id)
      ) {
        return defaults;
      }
      let changed = false;
      const next = prev.map((stage, idx) => {
        const def = defaultsById.get(stage.id) ?? defaults[idx];
        const providerValid =
          Boolean(stage.provider) && validSet.has(stage.provider);
        const nextProvider = providerValid
          ? stage.provider
          : (def?.provider ?? "");
        const nextTitle = def?.title ?? stage.title;
        const nextRole = def?.role ?? stage.role;
        const nextPrompt = def?.promptTemplate ?? stage.promptTemplate;
        const nextReadOnly = def?.readOnly ?? stage.readOnly ?? null;
        const nextUseWorktree =
          nextReadOnly === true ? false : (stage.useWorktree ?? null);
        const nextParallel = def?.parallelGroup ?? null;
        const nextDeps = def?.dependsOn ?? stage.dependsOn;
        const depsChanged =
          nextDeps.length !== stage.dependsOn.length ||
          nextDeps.some((dep, depIdx) => dep !== stage.dependsOn[depIdx]);
        if (
          nextProvider === stage.provider &&
          nextTitle === stage.title &&
          nextRole === stage.role &&
          nextPrompt === stage.promptTemplate &&
          nextReadOnly === (stage.readOnly ?? null) &&
          nextUseWorktree === (stage.useWorktree ?? null) &&
          nextParallel === (stage.parallelGroup ?? null) &&
          !depsChanged
        ) {
          return stage;
        }
        changed = true;
        return {
          ...stage,
          title: nextTitle,
          role: nextRole,
          promptTemplate: nextPrompt,
          readOnly: nextReadOnly,
          useWorktree: nextUseWorktree,
          parallelGroup: nextParallel,
          dependsOn: [...nextDeps],
          provider: nextProvider,
          model: providerValid ? stage.model : null,
          effort: providerValid ? stage.effort : null,
        };
      });
      return changed ? next : prev;
    });
  }, [readyProviderIds, selectedRef, activeCustomTemplate, t]);

  const builtinTemplateDef =
    selectedRef.kind === "custom"
      ? null
      : getWorkflowTemplate(selectedRef.kind);

  const workspaceOptions = useMemo(
    () => [
      ...visibleWorkspaces.map((ws) => ({
        value: ws.id,
        label: ws.sshHostId ? `${ws.name} (SSH)` : ws.name,
      })),
      {
        value: SCRATCH_WORKSPACE_ID,
        label: t("workflows.launcher.scratchWorkspace"),
      },
    ],
    [visibleWorkspaces, t],
  );

  const policyOptions = useMemo(
    () =>
      approvalOptions.map((opt) => ({
        value: opt.value,
        label: opt.label,
      })),
    [],
  );

  const sourceTaskOptions = useMemo(
    () => [
      {
        value: NONE_SOURCE_TASK_VALUE,
        label: t("workflows.launcher.sourceTaskNone"),
      },
      ...eligibleSourceTasks.map((task) => ({
        value: task.id,
        label: `${task.title} (${providerNameById.get(task.provider) ?? task.provider})`,
      })),
    ],
    [eligibleSourceTasks, providerNameById, t],
  );

  const firstEntryStageId = useMemo(
    () => stages.find((stage) => stage.dependsOn.length === 0)?.id ?? null,
    [stages],
  );

  const nonReusedStages = useMemo(
    () =>
      stages.filter(
        (stage) => !(selectedSourceTask && stage.id === firstEntryStageId),
      ),
    [stages, selectedSourceTask, firstEntryStageId],
  );

  const canSubmit =
    !submitting &&
    goal.trim().length > 0 &&
    stages.length > 0 &&
    (nonReusedStages.length === 0 || readyProviders.length > 0) &&
    nonReusedStages.every((stage) => Boolean(stage.provider.trim()));

  async function handleLaunch() {
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      const isCustom =
        selectedRef.kind === "custom" && Boolean(activeCustomTemplate);
      const created = await createWorkflow({
        template: isCustom
          ? "custom"
          : selectedRef.kind === "custom"
            ? "implementReviewFix"
            : selectedRef.kind,
        templateId: isCustom ? (activeCustomTemplate?.id ?? null) : null,
        templateName: isCustom ? (activeCustomTemplate?.name ?? null) : null,
        title: title.trim() || null,
        workspaceId,
        goal: goal.trim(),
        stages,
        approvalPolicy,
        sourceTaskId: selectedSourceTask?.id ?? null,
      });
      toast(t("workflows.launcher.createdToast"));
      selectWorkflow(created.id);
    } catch (error) {
      reportError(error);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="workflows-page">
      <WorkspaceHeader
        icon={<Workflow size={16} aria-hidden="true" />}
        title={t("workflows.title")}
      />
      <ScrollArea className="workflows-scroll">
        <div className="workflow-launcher">
          <div className="workflow-launcher-header">
            <h2 className="workflow-launcher-title">
              {t("workflows.launcher.title")}
            </h2>
            <p className="workflow-launcher-subtitle">
              {t("workflows.launcher.subtitle")}
            </p>
          </div>

          <section
            className="workflow-section"
            aria-labelledby="workflow-choose-template-heading"
          >
            <div className="workflow-section-head">
              <h2
                id="workflow-choose-template-heading"
                className="workflow-section-title"
              >
                {t("workflows.launcher.chooseTemplate")}
              </h2>
              <div className="workflow-section-actions">
                <Button
                  variant="ghost"
                  disabled={submitting}
                  onClick={() => setImportOpen(true)}
                >
                  <Upload size={14} aria-hidden="true" />
                  <span>{t("workflows.customTemplate.importBtn")}</span>
                </Button>
                <Button
                  variant="ghost"
                  disabled={submitting}
                  onClick={handleOpenCreateTemplate}
                >
                  <Plus size={14} aria-hidden="true" />
                  <span>{t("workflows.customTemplate.newBtn")}</span>
                </Button>
              </div>
            </div>
            <div className="workflow-template-grid">
              {WORKFLOW_TEMPLATES.map((item, itemIdx) => {
                const selected = selectedRef.kind === item.kind;
                return (
                  <div
                    key={item.kind}
                    className="workflow-template-card-shell"
                    data-selected={selected || undefined}
                  >
                    <button
                      type="button"
                      className="workflow-template-card"
                      aria-pressed={selected}
                      onClick={() => handleSelectBuiltin(item.kind)}
                    >
                      <div className="workflow-template-card-top">
                        <span className="workflow-template-card-name">
                          {t(item.nameKey)}
                        </span>
                        <span className="workflow-chip workflow-chip--accent">
                          {t(item.badgeKey)}
                        </span>
                      </div>
                      <p className="workflow-template-card-desc">
                        {t(item.taglineKey)}
                      </p>
                      <div className="workflow-template-card-flow">
                        {item.stages.map((st, stIdx) => (
                          <span
                            key={st.id}
                            className="workflow-template-flow-item"
                          >
                            {stIdx > 0 && (
                              <ArrowRight
                                size={11}
                                className="workflow-flow-arrow"
                                aria-hidden="true"
                              />
                            )}
                            <span className="workflow-template-flow-pill">
                              {t(st.titleKey)}
                            </span>
                          </span>
                        ))}
                      </div>
                    </button>
                    <div className="workflow-template-card-actions">
                      <IconButton
                        label={t("workflows.customTemplate.cloneAria", {
                          index: itemIdx + 1,
                        })}
                        title={t("workflows.customTemplate.cloneTitle", {
                          name: t(item.nameKey),
                        })}
                        data-testid={`workflow-template-clone-${item.kind}`}
                        disabled={submitting}
                        onClick={() => handleCloneBuiltin(item.kind)}
                      >
                        <Copy size={13} aria-hidden="true" />
                      </IconButton>
                    </div>
                  </div>
                );
              })}

              {customTemplates.map((tpl) => {
                const selected =
                  selectedRef.kind === "custom" && selectedRef.id === tpl.id;
                return (
                  <div
                    key={tpl.id}
                    className="workflow-template-card-shell"
                    data-selected={selected || undefined}
                    data-testid={`workflow-custom-template-card-${tpl.id}`}
                  >
                    <button
                      type="button"
                      className="workflow-template-card"
                      aria-pressed={selected}
                      onClick={() => handleSelectCustom(tpl)}
                    >
                      <div className="workflow-template-card-top">
                        <span className="workflow-template-card-name">
                          {tpl.name}
                        </span>
                        <span className="workflow-template-card-badges">
                          <span className="workflow-chip workflow-chip--accent">
                            {tpl.badge?.trim() ||
                              t("workflows.template.custom.badge")}
                          </span>
                          <span className="workflow-chip">
                            {t("workflows.customTemplate.stagesCount", {
                              count: tpl.stages.length,
                            })}
                          </span>
                        </span>
                      </div>
                      {tpl.description.trim() && (
                        <p className="workflow-template-card-desc">
                          {tpl.description}
                        </p>
                      )}
                      <div className="workflow-template-card-flow">
                        {tpl.stages.map((st, stIdx) => (
                          <span
                            key={st.id}
                            className="workflow-template-flow-item"
                          >
                            {stIdx > 0 && (
                              <ArrowRight
                                size={11}
                                className="workflow-flow-arrow"
                                aria-hidden="true"
                              />
                            )}
                            <span className="workflow-template-flow-pill">
                              {st.title}
                            </span>
                          </span>
                        ))}
                      </div>
                    </button>
                    <div className="workflow-template-card-actions">
                      <IconButton
                        label={t("workflows.customTemplate.copyJsonAria", {
                          name: tpl.name,
                        })}
                        disabled={submitting}
                        onClick={() =>
                          void handleExportCustomTemplate(tpl, "copy")
                        }
                      >
                        <ClipboardCopy size={13} aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={t("workflows.customTemplate.exportJsonAria", {
                          name: tpl.name,
                        })}
                        disabled={submitting}
                        onClick={() =>
                          void handleExportCustomTemplate(tpl, "download")
                        }
                      >
                        <Download size={13} aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={t("workflows.customTemplate.editAria", {
                          name: tpl.name,
                        })}
                        disabled={submitting}
                        onClick={() => handleEditCustom(tpl)}
                      >
                        <Pencil size={13} aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={t("workflows.customTemplate.deleteAria", {
                          name: tpl.name,
                        })}
                        disabled={submitting}
                        onClick={() => setDeleteTarget(tpl)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </IconButton>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          <section className="workflow-section workflow-form-grid">
            <div className="workflow-field">
              <label htmlFor="workflow-workspace-select">
                {t("workflows.launcher.workspaceLabel")}
              </label>
              <Select
                id="workflow-workspace-select"
                label={t("workflows.launcher.workspaceAria")}
                value={workspaceId}
                options={workspaceOptions}
                disabled={submitting}
                onValueChange={(nextWs) => {
                  setWorkspaceId(nextWs);
                  setSourceTaskId((prev) => {
                    if (!prev) return null;
                    const found = tasks.find((item) => item.id === prev);
                    if (!found) return null;
                    const taskWs = isScratchWorkspace(found.workspaceId)
                      ? SCRATCH_WORKSPACE_ID
                      : found.workspaceId;
                    return taskWs === nextWs ? prev : null;
                  });
                }}
              />
            </div>

            <div className="workflow-field">
              <label htmlFor="workflow-approval-select">
                {t("workflows.launcher.approvalLabel")}
              </label>
              <Select
                id="workflow-approval-select"
                label={t("workflows.launcher.approvalAria")}
                value={approvalPolicy}
                options={policyOptions}
                disabled={submitting}
                onValueChange={(next) =>
                  setApprovalPolicy(next as ApprovalPolicy)
                }
              />
            </div>

            <div className="workflow-field workflow-field--full">
              <label htmlFor="workflow-source-task-select">
                {t("workflows.launcher.sourceTaskLabel")}
              </label>
              <Select
                id="workflow-source-task-select"
                label={t("workflows.launcher.sourceTaskAria")}
                value={selectedSourceTask?.id ?? NONE_SOURCE_TASK_VALUE}
                options={sourceTaskOptions}
                disabled={submitting}
                onValueChange={handleSelectSourceTask}
              />
              {eligibleSourceTasks.length === 0 && !selectedSourceTask && (
                <span className="workflow-source-empty-hint">
                  {t("workflows.launcher.sourceTaskEmpty")}
                </span>
              )}
              {selectedSourceTask && (
                <div
                  className="workflow-source-banner"
                  data-testid="workflow-source-task-banner"
                >
                  <div className="workflow-source-banner-text">
                    <Link2 size={14} aria-hidden="true" />
                    <span>
                      {t("workflows.launcher.sourceTaskBanner", {
                        title: selectedSourceTask.title,
                      })}
                    </span>
                  </div>
                  <Button
                    variant="ghost"
                    disabled={submitting}
                    onClick={() =>
                      handleSelectSourceTask(NONE_SOURCE_TASK_VALUE)
                    }
                  >
                    {t("workflows.launcher.sourceTaskClearBtn")}
                  </Button>
                </div>
              )}
            </div>

            <div className="workflow-field workflow-field--full">
              <label htmlFor="workflow-title-input">
                {t("workflows.launcher.titleLabel")}
              </label>
              <Input
                id="workflow-title-input"
                value={title}
                disabled={submitting}
                placeholder={t("workflows.launcher.titlePlaceholder")}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>

            <div className="workflow-field workflow-field--full">
              <label htmlFor="workflow-goal-input">
                {t("workflows.launcher.goalLabel")}
              </label>
              <Textarea
                id="workflow-goal-input"
                rows={3}
                value={goal}
                disabled={submitting}
                placeholder={t("workflows.launcher.goalPlaceholder")}
                onChange={(event) => setGoal(event.target.value)}
              />
            </div>
          </section>

          <section
            className="workflow-section"
            aria-labelledby="workflow-stages-heading"
          >
            <div className="workflow-section-head">
              <h2
                id="workflow-stages-heading"
                className="workflow-section-title"
              >
                <Layers size={14} aria-hidden="true" />
                <span>{t("workflows.launcher.stagesTitle")}</span>
              </h2>
              <span className="workflow-readonly-hint">
                <ShieldCheck size={13} aria-hidden="true" />
                <span>{t("workflows.launcher.readOnlyHint")}</span>
              </span>
            </div>

            {readyProviders.length === 0 ? (
              <div className="workflow-warning-banner" role="alert">
                {t("workflows.launcher.noReadyProviders")}
              </div>
            ) : (
              <div className="workflow-stage-assign-list">
                {stages.map((stage, idx) => {
                  const defStage = builtinTemplateDef?.stages.find(
                    (item) => item.id === stage.id,
                  );
                  const roleLabel = defStage
                    ? t(defStage.roleLabelKey)
                    : getWorkflowRoleLabel(stage.role, t);
                  const readOnly =
                    stage.readOnly ?? defStage?.readOnly ?? false;
                  const reusedForThisStage =
                    stage.id === firstEntryStageId ? selectedSourceTask : null;
                  return (
                    <StageAssignmentRow
                      key={stage.id}
                      index={idx}
                      stage={stage}
                      allStages={stages}
                      roleLabel={roleLabel}
                      readOnly={readOnly}
                      isGitWorkspace={isGitWorkspace}
                      reusedSourceTask={reusedForThisStage}
                      reusedProviderName={
                        reusedForThisStage
                          ? (providerNameById.get(
                              reusedForThisStage.provider,
                            ) ?? reusedForThisStage.provider)
                          : undefined
                      }
                      readyProviders={readyProviders}
                      disabled={submitting}
                      onChange={(next) =>
                        setStages((prev) =>
                          prev.map((item, i) => (i === idx ? next : item)),
                        )
                      }
                    />
                  );
                })}
              </div>
            )}
          </section>

          <footer className="workflow-launcher-footer">
            <Button
              variant="primary"
              disabled={!canSubmit}
              onClick={() => void handleLaunch()}
            >
              <Play size={14} aria-hidden="true" />
              <span>
                {submitting
                  ? t("workflows.launcher.launching")
                  : t("workflows.launcher.launch")}
              </span>
            </Button>
          </footer>
        </div>
      </ScrollArea>

      <WorkflowTemplateEditorDialog
        open={editorOpen}
        initialDraft={editorDraft}
        isEditing={editorIsEditing}
        readyProviders={readyProviders}
        onOpenChange={setEditorOpen}
        onSaved={(saved) => handleSelectCustom(saved)}
      />

      <WorkflowTemplateImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={(imported) => handleSelectCustom(imported)}
      />

      <Dialog.Root
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !deletingTemplate) setDeleteTarget(null);
        }}
      >
        <Dialog.Content size="sm">
          <Dialog.Title className="ui-dialog-title">
            {t("workflows.customTemplate.deleteDialogTitle")}
          </Dialog.Title>
          <Dialog.Description className="ui-dialog-description">
            {deleteTarget
              ? t("workflows.customTemplate.deleteDialogBody", {
                  name: deleteTarget.name,
                })
              : ""}
          </Dialog.Description>
          <DialogFooter>
            <Button
              variant="ghost"
              disabled={deletingTemplate}
              onClick={() => setDeleteTarget(null)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="danger"
              disabled={deletingTemplate}
              onClick={() => void handleConfirmDeleteTemplate()}
            >
              {t("workflows.customTemplate.deleteConfirm")}
            </Button>
          </DialogFooter>
        </Dialog.Content>
      </Dialog.Root>
    </div>
  );
}
