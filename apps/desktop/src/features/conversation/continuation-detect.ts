import type {
  ProviderConfig,
  ProviderInfo,
  ProviderUsage,
  SshHostConfig,
  Task,
  Workspace,
} from "@braid/protocol-ts";
import type {
  ContextWindowSnapshot,
  TranscriptErrorItem,
  TranscriptNoticeItem,
} from "../../stores/transcript";
import { isScratchWorkspace } from "../../stores/workspaces";
import { parseRemoteProviderId } from "../settings/provider-meta";
import { normalizeContextWindow } from "../usage/ContextWindowRing";
import { computeAvailablePercent } from "../usage/ProviderUsageIndicator";
import { canonicalProviderId } from "../usage/usage-shared";
import { isQuotaProviderEnabled } from "../usage/useProviderUsageRefresh";

export const CONTINUATION_CONTEXT_RATIO = 0.75;
export const CONTINUATION_CONTEXT_HIGH_RATIO = 0.9;
export const CONTINUATION_TURN_THRESHOLD = 40;
export const CONTINUATION_TURN_STEP = 20;
export const CONTINUATION_STALE_TURN_THRESHOLD = 15;
export const CONTINUATION_STALE_MS = 12 * 60 * 60 * 1000;

export const QUOTA_EXHAUSTED_AVAILABLE_PERCENT = 2;
const QUOTA_AMPLE_AVAILABLE_PERCENT = 20;

const CONTINUATION_DISMISS_STORAGE_KEY = "braid:continuation-dismissals";
const QUOTA_DISMISS_STORAGE_KEY = "braid:quota-handoff-dismissals";

const HOUR_MS = 60 * 60 * 1000;

/** Matching non-error terms that must never trigger quota-exhaustion alerts. */
const NON_QUOTA_EXCEEDED_RE =
  /\b(deadline|timeout|time\s*out|context\s*(?:length|window)|max[_\s-]?tokens|output\s*length|buffer|stack\s*size|recursion|body\s*size|payload)\s+exceeded\b/i;

/** Quota / rate-limit phrases matched on error and warning/error notice entries. */
const QUOTA_MESSAGE_PATTERNS: readonly RegExp[] = [
  /(?<![a-z0-9])rate[_\s-]?limit/i,
  /\btoo\s+many\s+requests\b/i,
  /(?<![\da-z])429(?![\da-z])/i,
  /(?<!\d)-32003(?!\d)/,
  /(?<![a-z0-9])quota/i,
  /(?<![a-z0-9])usage[_\s-]?limit/i,
  /\bhit\s+your(?:\s+\w+)?\s+limit\b/i,
  /\blimit\s+reached\b/i,
  /(?<![a-z0-9])billing[_\s-]?limit/i,
  /\bout\s+of\s+credits\b/i,
  /(?<![a-z0-9])resource[_\s-]?exhausted/i,
  /(?<![a-z0-9])insufficient(?:[_\s-]|$)/i,
  /\bexceeded\b/i,
  // Escaped CJK patterns for backend/provider error texts (keeps i18n zero-leakage gate green).
  // Matches: 额度已用尽 / 额度已耗尽 / 额度不足 / 配额已耗尽 / 超出配额 / 配额不足 / 限额
  /\u989d\u5ea6\u5df2(\u7528\u5c3d|\u8017\u5c3d)|\u989d\u5ea6\u4e0d\u8db3|\u914d\u989d\u5df2(\u7528\u5c3d|\u8017\u5c3d)|\u8d85\u51fa\u914d\u989d|\u914d\u989d\u4e0d\u8db3|\u547d\u4e2d\u9650\u989d|\u8fbe\u5230\u9650\u989d/,
];

export type ContinuationReason = "context" | "turns" | "stale";

export interface ContinuationSuggestion {
  reason: ContinuationReason;
  contextPercent: number | null;
  turnCount: number;
  idleHours: number | null;
  contextTier: number;
  turnTier: number;
  staleKey: string | null;
}

export interface ContinuationDismissRecord {
  contextTier: number;
  turnTier: number;
  staleKey: string | null;
  dismissedAt: number;
}

export interface ContinuationDetectionInput {
  task: Pick<Task, "id" | "provider" | "status" | "archived">;
  contextWindow: ContextWindowSnapshot | null;
  turnCount: number;
  lastMessageTs: number | null;
  now?: number;
}

export type QuotaIssueItem = TranscriptErrorItem | TranscriptNoticeItem;

export interface QuotaMatchInfo {
  matched: boolean;
  rpcCode: number | null;
  message: string;
}

export type QuotaHandoffReason = "error" | "quota";

export interface QuotaHandoffSuggestion {
  reason: QuotaHandoffReason;
  sourceProviderId: string;
  sourceProviderName: string;
  remainingPercent: number | null;
  rpcCode: number | null;
  errorMessage: string | null;
  primaryTarget: ProviderInfo | null;
  alternatives: ProviderInfo[];
  dismissKey: string;
}

export interface QuotaHandoffDetectionInput {
  task: Pick<
    Task,
    "id" | "workspaceId" | "provider" | "status" | "archived"
  > & { model?: string | null };
  workspace: Workspace | undefined;
  providers: readonly ProviderInfo[];
  configs: Readonly<Record<string, ProviderConfig | undefined>>;
  hosts: readonly SshHostConfig[];
  usageByProvider: Readonly<Record<string, ProviderUsage | null | undefined>>;
  lastIssueItem: QuotaIssueItem | null;
}

const memoryContinuationDismissals = new Map<
  string,
  ContinuationDismissRecord
>();
const memoryQuotaDismissals = new Map<string, string>();

/** Returns true when a task is actively executing or waiting on approval. */
export function isTaskActive(status: Task["status"]): boolean {
  return (
    status === "running" ||
    status === "starting" ||
    status === "awaitingApproval"
  );
}

const AGY_NATIVE_BUCKET_RE = /\bgemini\b/i;
const AGY_THIRD_PARTY_RE =
  /\b(claude|gpt|openai|anthropic|third[- ]?party|o1|o3|o4|sonnet|opus|haiku)\b/i;
const CODEX_SECONDARY_RE = /\bspark\b/i;

function selectRelevantQuotaItems(
  usage: ProviderUsage | null | undefined,
  options?: { providerId?: string | null; model?: string | null },
) {
  const items = (usage?.items ?? []).filter(
    (item) =>
      item.usedPercent !== null &&
      item.usedPercent !== undefined &&
      Number.isFinite(item.usedPercent),
  );
  if (items.length <= 1 || !options?.providerId) return items;

  const canon = canonicalProviderId(options.providerId).toLowerCase();
  const modelText = options.model?.trim() ?? "";

  if (canon === "agy") {
    const wantsThirdParty =
      Boolean(modelText) &&
      AGY_THIRD_PARTY_RE.test(modelText) &&
      !AGY_NATIVE_BUCKET_RE.test(modelText);
    if (wantsThirdParty) {
      const thirdParty = items.filter((item) =>
        AGY_THIRD_PARTY_RE.test(item.label),
      );
      if (thirdParty.length > 0) return thirdParty;
    } else {
      const native = items.filter((item) =>
        AGY_NATIVE_BUCKET_RE.test(item.label),
      );
      if (native.length > 0) return native;
      const nonThirdParty = items.filter(
        (item) => !AGY_THIRD_PARTY_RE.test(item.label),
      );
      if (nonThirdParty.length > 0) return nonThirdParty;
    }
  } else if (canon === "codex") {
    const wantsSpark = Boolean(modelText) && CODEX_SECONDARY_RE.test(modelText);
    const matched = items.filter(
      (item) => CODEX_SECONDARY_RE.test(item.label) === wantsSpark,
    );
    if (matched.length > 0) return matched;
  }

  return items;
}

/**
 * Returns minimum available percentage (`0..100`) across relevant quota windows.
 * When `providerId` (and optionally `model`) is supplied for multi-pool providers
 * such as Antigravity (`Gemini Models` vs `Claude and GPT models`) or Codex (`Spark`),
 * only windows belonging to the active model pool are considered.
 */
export function minAvailableQuotaPercent(
  usage: ProviderUsage | null | undefined,
  options?: { providerId?: string | null; model?: string | null },
): number | null {
  const values = selectRelevantQuotaItems(usage, options).map((item) =>
    computeAvailablePercent(item.usedPercent as number),
  );
  if (values.length === 0) return null;
  return Math.min(...values);
}

/** Returns true when a provider's local quota snapshot shows `<= 2%` remaining. */
export function isProviderQuotaExhausted(
  usage: ProviderUsage | null | undefined,
  options?: { providerId?: string | null; model?: string | null },
): boolean {
  const available = minAvailableQuotaPercent(usage, options);
  return available !== null && available <= QUOTA_EXHAUSTED_AVAILABLE_PERCENT;
}

function parseQuotaRaw(raw: string | null | undefined): {
  matched: boolean;
  rpcCode: number | null;
} {
  if (!raw) return { matched: false, rpcCode: null };
  const trimmed = raw.trim();
  if (!trimmed) return { matched: false, rpcCode: null };

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const topCode = parsed.code;
    const rpcCode = parsed.rpcCode;
    const nestedError =
      parsed.error && typeof parsed.error === "object"
        ? (parsed.error as Record<string, unknown>)
        : null;
    const nestedCode = nestedError?.code;

    if (rpcCode === -32003 || nestedCode === -32003) {
      return { matched: true, rpcCode: -32003 };
    }
    if (topCode === "quota_exhausted" || nestedCode === "quota_exhausted") {
      return {
        matched: true,
        rpcCode: typeof rpcCode === "number" ? rpcCode : null,
      };
    }
  } catch {
    // Non-JSON raw payload falls through to pattern matching below.
  }

  if (/(?<!\d)-32003(?!\d)/.test(trimmed)) {
    return { matched: true, rpcCode: -32003 };
  }
  if (/\bquota_exhausted\b/i.test(trimmed)) {
    return { matched: true, rpcCode: null };
  }
  return { matched: false, rpcCode: null };
}

function messageHitsQuotaPattern(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  const cleaned = trimmed.replace(NON_QUOTA_EXCEEDED_RE, " ");
  return QUOTA_MESSAGE_PATTERNS.some((pattern) => pattern.test(cleaned));
}

/**
 * Inspects the latest error or warning/error notice item for rate-limit,
 * quota-exhaustion, or structured ACP `-32003` / `quota_exhausted` signals.
 * Info-level notices (such as `turnSteered` echoes) are deliberately ignored.
 */
export function matchQuotaIssue(
  item: QuotaIssueItem | null | undefined,
): QuotaMatchInfo | null {
  if (!item) return null;
  if (item.kind === "notice" && item.level === "info") return null;

  const rawResult =
    item.kind === "error"
      ? parseQuotaRaw(item.raw)
      : { matched: false, rpcCode: null };
  const textHit = messageHitsQuotaPattern(item.message);
  if (!rawResult.matched && !textHit) return null;

  const rpcCode =
    rawResult.rpcCode ??
    (/(?<!\d)-32003(?!\d)/.test(item.message) ? -32003 : null);

  return {
    matched: true,
    rpcCode,
    message: item.message.trim(),
  };
}

/** Evaluates pure local thresholds for long-session continuation suggestions. */
export function detectContinuation(
  input: ContinuationDetectionInput,
): ContinuationSuggestion | null {
  const { task, contextWindow, turnCount, lastMessageTs } = input;
  if (task.archived) return null;
  if (
    task.status !== "idle" &&
    task.status !== "disconnected" &&
    task.status !== "cancelled"
  ) {
    return null;
  }

  const now = input.now ?? Date.now();
  let contextPercent: number | null = null;
  let contextTier = 0;
  if (contextWindow && contextWindow.contextWindow > 0) {
    const windowSize = normalizeContextWindow(
      contextWindow.contextWindow,
      task.provider,
    );
    const ratio = Math.max(0, contextWindow.usedTokens) / windowSize;
    if (ratio >= CONTINUATION_CONTEXT_RATIO) {
      contextPercent = Math.min(100, Math.round(ratio * 100));
      contextTier = ratio >= CONTINUATION_CONTEXT_HIGH_RATIO ? 90 : 75;
    }
  }

  const turnTier =
    turnCount >= CONTINUATION_TURN_THRESHOLD
      ? Math.floor(turnCount / CONTINUATION_TURN_STEP) * CONTINUATION_TURN_STEP
      : 0;

  let idleHours: number | null = null;
  let staleKey: string | null = null;
  if (
    turnCount >= CONTINUATION_STALE_TURN_THRESHOLD &&
    lastMessageTs !== null &&
    lastMessageTs > 0 &&
    now - lastMessageTs >= CONTINUATION_STALE_MS
  ) {
    idleHours = Math.floor((now - lastMessageTs) / HOUR_MS);
    staleKey = `${turnCount}:${Math.floor(lastMessageTs / HOUR_MS)}`;
  }

  if (contextTier === 0 && turnTier === 0 && staleKey === null) {
    return null;
  }

  const reason: ContinuationReason =
    contextTier > 0 ? "context" : turnTier > 0 ? "turns" : "stale";

  return {
    reason,
    contextPercent,
    turnCount,
    idleHours,
    contextTier,
    turnTier,
    staleKey,
  };
}

function readContinuationDismissals(): Record<
  string,
  ContinuationDismissRecord
> {
  const out: Record<string, ContinuationDismissRecord> = {};
  try {
    const raw = localStorage.getItem(CONTINUATION_DISMISS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const [taskId, value] of Object.entries(parsed)) {
        if (!value || typeof value !== "object") continue;
        const rec = value as Partial<ContinuationDismissRecord>;
        out[taskId] = {
          contextTier:
            typeof rec.contextTier === "number" ? rec.contextTier : 0,
          turnTier: typeof rec.turnTier === "number" ? rec.turnTier : 0,
          staleKey: typeof rec.staleKey === "string" ? rec.staleKey : null,
          dismissedAt:
            typeof rec.dismissedAt === "number" ? rec.dismissedAt : 0,
        };
      }
    }
  } catch {
    // Fall back to in-memory records when storage is unavailable.
  }
  for (const [taskId, record] of memoryContinuationDismissals) {
    out[taskId] = record;
  }
  return out;
}

/** Checks whether all currently active continuation thresholds have been dismissed for `taskId`. */
export function isContinuationDismissed(
  taskId: string,
  suggestion: ContinuationSuggestion,
): boolean {
  const record = readContinuationDismissals()[taskId];
  if (!record) return false;
  if (suggestion.contextTier > record.contextTier) return false;
  if (suggestion.turnTier > record.turnTier) return false;
  if (suggestion.staleKey !== null && suggestion.staleKey !== record.staleKey) {
    return false;
  }
  return true;
}

/** Persists dismissal for all currently active continuation thresholds on `taskId`. */
export function dismissContinuation(
  taskId: string,
  suggestion: ContinuationSuggestion,
  now = Date.now(),
): void {
  const current = readContinuationDismissals();
  const prev = current[taskId];
  const next: ContinuationDismissRecord = {
    contextTier: Math.max(prev?.contextTier ?? 0, suggestion.contextTier),
    turnTier: Math.max(prev?.turnTier ?? 0, suggestion.turnTier),
    staleKey: suggestion.staleKey ?? prev?.staleKey ?? null,
    dismissedAt: now,
  };
  memoryContinuationDismissals.set(taskId, next);
  try {
    current[taskId] = next;
    localStorage.setItem(
      CONTINUATION_DISMISS_STORAGE_KEY,
      JSON.stringify(current),
    );
  } catch {
    // Memory fallback keeps dismissal active for the current window.
  }
}

function readQuotaDismissals(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const raw = localStorage.getItem(QUOTA_DISMISS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const [taskId, value] of Object.entries(parsed)) {
        if (typeof value === "string") out[taskId] = value;
      }
    }
  } catch {
    // Fall back to in-memory records when storage is unavailable.
  }
  for (const [taskId, value] of memoryQuotaDismissals) {
    out[taskId] = value;
  }
  return out;
}

/** Checks whether the given quota-handoff alert signature was already dismissed for `taskId`. */
export function isQuotaHandoffDismissed(
  taskId: string,
  dismissKey: string,
): boolean {
  return readQuotaDismissals()[taskId] === dismissKey;
}

/** Persists dismissal for a specific quota-handoff alert signature on `taskId`. */
export function dismissQuotaHandoff(taskId: string, dismissKey: string): void {
  memoryQuotaDismissals.set(taskId, dismissKey);
  try {
    const current = readQuotaDismissals();
    current[taskId] = dismissKey;
    localStorage.setItem(QUOTA_DISMISS_STORAGE_KEY, JSON.stringify(current));
  } catch {
    // Memory fallback keeps dismissal active for the current window.
  }
}

/** Clears cached continuation and quota-handoff dismissal records (for tests). */
export function resetContinuationDismissals(): void {
  memoryContinuationDismissals.clear();
  memoryQuotaDismissals.clear();
  try {
    localStorage.removeItem(CONTINUATION_DISMISS_STORAGE_KEY);
    localStorage.removeItem(QUOTA_DISMISS_STORAGE_KEY);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

function quotaRankTier(available: number | null): number {
  if (available === null) return 2;
  if (available > QUOTA_AMPLE_AVAILABLE_PERCENT) return 3;
  return 1;
}

/**
 * Selects and ranks ready, enabled, non-exhausted alternative providers on the
 * same host (or enabled hosts for scratch tasks).
 */
export function recommendQuotaTargets(
  input: Pick<
    QuotaHandoffDetectionInput,
    "task" | "workspace" | "providers" | "configs" | "hosts" | "usageByProvider"
  >,
): ProviderInfo[] {
  const { task, workspace, providers, configs, hosts, usageByProvider } = input;
  const isScratch = isScratchWorkspace(task.workspaceId);
  const enabledHostIds = new Set(
    hosts.filter((host) => host.enabled).map((host) => host.id),
  );
  const sourceRemoteHost = parseRemoteProviderId(task.provider)?.hostId ?? null;
  const targetHostId = isScratch
    ? null
    : (workspace?.sshHostId ?? sourceRemoteHost);

  const eligible: Array<{
    provider: ProviderInfo;
    order: number;
    sameHost: number;
    tier: number;
    available: number;
  }> = [];

  for (let i = 0; i < providers.length; i += 1) {
    const candidate = providers[i];
    if (candidate.id === task.provider) continue;
    if (candidate.status !== "ready") continue;
    if (!isQuotaProviderEnabled(candidate, configs[candidate.id])) continue;

    const remote = parseRemoteProviderId(candidate.id);
    if (isScratch) {
      if (remote && !enabledHostIds.has(remote.hostId)) continue;
    } else if (targetHostId) {
      if (!candidate.id.startsWith(`ssh:${targetHostId}:`)) continue;
    } else if (candidate.id.startsWith("ssh:")) {
      continue;
    }

    const available = minAvailableQuotaPercent(usageByProvider[candidate.id], {
      providerId: candidate.id,
    });
    if (available !== null && available <= QUOTA_EXHAUSTED_AVAILABLE_PERCENT) {
      continue;
    }

    const candidateRemoteHost = remote?.hostId ?? null;
    eligible.push({
      provider: candidate,
      order: i,
      sameHost: candidateRemoteHost === sourceRemoteHost ? 1 : 0,
      tier: quotaRankTier(available),
      available: available ?? -1,
    });
  }

  eligible.sort((left, right) => {
    if (left.sameHost !== right.sameHost) return right.sameHost - left.sameHost;
    if (left.tier !== right.tier) return right.tier - left.tier;
    if (left.available !== right.available) {
      return right.available - left.available;
    }
    return left.order - right.order;
  });

  return eligible.map((entry) => entry.provider);
}

/**
 * Detects whether the current task hit a rate/quota limit error or has `<= 2%`
 * remaining quota locally, and attaches ranked ready alternative agents.
 */
export function detectQuotaHandoff(
  input: QuotaHandoffDetectionInput,
): QuotaHandoffSuggestion | null {
  const { task, providers, usageByProvider, lastIssueItem } = input;
  if (task.archived || isTaskActive(task.status)) return null;

  const issueMatch = matchQuotaIssue(lastIssueItem);
  const remainingPercent = minAvailableQuotaPercent(
    usageByProvider[task.provider],
    { providerId: task.provider, model: task.model },
  );
  const lowQuota =
    remainingPercent !== null &&
    remainingPercent <= QUOTA_EXHAUSTED_AVAILABLE_PERCENT;

  if (!issueMatch && !lowQuota) return null;

  const rankedTargets = recommendQuotaTargets(input);
  const sourceInfo = providers.find((item) => item.id === task.provider);
  const sourceProviderName = sourceInfo?.displayName || task.provider;

  if (issueMatch && lastIssueItem) {
    return {
      reason: "error",
      sourceProviderId: task.provider,
      sourceProviderName,
      remainingPercent,
      rpcCode: issueMatch.rpcCode,
      errorMessage: issueMatch.message || null,
      primaryTarget: rankedTargets[0] ?? null,
      alternatives: rankedTargets.slice(1),
      dismissKey: `error:${lastIssueItem.id}`,
    };
  }

  return {
    reason: "quota",
    sourceProviderId: task.provider,
    sourceProviderName,
    remainingPercent,
    rpcCode: null,
    errorMessage: null,
    primaryTarget: rankedTargets[0] ?? null,
    alternatives: rankedTargets.slice(1),
    dismissKey: `quota:${Math.round(remainingPercent ?? 0)}`,
  };
}
