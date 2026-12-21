import type {
  ProviderId,
  Task,
  WorkflowRun,
  WorkflowStageSpec,
  WorkflowStageState,
  WorkflowTemplateKind,
} from "@braid/protocol-ts";
import type { MessageKey } from "../../i18n";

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
  kind: WorkflowTemplateKind;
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

/** Builds stage specifications with smart cross-agent default provider distribution. */
export function buildDefaultStageSpecs(
  kind: WorkflowTemplateKind,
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
  }));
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
