import type {
  CustomWorkflowStageTemplate,
  CustomWorkflowTemplate,
  ProviderInfo,
  SaveCustomWorkflowTemplateInput,
} from "@braid/protocol-ts";
import {
  AlertCircle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ClipboardCopy,
  Download,
  Plus,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  DialogFooter,
  IconButton,
  Input,
  Select,
  Switch,
  Textarea,
  toast,
} from "../../components/ui";
import { useT } from "../../i18n";
import { useWorkflowsStore } from "../../stores/workflows";
import { providerLabel } from "../composer/options";
import {
  createNextStageDraft,
  downloadWorkflowTemplateJson,
  MAX_CUSTOM_WORKFLOW_STAGES,
  validateCustomTemplateDraft,
  WORKFLOW_ROLE_PRESETS,
} from "./templates";

const AUTO_PROVIDER_VALUE = "__auto__";

interface WorkflowTemplateEditorDialogProps {
  open: boolean;
  initialDraft: SaveCustomWorkflowTemplateInput | null;
  isEditing: boolean;
  readyProviders: readonly ProviderInfo[];
  onOpenChange: (open: boolean) => void;
  onSaved: (saved: CustomWorkflowTemplate) => void;
}

/** Modal editor for creating, cloning, or editing user-defined reusable workflow templates. */
export function WorkflowTemplateEditorDialog({
  open,
  initialDraft,
  isEditing,
  readyProviders,
  onOpenChange,
  onSaved,
}: WorkflowTemplateEditorDialogProps) {
  const t = useT();
  const saveTemplate = useWorkflowsStore((state) => state.saveTemplate);
  const exportTemplate = useWorkflowsStore((state) => state.exportTemplate);

  const [draft, setDraft] = useState<SaveCustomWorkflowTemplateInput | null>(
    initialDraft,
  );
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    if (open && initialDraft) {
      setDraft(structuredClone(initialDraft));
    }
  }, [open, initialDraft]);

  const roleOptions = useMemo(
    () =>
      WORKFLOW_ROLE_PRESETS.map((preset) => ({
        value: preset.value,
        label: t(preset.labelKey),
      })),
    [t],
  );

  const providerOptions = useMemo(
    () => [
      {
        value: AUTO_PROVIDER_VALUE,
        label: t("workflows.customTemplate.stageDefaultAgentAuto"),
      },
      ...readyProviders.map((provider) => ({
        value: provider.id,
        label: providerLabel(provider),
      })),
    ],
    [readyProviders, t],
  );

  const validationError = useMemo(
    () => (draft ? validateCustomTemplateDraft(draft, t) : null),
    [draft, t],
  );

  if (!draft) return null;

  const canAddStage = draft.stages.length < MAX_CUSTOM_WORKFLOW_STAGES;

  function updateStage(
    index: number,
    updater: (
      stage: CustomWorkflowStageTemplate,
    ) => CustomWorkflowStageTemplate,
  ) {
    setDraft((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        stages: prev.stages.map((st, idx) =>
          idx === index ? updater(st) : st,
        ),
      };
    });
  }

  function handleAddStage() {
    setDraft((prev) => {
      if (!prev || prev.stages.length >= MAX_CUSTOM_WORKFLOW_STAGES) {
        return prev;
      }
      const next = createNextStageDraft(prev.stages, t);
      return { ...prev, stages: [...prev.stages, next] };
    });
  }

  function handleRemoveStage(index: number) {
    setDraft((prev) => {
      if (!prev || prev.stages.length <= 1) return prev;
      const removedId = prev.stages[index]?.id;
      const remaining = prev.stages
        .filter((_, idx) => idx !== index)
        .map((st) => ({
          ...st,
          dependsOn: removedId
            ? st.dependsOn.filter((dep) => dep !== removedId)
            : st.dependsOn,
        }));
      return { ...prev, stages: remaining };
    });
  }

  function handleMoveStage(index: number, delta: -1 | 1) {
    setDraft((prev) => {
      if (!prev) return prev;
      const target = index + delta;
      if (target < 0 || target >= prev.stages.length) return prev;
      const nextStages = [...prev.stages];
      const [moved] = nextStages.splice(index, 1);
      nextStages.splice(target, 0, moved);
      return { ...prev, stages: nextStages };
    });
  }

  function handleToggleDep(stageIndex: number, depId: string) {
    updateStage(stageIndex, (stage) => {
      const exists = stage.dependsOn.includes(depId);
      return {
        ...stage,
        dependsOn: exists
          ? stage.dependsOn.filter((item) => item !== depId)
          : [...stage.dependsOn, depId],
      };
    });
  }

  async function handleExportJson(mode: "copy" | "download") {
    if (!draft?.id || exporting) return;
    setExporting(true);
    try {
      const json = await exportTemplate(draft.id);
      if (mode === "copy") {
        await navigator.clipboard.writeText(json);
        toast(t("workflows.customTemplate.copiedJsonToast"));
      } else {
        downloadWorkflowTemplateJson(draft.name, json);
        toast(t("workflows.customTemplate.exportedJsonToast"));
      }
    } catch (error) {
      reportError(error);
    } finally {
      setExporting(false);
    }
  }

  async function handleSave() {
    if (!draft || validationError || saving) return;
    setSaving(true);
    try {
      const saved = await saveTemplate({
        id: draft.id ?? null,
        name: draft.name.trim(),
        description: draft.description.trim(),
        badge: draft.badge?.trim() || null,
        stages: draft.stages.map((stage) => ({
          ...stage,
          title: stage.title.trim(),
          role: stage.role.trim() || "custom",
          defaultProvider: stage.defaultProvider?.trim() || null,
          defaultModel: stage.defaultModel?.trim() || null,
          parallelGroup: stage.parallelGroup?.trim() || null,
          promptTemplate: stage.promptTemplate.trim(),
          useWorktree: stage.readOnly ? false : Boolean(stage.useWorktree),
        })),
      });
      toast(t("workflows.customTemplate.savedToast", { name: saved.name }));
      onSaved(saved);
      onOpenChange(false);
    } catch (error) {
      reportError(error);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!saving) onOpenChange(nextOpen);
      }}
    >
      <Dialog.Content
        size="lg"
        className="workflow-template-editor-dialog"
        data-testid="workflow-template-editor-dialog"
      >
        <Dialog.Title className="ui-dialog-title">
          {isEditing
            ? t("workflows.customTemplate.editTitle")
            : t("workflows.customTemplate.createTitle")}
        </Dialog.Title>
        <Dialog.Description className="ui-dialog-description">
          {t("workflows.customTemplate.dialogDesc")}
        </Dialog.Description>

        <div className="workflow-editor-body">
          <div className="workflow-editor-meta-grid">
            <div className="workflow-field">
              <label htmlFor="workflow-tpl-name">
                {t("workflows.customTemplate.nameLabel")}
              </label>
              <Input
                id="workflow-tpl-name"
                value={draft.name}
                disabled={saving}
                placeholder={t("workflows.customTemplate.namePlaceholder")}
                onChange={(event) =>
                  setDraft((prev) =>
                    prev ? { ...prev, name: event.target.value } : prev,
                  )
                }
              />
            </div>

            <div className="workflow-field">
              <label htmlFor="workflow-tpl-badge">
                {t("workflows.customTemplate.badgeLabel")}
              </label>
              <Input
                id="workflow-tpl-badge"
                value={draft.badge ?? ""}
                disabled={saving}
                placeholder={t("workflows.customTemplate.badgePlaceholder")}
                onChange={(event) =>
                  setDraft((prev) =>
                    prev ? { ...prev, badge: event.target.value } : prev,
                  )
                }
              />
            </div>

            <div className="workflow-field workflow-field--full">
              <label htmlFor="workflow-tpl-desc">
                {t("workflows.customTemplate.descLabel")}
              </label>
              <Textarea
                id="workflow-tpl-desc"
                rows={2}
                value={draft.description}
                disabled={saving}
                placeholder={t("workflows.customTemplate.descPlaceholder")}
                onChange={(event) =>
                  setDraft((prev) =>
                    prev ? { ...prev, description: event.target.value } : prev,
                  )
                }
              />
            </div>
          </div>

          <div className="workflow-editor-preview">
            <span className="workflow-editor-preview-label">
              {t("workflows.customTemplate.previewLabel")}
            </span>
            <div className="workflow-template-card-flow">
              {draft.stages.map((stage, idx) => (
                <span key={stage.id} className="workflow-template-flow-item">
                  {idx > 0 && (
                    <ArrowRight
                      size={11}
                      className="workflow-flow-arrow"
                      aria-hidden="true"
                    />
                  )}
                  <span className="workflow-template-flow-pill">
                    {stage.title.trim() ||
                      t("workflows.customTemplate.newStageDefaultTitle", {
                        index: idx + 1,
                      })}
                  </span>
                </span>
              ))}
            </div>
          </div>

          <div className="workflow-editor-stages-section">
            <div className="workflow-section-head">
              <h3 className="workflow-section-title">
                {t("workflows.customTemplate.stagesHeading", {
                  count: draft.stages.length,
                  max: MAX_CUSTOM_WORKFLOW_STAGES,
                })}
              </h3>
              <Button
                variant="ghost"
                disabled={saving || !canAddStage}
                onClick={handleAddStage}
              >
                <Plus size={13} aria-hidden="true" />
                <span>{t("workflows.customTemplate.addStage")}</span>
              </Button>
            </div>

            <div className="workflow-editor-stage-list">
              {draft.stages.map((stage, idx) => {
                const otherStages = draft.stages.filter(
                  (item) => item.id !== stage.id,
                );
                const roleSelectValue = WORKFLOW_ROLE_PRESETS.some(
                  (preset) => preset.value === stage.role,
                )
                  ? stage.role
                  : "custom";
                const stageDisplayTitle =
                  stage.title.trim() ||
                  t("workflows.customTemplate.newStageDefaultTitle", {
                    index: idx + 1,
                  });
                const selectedProviderValue =
                  stage.defaultProvider &&
                  providerOptions.some(
                    (opt) => opt.value === stage.defaultProvider,
                  )
                    ? stage.defaultProvider
                    : AUTO_PROVIDER_VALUE;

                return (
                  <div
                    key={stage.id}
                    className="workflow-editor-stage-card"
                    data-testid={`workflow-editor-stage-${idx}`}
                  >
                    <div className="workflow-editor-stage-head">
                      <span className="workflow-stage-step-index">
                        {idx + 1}
                      </span>
                      <Input
                        aria-label={`${t("workflows.customTemplate.stageTitleLabel")} ${idx + 1}`}
                        className="workflow-editor-stage-title-input"
                        value={stage.title}
                        disabled={saving}
                        placeholder={t(
                          "workflows.customTemplate.stageTitlePlaceholder",
                        )}
                        onChange={(event) =>
                          updateStage(idx, (prev) => ({
                            ...prev,
                            title: event.target.value,
                          }))
                        }
                      />
                      <div className="workflow-editor-stage-actions">
                        <IconButton
                          label={t("workflows.customTemplate.moveUpAria", {
                            title: stageDisplayTitle,
                          })}
                          disabled={saving || idx === 0}
                          onClick={() => handleMoveStage(idx, -1)}
                        >
                          <ArrowUp size={13} aria-hidden="true" />
                        </IconButton>
                        <IconButton
                          label={t("workflows.customTemplate.moveDownAria", {
                            title: stageDisplayTitle,
                          })}
                          disabled={saving || idx === draft.stages.length - 1}
                          onClick={() => handleMoveStage(idx, 1)}
                        >
                          <ArrowDown size={13} aria-hidden="true" />
                        </IconButton>
                        <IconButton
                          label={t("workflows.customTemplate.removeStageAria", {
                            title: stageDisplayTitle,
                          })}
                          disabled={saving || draft.stages.length <= 1}
                          onClick={() => handleRemoveStage(idx)}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </IconButton>
                      </div>
                    </div>

                    <div className="workflow-editor-stage-grid">
                      <div className="workflow-field">
                        <label htmlFor={`wf-stage-role-${stage.id}`}>
                          {t("workflows.customTemplate.stageRoleLabel")}
                        </label>
                        <Select
                          id={`wf-stage-role-${stage.id}`}
                          label={t("workflows.customTemplate.stageRoleAria", {
                            index: idx + 1,
                          })}
                          value={roleSelectValue}
                          disabled={saving}
                          options={roleOptions}
                          onValueChange={(nextRole) => {
                            const preset = WORKFLOW_ROLE_PRESETS.find(
                              (item) => item.value === nextRole,
                            );
                            updateStage(idx, (prev) => {
                              const nextReadOnly = preset
                                ? preset.defaultReadOnly
                                : prev.readOnly;
                              return {
                                ...prev,
                                role: nextRole,
                                readOnly: nextReadOnly,
                                useWorktree: nextReadOnly
                                  ? false
                                  : prev.useWorktree,
                              };
                            });
                          }}
                        />
                      </div>

                      <div className="workflow-field">
                        <label htmlFor={`wf-stage-agent-${stage.id}`}>
                          {t("workflows.customTemplate.stageDefaultAgentLabel")}
                        </label>
                        <Select
                          id={`wf-stage-agent-${stage.id}`}
                          label={t(
                            "workflows.customTemplate.stageDefaultAgentAria",
                            { index: idx + 1 },
                          )}
                          value={selectedProviderValue}
                          disabled={saving}
                          options={providerOptions}
                          onValueChange={(nextProvider) =>
                            updateStage(idx, (prev) => ({
                              ...prev,
                              defaultProvider:
                                nextProvider === AUTO_PROVIDER_VALUE
                                  ? null
                                  : nextProvider,
                              defaultModel: null,
                              defaultEffort: null,
                            }))
                          }
                        />
                      </div>

                      <div className="workflow-field">
                        <label htmlFor={`wf-stage-parallel-${stage.id}`}>
                          {t("workflows.customTemplate.stageParallelLabel")}
                        </label>
                        <Input
                          id={`wf-stage-parallel-${stage.id}`}
                          value={stage.parallelGroup ?? ""}
                          disabled={saving}
                          placeholder={t(
                            "workflows.customTemplate.stageParallelPlaceholder",
                          )}
                          onChange={(event) =>
                            updateStage(idx, (prev) => ({
                              ...prev,
                              parallelGroup: event.target.value,
                            }))
                          }
                        />
                      </div>

                      <div className="workflow-editor-readonly-row">
                        <div className="workflow-editor-readonly-text">
                          <label htmlFor={`wf-stage-ro-${stage.id}`}>
                            {t("workflows.customTemplate.stageReadOnlyLabel")}
                          </label>
                          <span>
                            {t("workflows.customTemplate.stageReadOnlyHint")}
                          </span>
                        </div>
                        <Switch
                          id={`wf-stage-ro-${stage.id}`}
                          checked={stage.readOnly}
                          disabled={saving}
                          aria-label={`${t("workflows.customTemplate.stageReadOnlyLabel")} ${stageDisplayTitle}`}
                          onCheckedChange={(checked) =>
                            updateStage(idx, (prev) => ({
                              ...prev,
                              readOnly: checked,
                              useWorktree: checked ? false : prev.useWorktree,
                            }))
                          }
                        />
                      </div>

                      <div
                        className="workflow-editor-readonly-row workflow-field--full"
                        data-disabled={stage.readOnly || undefined}
                      >
                        <div className="workflow-editor-readonly-text">
                          <label htmlFor={`wf-stage-wt-${stage.id}`}>
                            {t("workflows.customTemplate.stageWorktreeLabel")}
                          </label>
                          <span>
                            {stage.readOnly
                              ? t(
                                  "workflows.customTemplate.stageWorktreeReadOnlyHint",
                                )
                              : t("workflows.customTemplate.stageWorktreeHint")}
                          </span>
                        </div>
                        <Switch
                          id={`wf-stage-wt-${stage.id}`}
                          checked={Boolean(
                            !stage.readOnly && stage.useWorktree,
                          )}
                          disabled={saving || stage.readOnly}
                          aria-label={`${t("workflows.customTemplate.stageWorktreeLabel")} ${stageDisplayTitle}`}
                          onCheckedChange={(checked) =>
                            updateStage(idx, (prev) => ({
                              ...prev,
                              useWorktree: prev.readOnly ? false : checked,
                            }))
                          }
                        />
                      </div>
                    </div>

                    <div className="workflow-editor-deps-block">
                      <span className="workflow-editor-deps-label">
                        {t("workflows.customTemplate.stageDepsLabel")}
                      </span>
                      {otherStages.length === 0 ? (
                        <span className="workflow-editor-deps-hint">
                          {t("workflows.customTemplate.stageDepsNone")}
                        </span>
                      ) : (
                        <div className="workflow-editor-deps-chips">
                          {otherStages.map((other, otherIdx) => {
                            const active = stage.dependsOn.includes(other.id);
                            const label =
                              other.title.trim() ||
                              t(
                                "workflows.customTemplate.newStageDefaultTitle",
                                { index: otherIdx + 1 },
                              );
                            return (
                              <button
                                key={other.id}
                                type="button"
                                className="workflow-dep-chip"
                                data-selected={active || undefined}
                                aria-pressed={active}
                                disabled={saving}
                                onClick={() => handleToggleDep(idx, other.id)}
                              >
                                {label}
                              </button>
                            );
                          })}
                          {stage.dependsOn.length === 0 && (
                            <span className="workflow-editor-deps-hint">
                              {t("workflows.customTemplate.stageDepsNone")}
                            </span>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="workflow-field">
                      <label htmlFor={`wf-stage-prompt-${stage.id}`}>
                        {t("workflows.customTemplate.stagePromptLabel")}
                      </label>
                      <Textarea
                        id={`wf-stage-prompt-${stage.id}`}
                        rows={2}
                        value={stage.promptTemplate}
                        disabled={saving}
                        placeholder={t(
                          "workflows.customTemplate.stagePromptPlaceholder",
                        )}
                        onChange={(event) =>
                          updateStage(idx, (prev) => ({
                            ...prev,
                            promptTemplate: event.target.value,
                          }))
                        }
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {validationError && (
            <div className="workflow-editor-error" role="alert">
              <AlertCircle size={14} aria-hidden="true" />
              <span>{validationError}</span>
            </div>
          )}
        </div>

        <DialogFooter className="workflow-editor-footer-row">
          {isEditing && draft.id && (
            <div className="workflow-editor-footer-export">
              <Button
                variant="ghost"
                disabled={saving || exporting}
                onClick={() => void handleExportJson("copy")}
              >
                <ClipboardCopy size={13} aria-hidden="true" />
                <span>{t("workflows.customTemplate.copyJsonBtn")}</span>
              </Button>
              <Button
                variant="ghost"
                disabled={saving || exporting}
                onClick={() => void handleExportJson("download")}
              >
                <Download size={13} aria-hidden="true" />
                <span>{t("workflows.customTemplate.exportJsonBtn")}</span>
              </Button>
            </div>
          )}
          <div className="workflow-editor-footer-primary">
            <Button
              variant="ghost"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={saving || Boolean(validationError)}
              onClick={() => void handleSave()}
            >
              {saving
                ? t("workflows.customTemplate.saving")
                : t("workflows.customTemplate.saveBtn")}
            </Button>
          </div>
        </DialogFooter>
      </Dialog.Content>
    </Dialog.Root>
  );
}
