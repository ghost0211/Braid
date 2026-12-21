import type {
  ApprovalPolicy,
  Effort,
  ProviderInfo,
  WorkflowStageSpec,
  WorkflowTemplateKind,
} from "@braid/protocol-ts";
import { ArrowRight, Layers, Play, ShieldCheck, Workflow } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Input,
  ProviderDot,
  ScrollArea,
  Select,
  Textarea,
  toast,
  WorkspaceHeader,
} from "../../components/ui";
import { useT } from "../../i18n";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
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
  buildDefaultStageSpecs,
  getWorkflowTemplate,
  WORKFLOW_TEMPLATES,
} from "./templates";
import "./workflows.css";

const DEFAULT_MODEL_VALUE = "__default__";
const DEFAULT_EFFORT_VALUE = "__default__";

interface StageAssignmentRowProps {
  index: number;
  stage: WorkflowStageSpec;
  roleLabel: string;
  readOnly: boolean;
  readyProviders: readonly ProviderInfo[];
  disabled: boolean;
  onChange: (next: WorkflowStageSpec) => void;
}

function StageAssignmentRow({
  index,
  stage,
  roleLabel,
  readOnly,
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
          </div>
          {stage.dependsOn.length > 0 && (
            <span className="workflow-stage-assign-deps">
              {t("workflows.detail.dependsOn", {
                deps: stage.dependsOn.join(", "),
              })}
            </span>
          )}
        </div>
      </div>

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
            const picked = nextModel === DEFAULT_MODEL_VALUE ? null : nextModel;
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
            label={t("workflows.launcher.effortAria", { stage: stage.title })}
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
    </div>
  );
}

/** Launcher surface for choosing one of the 4 workflow templates and assigning per-stage agents. */
export function WorkflowLauncher() {
  const t = useT();
  const providers = useProvidersStore((state) => state.providers);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const activeWorkspaceId = useWorkspacesStore(
    (state) => state.activeWorkspaceId,
  );
  const defaultApprovalPolicy = useSettingsStore(
    (state) => state.settings.defaultApprovalPolicy,
  );
  const createWorkflow = useWorkflowsStore((state) => state.create);
  const selectWorkflow = useUiStore((state) => state.selectWorkflow);

  const visibleWorkspaces = useMemo(
    () => workspaces.filter((ws) => !ws.archived && !isScratchWorkspace(ws.id)),
    [workspaces],
  );

  const [template, setTemplate] =
    useState<WorkflowTemplateKind>("implementReviewFix");
  const [workspaceId, setWorkspaceId] = useState<string>(() => {
    if (
      activeWorkspaceId &&
      visibleWorkspaces.some((ws) => ws.id === activeWorkspaceId)
    ) {
      return activeWorkspaceId;
    }
    return visibleWorkspaces[0]?.id ?? SCRATCH_WORKSPACE_ID;
  });
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [approvalPolicy, setApprovalPolicy] = useState<ApprovalPolicy>(
    defaultApprovalPolicy,
  );
  const [submitting, setSubmitting] = useState(false);

  const selectedWorkspace = useMemo(
    () => visibleWorkspaces.find((ws) => ws.id === workspaceId) ?? null,
    [visibleWorkspaces, workspaceId],
  );
  const targetHostId = selectedWorkspace?.sshHostId ?? null;
  const isScratch = isScratchWorkspace(workspaceId);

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

  const [stages, setStages] = useState<WorkflowStageSpec[]>(() =>
    buildDefaultStageSpecs(template, readyProviderIds, t),
  );

  function handleSelectTemplate(nextTemplate: WorkflowTemplateKind) {
    setTemplate(nextTemplate);
    setStages(buildDefaultStageSpecs(nextTemplate, readyProviderIds, t));
  }

  // Keep stage labels localized and provider assignments valid when locale or available providers change.
  useEffect(() => {
    const defaults = buildDefaultStageSpecs(template, readyProviderIds, t);
    const defaultsById = new Map(defaults.map((item) => [item.id, item]));
    const validSet = new Set(readyProviderIds);
    setStages((prev) => {
      if (prev.length !== defaults.length) return defaults;
      let changed = false;
      const next = prev.map((stage, idx) => {
        const def = defaultsById.get(stage.id) ?? defaults[idx];
        const providerValid =
          Boolean(stage.provider) && validSet.has(stage.provider);
        const nextProvider = providerValid
          ? stage.provider
          : (def?.provider ?? "");
        const nextTitle = def?.title ?? stage.title;
        const nextPrompt = def?.promptTemplate ?? stage.promptTemplate;
        if (
          nextProvider === stage.provider &&
          nextTitle === stage.title &&
          nextPrompt === stage.promptTemplate
        ) {
          return stage;
        }
        changed = true;
        return {
          ...stage,
          title: nextTitle,
          promptTemplate: nextPrompt,
          provider: nextProvider,
          model: providerValid ? stage.model : null,
          effort: providerValid ? stage.effort : null,
        };
      });
      return changed ? next : prev;
    });
  }, [readyProviderIds, template, t]);

  const templateDef = getWorkflowTemplate(template);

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

  const canSubmit =
    !submitting &&
    goal.trim().length > 0 &&
    readyProviders.length > 0 &&
    stages.length > 0 &&
    stages.every((stage) => Boolean(stage.provider.trim()));

  async function handleLaunch() {
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      const created = await createWorkflow({
        template,
        title: title.trim() || null,
        workspaceId,
        goal: goal.trim(),
        stages,
        approvalPolicy,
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
            <h2
              id="workflow-choose-template-heading"
              className="workflow-section-title"
            >
              {t("workflows.launcher.chooseTemplate")}
            </h2>
            <div className="workflow-template-grid">
              {WORKFLOW_TEMPLATES.map((item) => {
                const selected = item.kind === template;
                return (
                  <button
                    key={item.kind}
                    type="button"
                    className="workflow-template-card"
                    data-selected={selected || undefined}
                    aria-pressed={selected}
                    onClick={() => handleSelectTemplate(item.kind)}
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
                onValueChange={(nextWs) => setWorkspaceId(nextWs)}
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
                  const defStage = templateDef.stages.find(
                    (item) => item.id === stage.id,
                  );
                  const roleLabel = defStage
                    ? t(defStage.roleLabelKey)
                    : stage.role;
                  return (
                    <StageAssignmentRow
                      key={stage.id}
                      index={idx}
                      stage={stage}
                      roleLabel={roleLabel}
                      readOnly={defStage?.readOnly ?? false}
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
    </div>
  );
}
