import type {
  CustomWorkflowStageTemplate,
  CustomWorkflowTemplate,
  ProviderId,
  SaveCustomWorkflowTemplateInput,
  Task,
  WorkflowRun,
  WorkflowStageSpec,
  WorkflowStageState,
  WorkflowTemplateKind,
} from "@braid/protocol-ts";
import type { MessageKey } from "../../i18n";

export const MAX_CUSTOM_WORKFLOW_STAGES = 12;

export type BuiltinWorkflowTemplateKind = Exclude<
  WorkflowTemplateKind,
  "custom"
>;

export interface WorkflowRolePreset {
  value: string;
  labelKey: MessageKey;
  defaultReadOnly: boolean;
}

export const WORKFLOW_ROLE_PRESETS: readonly WorkflowRolePreset[] = [
  {
    value: "planner",
    labelKey: "workflows.customTemplate.role.planner",
    defaultReadOnly: true,
  },
  {
    value: "implementer",
    labelKey: "workflows.customTemplate.role.implementer",
    defaultReadOnly: false,
  },
  {
    value: "reviewer",
    labelKey: "workflows.customTemplate.role.reviewer",
    defaultReadOnly: true,
  },
  {
    value: "fixer",
    labelKey: "workflows.customTemplate.role.fixer",
    defaultReadOnly: false,
  },
  {
    value: "tester",
    labelKey: "workflows.customTemplate.role.tester",
    defaultReadOnly: false,
  },
  {
    value: "analyst",
    labelKey: "workflows.customTemplate.role.analyst",
    defaultReadOnly: true,
  },
  {
    value: "synthesizer",
    labelKey: "workflows.customTemplate.role.synthesizer",
    defaultReadOnly: true,
  },
  {
    value: "custom",
    labelKey: "workflows.customTemplate.role.custom",
    defaultReadOnly: false,
  },
];

export interface WorkflowTemplateStageDef {
  id: string;
  role: string;
  titleKey: MessageKey;
  roleLabelKey: MessageKey;
  promptKey: MessageKey;
  dependsOn: readonly string[];
  parallelGroup: string | null;
  readOnly: boolean;
}

export interface WorkflowTemplateDef {
  kind: BuiltinWorkflowTemplateKind;
  nameKey: MessageKey;
  taglineKey: MessageKey;
  badgeKey: MessageKey;
  stages: readonly WorkflowTemplateStageDef[];
}

export const WORKFLOW_TEMPLATES: readonly WorkflowTemplateDef[] = [
  {
    kind: "implementReviewFix",
    nameKey: "workflows.template.implementReviewFix.name",
    taglineKey: "workflows.template.implementReviewFix.tagline",
    badgeKey: "workflows.template.implementReviewFix.badge",
    stages: [
      {
        id: "implement",
        role: "implementer",
        titleKey: "workflows.stage.implement.title",
        roleLabelKey: "workflows.stage.implement.role",
        promptKey: "workflows.stage.implement.prompt",
        dependsOn: [],
        parallelGroup: null,
        readOnly: false,
      },
      {
        id: "review",
        role: "reviewer",
        titleKey: "workflows.stage.review.title",
        roleLabelKey: "workflows.stage.review.role",
        promptKey: "workflows.stage.review.prompt",
        dependsOn: ["implement"],
        parallelGroup: null,
        readOnly: true,
      },
      {
        id: "fix",
        role: "fixer",
        titleKey: "workflows.stage.fix.title",
        roleLabelKey: "workflows.stage.fix.role",
        promptKey: "workflows.stage.fix.prompt",
        dependsOn: ["review"],
        parallelGroup: null,
        readOnly: false,
      },
    ],
  },
  {
    kind: "planImplementTest",
    nameKey: "workflows.template.planImplementTest.name",
    taglineKey: "workflows.template.planImplementTest.tagline",
    badgeKey: "workflows.template.planImplementTest.badge",
    stages: [
      {
        id: "plan",
        role: "planner",
        titleKey: "workflows.stage.plan.title",
        roleLabelKey: "workflows.stage.plan.role",
        promptKey: "workflows.stage.plan.prompt",
        dependsOn: [],
        parallelGroup: null,
        readOnly: true,
      },
      {
        id: "implement",
        role: "implementer",
        titleKey: "workflows.stage.planImplement.title",
        roleLabelKey: "workflows.stage.implement.role",
        promptKey: "workflows.stage.planImplement.prompt",
        dependsOn: ["plan"],
        parallelGroup: null,
        readOnly: false,
      },
      {
        id: "test",
        role: "tester",
        titleKey: "workflows.stage.test.title",
        roleLabelKey: "workflows.stage.test.role",
        promptKey: "workflows.stage.test.prompt",
        dependsOn: ["implement"],
        parallelGroup: null,
        readOnly: false,
      },
    ],
  },
  {
    kind: "dualAnalyzeSynthesize",
    nameKey: "workflows.template.dualAnalyzeSynthesize.name",
    taglineKey: "workflows.template.dualAnalyzeSynthesize.tagline",
    badgeKey: "workflows.template.dualAnalyzeSynthesize.badge",
    stages: [
      {
        id: "analyze_a",
        role: "analyst_a",
        titleKey: "workflows.stage.analyzeA.title",
        roleLabelKey: "workflows.stage.analyzeA.role",
        promptKey: "workflows.stage.analyze.prompt",
        dependsOn: [],
        parallelGroup: "analyze",
        readOnly: true,
      },
      {
        id: "analyze_b",
        role: "analyst_b",
        titleKey: "workflows.stage.analyzeB.title",
        roleLabelKey: "workflows.stage.analyzeB.role",
        promptKey: "workflows.stage.analyze.prompt",
        dependsOn: [],
        parallelGroup: "analyze",
        readOnly: true,
      },
      {
        id: "synthesize",
        role: "synthesizer",
        titleKey: "workflows.stage.synthesize.title",
        roleLabelKey: "workflows.stage.synthesize.role",
        promptKey: "workflows.stage.synthesize.prompt",
        dependsOn: ["analyze_a", "analyze_b"],
        parallelGroup: null,
        readOnly: true,
      },
    ],
  },
  {
    kind: "devContinuousReview",
    nameKey: "workflows.template.devContinuousReview.name",
    taglineKey: "workflows.template.devContinuousReview.tagline",
    badgeKey: "workflows.template.devContinuousReview.badge",
    stages: [
      {
        id: "dev",
        role: "developer",
        titleKey: "workflows.stage.dev.title",
        roleLabelKey: "workflows.stage.dev.role",
        promptKey: "workflows.stage.dev.prompt",
        dependsOn: [],
        parallelGroup: null,
        readOnly: false,
      },
      {
        id: "review",
        role: "continuous_reviewer",
        titleKey: "workflows.stage.continuousReview.title",
        roleLabelKey: "workflows.stage.continuousReview.role",
        promptKey: "workflows.stage.continuousReview.prompt",
        dependsOn: ["dev"],
        parallelGroup: null,
        readOnly: true,
      },
    ],
  },
];

export function getWorkflowTemplate(
  kind: WorkflowTemplateKind,
): WorkflowTemplateDef {
  return (
    WORKFLOW_TEMPLATES.find((item) => item.kind === kind) ??
    WORKFLOW_TEMPLATES[0]
  );
}

/** Resolves the display name of a workflow run, honoring custom template snapshots. */
export function getWorkflowTemplateDisplayName(
  run: Pick<WorkflowRun, "template" | "templateName">,
  translate: (key: MessageKey) => string,
): string {
  if (run.template === "custom") {
    return (
      run.templateName?.trim() || translate("workflows.template.custom.name")
    );
  }
  return translate(getWorkflowTemplate(run.template).nameKey);
}

/** Resolves a localized role badge label for built-in and custom workflow stage roles. */
export function getWorkflowRoleLabel(
  role: string,
  translate: (key: MessageKey) => string,
): string {
  const normalized = role.trim();
  const preset = WORKFLOW_ROLE_PRESETS.find(
    (item) => item.value === normalized,
  );
  if (preset) return translate(preset.labelKey);
  switch (normalized) {
    case "analyst_a":
      return translate("workflows.stage.analyzeA.role");
    case "analyst_b":
      return translate("workflows.stage.analyzeB.role");
    case "developer":
      return translate("workflows.stage.dev.role");
    case "continuous_reviewer":
      return translate("workflows.stage.continuousReview.role");
    default:
      return normalized || translate("workflows.customTemplate.role.custom");
  }
}

/** Builds stage specifications with smart cross-agent default provider distribution. */
export function buildDefaultStageSpecs(
  kind: BuiltinWorkflowTemplateKind,
  availableProviders: readonly ProviderId[],
  translate: (key: MessageKey) => string,
): WorkflowStageSpec[] {
  const def = getWorkflowTemplate(kind);
  const pick = (index: number): ProviderId => {
    if (availableProviders.length === 0) return "";
    // For implement -> review -> fix, assign primary provider to implement & fix and secondary to review.
    if (kind === "implementReviewFix" && index === 2) {
      return availableProviders[0];
    }
    return availableProviders[index % availableProviders.length];
  };
  return def.stages.map((stage, idx) => ({
    id: stage.id,
    role: stage.role,
    title: translate(stage.titleKey),
    provider: pick(idx),
    model: null,
    effort: null,
    dependsOn: [...stage.dependsOn],
    parallelGroup: stage.parallelGroup,
    promptTemplate: translate(stage.promptKey),
    readOnly: stage.readOnly,
    useWorktree: false,
  }));
}

/** Builds launchable stage specs from a saved user-defined custom template. */
export function buildStageSpecsFromCustomTemplate(
  template: CustomWorkflowTemplate,
  availableProviders: readonly ProviderId[],
): WorkflowStageSpec[] {
  const validSet = new Set(availableProviders);
  return template.stages.map((stage, idx) => {
    const preferred = stage.defaultProvider?.trim() || null;
    const preferredValid = Boolean(preferred && validSet.has(preferred));
    const provider = preferredValid
      ? (preferred as ProviderId)
      : (availableProviders[idx % availableProviders.length] ?? "");
    return {
      id: stage.id,
      role: stage.role || "custom",
      title: stage.title,
      provider,
      model: preferredValid ? (stage.defaultModel ?? null) : null,
      effort: preferredValid ? (stage.defaultEffort ?? null) : null,
      dependsOn: [...stage.dependsOn],
      parallelGroup: stage.parallelGroup ?? null,
      promptTemplate: stage.promptTemplate,
      readOnly: stage.readOnly,
      useWorktree: stage.readOnly ? false : Boolean(stage.useWorktree),
    };
  });
}

/** Builds a clean two-stage starter draft for creating a brand-new custom workflow template. */
export function createBlankCustomTemplateDraft(
  translate: (key: MessageKey) => string,
): SaveCustomWorkflowTemplateInput {
  return {
    id: null,
    name: "",
    description: "",
    badge: null,
    stages: [
      {
        id: "stage_1",
        role: "planner",
        title: translate("workflows.customTemplate.defaultStage1Title"),
        readOnly: true,
        defaultProvider: null,
        defaultModel: null,
        defaultEffort: null,
        dependsOn: [],
        parallelGroup: null,
        promptTemplate: translate(
          "workflows.customTemplate.defaultStage1Prompt",
        ),
        useWorktree: false,
      },
      {
        id: "stage_2",
        role: "implementer",
        title: translate("workflows.customTemplate.defaultStage2Title"),
        readOnly: false,
        defaultProvider: null,
        defaultModel: null,
        defaultEffort: null,
        dependsOn: ["stage_1"],
        parallelGroup: null,
        promptTemplate: translate(
          "workflows.customTemplate.defaultStage2Prompt",
        ),
        useWorktree: false,
      },
    ],
  };
}

/** Clones a built-in preset into an editable custom workflow template draft. */
export function cloneBuiltinToCustomTemplateDraft(
  kind: BuiltinWorkflowTemplateKind,
  translate: (key: MessageKey) => string,
): SaveCustomWorkflowTemplateInput {
  const def = getWorkflowTemplate(kind);
  return {
    id: null,
    name: `${translate(def.nameKey)}${translate("workflows.customTemplate.cloneSuffix")}`,
    description: translate(def.taglineKey),
    badge: translate(def.badgeKey),
    stages: def.stages.map((stage) => ({
      id: stage.id,
      role:
        stage.role === "analyst_a" || stage.role === "analyst_b"
          ? "analyst"
          : stage.role === "developer"
            ? "implementer"
            : stage.role === "continuous_reviewer"
              ? "reviewer"
              : stage.role,
      title: translate(stage.titleKey),
      readOnly: stage.readOnly,
      defaultProvider: null,
      defaultModel: null,
      defaultEffort: null,
      dependsOn: [...stage.dependsOn],
      parallelGroup: stage.parallelGroup,
      promptTemplate: translate(stage.promptKey),
      useWorktree: false,
    })),
  };
}

/** Generates a new stage draft with a unique ID and sequential default dependency. */
export function createNextStageDraft(
  existingStages: readonly CustomWorkflowStageTemplate[],
  translate: (
    key: MessageKey,
    params?: Record<string, string | number>,
  ) => string,
): CustomWorkflowStageTemplate {
  const used = new Set(existingStages.map((s) => s.id));
  let num = existingStages.length + 1;
  while (used.has(`stage_${num}`)) {
    num += 1;
  }
  const prevStage = existingStages[existingStages.length - 1];
  return {
    id: `stage_${num}`,
    role: "custom",
    title: translate("workflows.customTemplate.newStageDefaultTitle", {
      index: num,
    }),
    readOnly: false,
    defaultProvider: null,
    defaultModel: null,
    defaultEffort: null,
    dependsOn: prevStage ? [prevStage.id] : [],
    parallelGroup: null,
    promptTemplate: "",
    useWorktree: false,
  };
}

/** Returns whether an existing task can be bound directly as Stage 1 of a workflow. */
export function isTaskEligibleForWorkflowPromote(
  task: Pick<Task, "archived" | "status">,
): boolean {
  return (
    !task.archived && (task.status === "idle" || task.status === "disconnected")
  );
}

/** Builds a safe cross-platform filename for an exported portable workflow template JSON file. */
export function sanitizeWorkflowTemplateFilename(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
  return `${cleaned || "workflow-template"}.braid-workflow.json`;
}

/** Triggers a local JSON file download in the desktop WebView or browser environment. */
export function downloadWorkflowTemplateJson(
  templateName: string,
  json: string,
): void {
  const blob = new Blob([json], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = sanitizeWorkflowTemplateFilename(templateName);
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

/** Client-side DAG and field validation matching the Rust core custom template guards. */
export function validateCustomTemplateDraft(
  draft: SaveCustomWorkflowTemplateInput,
  translate: (
    key: MessageKey,
    params?: Record<string, string | number>,
  ) => string,
): string | null {
  if (!draft.name.trim()) {
    return translate("workflows.customTemplate.validation.nameRequired");
  }
  if (draft.stages.length === 0) {
    return translate("workflows.customTemplate.validation.stagesRequired");
  }
  for (let i = 0; i < draft.stages.length; i += 1) {
    if (!draft.stages[i].title.trim()) {
      return translate(
        "workflows.customTemplate.validation.stageTitleRequired",
        { index: i + 1 },
      );
    }
  }
  if (!draft.stages.some((stage) => stage.dependsOn.length === 0)) {
    return translate("workflows.customTemplate.validation.noEntryStage");
  }
  const byId = new Map(draft.stages.map((s) => [s.id, s]));
  const color = new Map<string, number>();
  const visit = (id: string): boolean => {
    const state = color.get(id) ?? 0;
    if (state === 1) return true;
    if (state === 2) return false;
    color.set(id, 1);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (dep === id || visit(dep)) return true;
    }
    color.set(id, 2);
    return false;
  };
  if (draft.stages.some((s) => visit(s.id))) {
    return translate("workflows.customTemplate.validation.cycle");
  }
  return null;
}

export interface StageDisplayRow {
  parallelGroup: string | null;
  stages: WorkflowStageState[];
}

/** Groups consecutive stages sharing a `parallelGroup` so parallel steps render side by side. */
export function groupStagesForDisplay(
  stages: readonly WorkflowStageState[],
): StageDisplayRow[] {
  const rows: StageDisplayRow[] = [];
  for (const stage of stages) {
    const group = stage.spec.parallelGroup?.trim() || null;
    const prev = rows[rows.length - 1];
    if (group && prev && prev.parallelGroup === group) {
      prev.stages.push(stage);
    } else {
      rows.push({ parallelGroup: group, stages: [stage] });
    }
  }
  return rows;
}

export type StageAdvanceAction =
  | "advance"
  | "reReview"
  | "sendFeedback"
  | "retry"
  | null;

function isTaskActiveStatus(status: Task["status"] | undefined): boolean {
  return (
    status === "starting" ||
    status === "running" ||
    status === "awaitingApproval"
  );
}

export function effectiveStageStatus(
  stage: WorkflowStageState,
  tasksById: ReadonlyMap<string, Task>,
): WorkflowStageState["status"] {
  const liveTask = stage.taskId ? tasksById.get(stage.taskId) : undefined;
  if (!liveTask) return stage.status;
  if (isTaskActiveStatus(liveTask.status)) return "running";
  if (liveTask.status === "failed" || liveTask.status === "cancelled") {
    return "failed";
  }
  return "completed";
}

export function getStageAdvanceState(
  run: WorkflowRun,
  stage: WorkflowStageState,
  tasksById: ReadonlyMap<string, Task>,
): {
  action: StageAdvanceAction;
  canRun: boolean;
  blockedByRunningUpstream: boolean;
  blockedByIncompleteUpstream: boolean;
} {
  const selfStatus = effectiveStageStatus(stage, tasksById);
  if (selfStatus === "running") {
    return {
      action: null,
      canRun: false,
      blockedByRunningUpstream: false,
      blockedByIncompleteUpstream: false,
    };
  }

  // Upstream stages for normal dependency edges.
  if (stage.spec.dependsOn.length > 0) {
    const upstreams = stage.spec.dependsOn
      .map((depId) => run.stages.find((item) => item.spec.id === depId))
      .filter((item): item is WorkflowStageState => Boolean(item));
    const upStatuses = upstreams.map((up) =>
      effectiveStageStatus(up, tasksById),
    );
    const hasRunning = upStatuses.some((s) => s === "running");
    const allDone =
      upstreams.length > 0 && upStatuses.every((s) => s === "completed");

    if (
      run.template === "devContinuousReview" &&
      stage.runCount > 0 &&
      selfStatus === "completed"
    ) {
      return {
        action: "reReview",
        canRun: allDone && !hasRunning,
        blockedByRunningUpstream: hasRunning,
        blockedByIncompleteUpstream: !allDone && !hasRunning,
      };
    }

    if (selfStatus === "failed") {
      return {
        action: "retry",
        canRun: allDone && !hasRunning,
        blockedByRunningUpstream: hasRunning,
        blockedByIncompleteUpstream: !allDone && !hasRunning,
      };
    }

    if (selfStatus === "pending") {
      return {
        action: "advance",
        canRun: allDone && !hasRunning,
        blockedByRunningUpstream: hasRunning,
        blockedByIncompleteUpstream: !allDone && !hasRunning,
      };
    }

    // Completed non-continuous downstream stage can still be explicitly re-run if needed.
    return {
      action: "retry",
      canRun: allDone && !hasRunning,
      blockedByRunningUpstream: hasRunning,
      blockedByIncompleteUpstream: !allDone && !hasRunning,
    };
  }

  // Entry stage in `devContinuousReview` supports one-click feedback return once review has completed.
  if (run.template === "devContinuousReview") {
    const reviewStage = run.stages.find(
      (item) => item.spec.id !== stage.spec.id,
    );
    if (reviewStage && reviewStage.runCount > 0) {
      const reviewStatus = effectiveStageStatus(reviewStage, tasksById);
      const reviewRunning = reviewStatus === "running";
      const reviewDone = reviewStatus === "completed";
      return {
        action: "sendFeedback",
        canRun: reviewDone && !reviewRunning,
        blockedByRunningUpstream: reviewRunning,
        blockedByIncompleteUpstream: !reviewDone && !reviewRunning,
      };
    }
  }

  if (selfStatus === "failed") {
    return {
      action: "retry",
      canRun: true,
      blockedByRunningUpstream: false,
      blockedByIncompleteUpstream: false,
    };
  }

  return {
    action: null,
    canRun: false,
    blockedByRunningUpstream: false,
    blockedByIncompleteUpstream: false,
  };
}
