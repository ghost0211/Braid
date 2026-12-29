import {
  BOT_LIMITS,
  type BotAvatar,
  type BotExecutionOutcome,
  type BotLimits,
  type BotPendingKind,
  type BotPlanItem,
  type BotProfile,
  type BotReasonCode,
  type BotRunMode,
  type BotRunStatus,
  type BotStepStatus,
  type BotTarget,
  type BotUsageCompleteness,
  type BotVerificationStatus,
  type Effort,
  type ProviderId,
  type ProviderInfo,
  type SshHostConfig,
  type StopReason,
  type Workspace,
} from "@braid/protocol-ts";
import type { MessageKey, MessageParams } from "../../i18n";
import type { BotActionError } from "../../stores/bots";
import { providerLabel } from "../composer/options";
import {
  type ProviderConfig,
  parseRemoteProviderId,
} from "../settings/provider-meta";

export type TranslateFn = (key: MessageKey, params?: MessageParams) => string;

export const BOT_AVATARS: readonly BotAvatar[] = [
  "bot",
  "clipboardCheck",
  "shield",
  "search",
  "code",
  "wrench",
  "compass",
  "sparkles",
];

export const EFFORT_VALUES: readonly Effort[] = [
  "low",
  "medium",
  "high",
  "xHigh",
  "max",
];

export function defaultBotLimits(): BotLimits {
  return {
    maxWorkers: BOT_LIMITS.defaultMaxWorkers,
    maxParallel: BOT_LIMITS.defaultMaxParallel,
    timeoutMinutes: BOT_LIMITS.defaultTimeoutMinutes,
    dailySteps: BOT_LIMITS.defaultDailySteps,
    dailyTokens: null,
  };
}

/** Returns providers scoped strictly to the workspace's host (local vs SSH host). */
export function filterCompatibleProviders(
  providers: readonly ProviderInfo[],
  sshHostId: string | null | undefined,
  sshHosts?: readonly SshHostConfig[],
  providerConfigs?: Record<string, ProviderConfig | undefined>,
): ProviderInfo[] {
  const hostId = sshHostId?.trim() || null;
  const hostRecord =
    hostId && sshHosts
      ? sshHosts.find((host) => host.id === hostId)
      : undefined;
  if (hostId && hostRecord && !hostRecord.enabled) {
    return [];
  }

  return providers.filter((provider) => {
    if (providerConfigs?.[provider.id]?.enabled === false) return false;
    const remote = parseRemoteProviderId(provider.id);
    if (hostId) {
      return remote?.hostId === hostId;
    }
    return !provider.id.startsWith("ssh:");
  });
}

/** Resolves a human-readable display label for a ProviderId using detected providers when available. */
export function formatProviderName(
  providerId: ProviderId,
  providers?: readonly ProviderInfo[],
): string {
  const found = providers?.find((item) => item.id === providerId);
  if (found) return providerLabel(found);
  return providerId;
}

/** Formats a BotTarget compactly (label/key + provider + optional model/effort). */
export function formatBotTarget(
  target: BotTarget,
  providers?: readonly ProviderInfo[],
): string {
  const providerName = formatProviderName(target.provider, providers);
  const parts = [providerName];
  if (target.model) parts.push(target.model);
  if (target.effort) parts.push(target.effort);
  const display = target.label ? `${target.label} (${target.key})` : target.key;
  return `${display} · ${parts.join(" / ")}`;
}

/** Formats host badge label (local vs SSH host). */
export function formatHostLabel(
  sshHostId: string | null | undefined,
  t: TranslateFn,
): string {
  if (sshHostId) {
    return t("bots.hostSsh", { host: sshHostId });
  }
  return t("bots.hostLocal");
}

/** Returns unique CLI recipient labels for coordinator + worker whitelist. */
export function collectRecipientClis(
  profile: BotProfile,
  providers?: readonly ProviderInfo[],
): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  const allTargets = [profile.coordinator, ...profile.workers];
  for (const target of allTargets) {
    const key = `${target.provider}::${target.model ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const name = formatProviderName(target.provider, providers);
    labels.push(target.model ? `${name} (${target.model})` : name);
  }
  return labels;
}

/** Dynamic "Handoff Inspector" preset draft built without hardcoding any provider ID. */
export interface HandoffInspectorPreset {
  name: string;
  avatar: BotAvatar;
  purpose: string;
  rules: string;
  workspaceId: string;
  coordinator: BotTarget;
  workers: BotTarget[];
  limits: BotLimits;
}

export type HandoffInspectorPresetResult =
  | { ok: true; preset: HandoffInspectorPreset }
  | { ok: false; reason: "noGitWorkspace" | "noReadyProvider" };

/**
 * Dynamically builds the "Handoff Inspector" preset from available Git workspaces
 * and ready providers on that workspace's host. Never hardcodes any provider ID.
 */
export function buildHandoffInspectorPreset(params: {
  workspaces: readonly Workspace[];
  providers: readonly ProviderInfo[];
  sshHosts?: readonly SshHostConfig[];
  providerConfigs?: Record<string, ProviderConfig | undefined>;
  t: TranslateFn;
  preferredWorkspaceId?: string | null;
}): HandoffInspectorPresetResult {
  const {
    workspaces,
    providers,
    sshHosts,
    providerConfigs,
    t,
    preferredWorkspaceId,
  } = params;

  const gitWorkspaces = workspaces.filter((ws) => !ws.archived && ws.isGit);
  if (gitWorkspaces.length === 0) {
    return { ok: false, reason: "noGitWorkspace" };
  }

  // Prefer explicit workspace, otherwise prefer a Git workspace that already has ready providers.
  let chosenWorkspace: Workspace | undefined = preferredWorkspaceId
    ? gitWorkspaces.find((ws) => ws.id === preferredWorkspaceId)
    : undefined;
  let readyProviders: ProviderInfo[] = [];

  if (chosenWorkspace) {
    readyProviders = filterCompatibleProviders(
      providers,
      chosenWorkspace.sshHostId,
      sshHosts,
      providerConfigs,
    ).filter((provider) => provider.status === "ready");
  }

  if (!chosenWorkspace || readyProviders.length === 0) {
    for (const candidate of gitWorkspaces) {
      const compatible = filterCompatibleProviders(
        providers,
        candidate.sshHostId,
        sshHosts,
        providerConfigs,
      ).filter((provider) => provider.status === "ready");
      if (compatible.length > 0) {
        chosenWorkspace = candidate;
        readyProviders = compatible;
        break;
      }
    }
  }

  if (!chosenWorkspace) {
    chosenWorkspace = gitWorkspaces[0];
  }

  if (readyProviders.length === 0) {
    return { ok: false, reason: "noReadyProvider" };
  }

  const coordProvider = readyProviders[0];
  const workerProviderA = readyProviders[1] ?? readyProviders[0];
  const workerProviderB =
    readyProviders[2] ??
    (readyProviders.length >= 2 ? readyProviders[0] : readyProviders[0]);

  const coordinator: BotTarget = {
    key: "coordinator",
    label: t("bots.template.handoffInspector.coordLabel"),
    provider: coordProvider.id,
  };

  const workers: BotTarget[] = [
    {
      key: "reviewer",
      label: t("bots.template.handoffInspector.reviewerLabel"),
      provider: workerProviderA.id,
    },
    {
      key: "tester",
      label: t("bots.template.handoffInspector.testerLabel"),
      provider: workerProviderB.id,
    },
  ];

  return {
    ok: true,
    preset: {
      name: t("bots.template.handoffInspector.name"),
      avatar: "clipboardCheck",
      purpose: t("bots.template.handoffInspector.purpose"),
      rules: t("bots.template.handoffInspector.rules"),
      workspaceId: chosenWorkspace.id,
      coordinator,
      workers,
      limits: defaultBotLimits(),
    },
  };
}

/** Editable plan item used in BotPlanConfirmCard. */
export interface EditablePlanItem {
  id: string;
  title: string;
  targetKey: string;
  prompt: string;
}

/** Summary of user edits comparing proposed plan items vs pre-confirmation draft. */
export interface PlanEditDiff {
  hasChanges: boolean;
  editedIds: ReadonlySet<string>;
  removedItems: readonly BotPlanItem[];
  targetChangedById: ReadonlyMap<string, { from: string; to: string }>;
}

/** Computes differences between the proposed BotPlan items and user-edited items. */
export function computePlanDiff(
  originalItems: readonly BotPlanItem[],
  draftItems: readonly EditablePlanItem[],
): PlanEditDiff {
  const originalById = new Map(originalItems.map((item) => [item.id, item]));
  const draftIds = new Set(draftItems.map((item) => item.id));
  const removedItems = originalItems.filter((item) => !draftIds.has(item.id));
  const editedIds = new Set<string>();
  const targetChangedById = new Map<string, { from: string; to: string }>();

  for (const draft of draftItems) {
    const orig = originalById.get(draft.id);
    if (!orig) continue;
    const titleChanged = draft.title.trim() !== orig.title.trim();
    const promptChanged = draft.prompt.trim() !== orig.prompt.trim();
    const targetChanged = draft.targetKey !== orig.targetKey;
    if (titleChanged || promptChanged || targetChanged) {
      editedIds.add(draft.id);
    }
    if (targetChanged) {
      targetChangedById.set(draft.id, {
        from: orig.targetKey,
        to: draft.targetKey,
      });
    }
  }

  return {
    hasChanges: removedItems.length > 0 || editedIds.size > 0,
    editedIds,
    removedItems,
    targetChangedById,
  };
}

export function runStatusLabelKey(status: BotRunStatus): MessageKey {
  const map: Record<BotRunStatus, MessageKey> = {
    planning: "bots.runStatus.planning",
    awaitingPlan: "bots.runStatus.awaitingPlan",
    executing: "bots.runStatus.executing",
    cancelling: "bots.runStatus.cancelling",
    reconciling: "bots.runStatus.reconciling",
    review: "bots.runStatus.review",
    accepted: "bots.runStatus.accepted",
    partial: "bots.runStatus.partial",
    failed: "bots.runStatus.failed",
    cancelled: "bots.runStatus.cancelled",
    interrupted: "bots.runStatus.interrupted",
  };
  return map[status];
}

export function stepStatusLabelKey(status: BotStepStatus): MessageKey {
  const map: Record<BotStepStatus, MessageKey> = {
    reserved: "bots.stepStatus.reserved",
    preparing: "bots.stepStatus.preparing",
    running: "bots.stepStatus.running",
    waitingApproval: "bots.stepStatus.waitingApproval",
    waitingQuestion: "bots.stepStatus.waitingQuestion",
    cancelling: "bots.stepStatus.cancelling",
    reconciling: "bots.stepStatus.reconciling",
    completed: "bots.stepStatus.completed",
    incomplete: "bots.stepStatus.incomplete",
    failed: "bots.stepStatus.failed",
    cancelled: "bots.stepStatus.cancelled",
    blocked: "bots.stepStatus.blocked",
    interrupted: "bots.stepStatus.interrupted",
  };
  return map[status];
}

export function stopReasonLabelKey(reason: StopReason): MessageKey {
  const map: Record<StopReason, MessageKey> = {
    endTurn: "bots.stopReason.endTurn",
    cancelled: "bots.stopReason.cancelled",
    maxTokens: "bots.stopReason.maxTokens",
    refusal: "bots.stopReason.refusal",
    error: "bots.stopReason.error",
  };
  return map[reason];
}

export function outcomeLabelKey(outcome: BotExecutionOutcome): MessageKey {
  const map: Record<BotExecutionOutcome, MessageKey> = {
    succeeded: "bots.outcome.succeeded",
    partial: "bots.outcome.partial",
    failed: "bots.outcome.failed",
    cancelled: "bots.outcome.cancelled",
    interrupted: "bots.outcome.interrupted",
  };
  return map[outcome];
}

export function verificationLabelKey(
  status: BotVerificationStatus,
): MessageKey {
  const map: Record<BotVerificationStatus, MessageKey> = {
    unverified: "bots.verification.unverified",
    passed: "bots.verification.passed",
    failed: "bots.verification.failed",
  };
  return map[status];
}

export function pendingKindLabelKey(kind: BotPendingKind): MessageKey {
  const map: Record<BotPendingKind, MessageKey> = {
    planConfirm: "bots.pending.planConfirm",
    approval: "bots.pending.approval",
    question: "bots.pending.question",
    reviewAccept: "bots.pending.reviewAccept",
    reconcile: "bots.pending.reconcile",
  };
  return map[kind];
}

export function usageCompletenessLabelKey(
  completeness: BotUsageCompleteness,
): MessageKey {
  const map: Record<BotUsageCompleteness, MessageKey> = {
    complete: "bots.usage.complete",
    partial: "bots.usage.partial",
    unknown: "bots.usage.unknown",
  };
  return map[completeness];
}

export function modeLabelKey(mode: BotRunMode): MessageKey {
  return mode === "plan" ? "bots.mode.plan" : "bots.mode.answer";
}

export function avatarLabelKey(avatar: BotAvatar): MessageKey {
  const map: Record<BotAvatar, MessageKey> = {
    bot: "bots.avatar.bot",
    shield: "bots.avatar.shield",
    search: "bots.avatar.search",
    code: "bots.avatar.code",
    wrench: "bots.avatar.wrench",
    clipboardCheck: "bots.avatar.clipboardCheck",
    compass: "bots.avatar.compass",
    sparkles: "bots.avatar.sparkles",
  };
  return map[avatar];
}

export function reasonCodeLabelKey(reason: BotReasonCode): MessageKey {
  const map: Record<BotReasonCode, MessageKey> = {
    revisionMismatch: "bots.reason.revisionMismatch",
    idempotencyConflict: "bots.reason.idempotencyConflict",
    botDisabled: "bots.reason.botDisabled",
    botArchived: "bots.reason.botArchived",
    activeRunExists: "bots.reason.activeRunExists",
    invalidStateTransition: "bots.reason.invalidStateTransition",
    workspaceMissing: "bots.reason.workspaceMissing",
    workspaceNotGit: "bots.reason.workspaceNotGit",
    workspaceHostMismatch: "bots.reason.workspaceHostMismatch",
    workspaceImmutable: "bots.reason.workspaceImmutable",
    workspaceNoCommit: "bots.reason.workspaceNoCommit",
    targetNotFound: "bots.reason.targetNotFound",
    targetUnavailable: "bots.reason.targetUnavailable",
    targetHostMismatch: "bots.reason.targetHostMismatch",
    duplicateTargetKey: "bots.reason.duplicateTargetKey",
    isolationViolation: "bots.reason.isolationViolation",
    worktreePrepareFailed: "bots.reason.worktreePrepareFailed",
    validationFailed: "bots.reason.validationFailed",
    byteLimitExceeded: "bots.reason.byteLimitExceeded",
    secretDetected: "bots.reason.secretDetected",
    invalidMemoryPath: "bots.reason.invalidMemoryPath",
    memoryDecodeFailed: "bots.reason.memoryDecodeFailed",
    memoryConflict: "bots.reason.memoryConflict",
    planParseFailed: "bots.reason.planParseFailed",
    planEmpty: "bots.reason.planEmpty",
    planDuplicateItemId: "bots.reason.planDuplicateItemId",
    planUnknownItemId: "bots.reason.planUnknownItemId",
    planUnauthorizedTarget: "bots.reason.planUnauthorizedTarget",
    planLimitExceeded: "bots.reason.planLimitExceeded",
    dailyStepLimitReached: "bots.reason.dailyStepLimitReached",
    dailyTokenLimitReached: "bots.reason.dailyTokenLimitReached",
    tokenUsageIncomplete: "bots.reason.tokenUsageIncomplete",
    userCancelled: "bots.reason.userCancelled",
    botDisabledCancelled: "bots.reason.botDisabledCancelled",
    stepTimedOut: "bots.reason.stepTimedOut",
    turnMaxTokens: "bots.reason.turnMaxTokens",
    turnRefusal: "bots.reason.turnRefusal",
    turnError: "bots.reason.turnError",
    emptyResponse: "bots.reason.emptyResponse",
    taskDeleted: "bots.reason.taskDeleted",
    taskTakenOver: "bots.reason.taskTakenOver",
    reconciliationPending: "bots.reason.reconciliationPending",
    interruptedOnRestart: "bots.reason.interruptedOnRestart",
    stopUnverified: "bots.reason.stopUnverified",
  };
  return map[reason];
}

/** Formats a BotActionError into a safe localized string without leaking raw server language mismatches. */
export function formatBotActionError(
  error: BotActionError,
  t: TranslateFn,
): string {
  if (error.isTimeout) {
    return t("bots.reason.timeout");
  }
  if (error.reasonCode) {
    return t(reasonCodeLabelKey(error.reasonCode));
  }
  return error.message || t("common.operationFailedRetry");
}

/** Formats a short 7-char Git commit hash safely. */
export function shortCommit(commit: string): string {
  return commit.length > 7 ? commit.slice(0, 7) : commit;
}
